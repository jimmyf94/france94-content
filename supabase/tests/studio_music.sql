-- Only in a disposable local cluster: createdb studio_music_test
-- psql -X -d studio_music_test -f supabase/tests/studio_music.sql
\set ON_ERROR_STOP on
begin;
do $$ begin
  if current_database() <> 'studio_music_test' or to_regclass('public.weekly_reel_drafts') is not null then
    raise exception 'Requires a disposable, empty studio_music_test database';
  end if;
end $$;
set local plpgsql.check_asserts = on;

-- Minimal dependencies of the existing weekly migrations, as in weekly_reels.sql.
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid());
create schema storage;
create table storage.buckets (id text, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table public.drive_inbox_poll (singleton boolean);
create table public.workout_week_exports (
  week_start date primary key, source_hash text, drive jsonb, status text, dirty boolean, privacy_change boolean
);
create table public.content_assets (
  id uuid primary key, drive_file_id text, media_type text, capture_time timestamptz, metadata_raw jsonb,
  activity text, status text, analysis_status text, candidate_eligibility text, publish_recommendation text,
  usage_status text, hard_locked boolean, reuse_allowed_after timestamptz, manually_marked_stale_at timestamptz,
  needs_full_video_review boolean, quality_score numeric, human_score numeric, duration_seconds numeric,
  visual_summary text, suggested_title text, checksum text, video_width int, video_height int, file_size bigint
);
create table public.workout_route_exports (
  id bigint primary key, revision uuid, activity_date date, status text, queue text, drive jsonb
);
create table public.workout_overlay_gallery (
  id bigint primary key, revision uuid, start_date_local timestamp, distance_m numeric, discipline text, sport_type text
);
create table public.strava_activities (id bigint primary key, start_date timestamptz, elapsed_time_s int);
grant select on all tables in schema public to service_role;
\ir ../migrations/20261217151500_weekly_reels.sql
\ir ../migrations/20261217090000_strava_story_drafts.sql
\ir ../migrations/20261217093200_strava_story_orange.sql
\ir ../migrations/20261217095000_strava_story_publish.sql
\ir ../migrations/20261217161000_weekly_story_sequence.sql
\ir ../migrations/20261217164000_weekly_video_cuts.sql
\ir ../migrations/20261217190000_studio_music.sql

do $$ declare rel regclass; role_name text; begin
  foreach rel in array array['studio_music_picks'::regclass, 'studio_music_favorites'::regclass] loop
    assert (select relrowsecurity from pg_class where oid=rel);
    foreach role_name in array array['anon','authenticated'] loop
      assert not has_table_privilege(role_name,rel,'select,insert,update,delete');
      assert not has_function_privilege(role_name,'studio_guard_music_pick()','execute');
      assert not has_function_privilege(role_name,'studio_guard_music_post()','execute');
    end loop;
  end loop;
  perform set_config('fixture.owner',gen_random_uuid()::text,true);
  perform set_config('fixture.other',gen_random_uuid()::text,true);
  insert into auth.users values (current_setting('fixture.owner')::uuid),(current_setting('fixture.other')::uuid);
end $$;

set local role service_role;
-- Do not swallow unrelated errors. A successful but zero-row UPDATE here is also a test failure.
create function pg_temp.blocked(command text, expected text) returns void language plpgsql as $$
begin
  execute command;
  assert false, 'Unexpectedly allowed: ' || command;
exception when raise_exception then
  assert sqlerrm=expected, sqlerrm;
end $$;

do $$
declare
  actor uuid := current_setting('fixture.owner')::uuid;
  other_user uuid := current_setting('fixture.other')::uuid;
  draft uuid := gen_random_uuid();
  first_claim uuid := gen_random_uuid();
  second_claim uuid := gen_random_uuid();
  pick_lock text := 'Reel changed or publishing in progress';
  approval_lock text := 'Instagram approval in progress';
  submitted text := 'Instagram submission already recorded';
begin
  insert into weekly_reel_drafts(id,week_start,source_hash,recap_id,attempts,next_attempt_at,status,rendered_at,
    video_count,asset_ids,video_keys,duration_seconds)
    values (draft,date '2026-03-23','hash','classic',1,now(),'ready',now(),1,array[gen_random_uuid()],array['v'],15.53);

  -- Favorites and Reel picks are scoped to each account, even for the same provider ID.
  insert into studio_music_favorites(user_id,provider,track_id) values
    (actor,'instagram','123'), (other_user,'instagram','123'), (actor,'epidemic','123');
  delete from studio_music_favorites where user_id=actor and provider='instagram' and track_id='123';
  assert (select count(*)=2 from studio_music_favorites);
  assert exists(select from studio_music_favorites where user_id=other_user and track_id='123');
  begin
    insert into studio_music_favorites(user_id,provider,track_id) values (actor,'instagram','https://invalid');
    assert false, 'Only provider references can be saved';
  exception when check_violation then null;
  end;

  insert into studio_music_picks values (actor,draft,1,'instagram','123'),(other_user,draft,1,'epidemic','song-1');
  insert into studio_music_picks values (actor,draft,1,'instagram','456')
    on conflict(user_id,reel_id,attempts) do update set track_id=excluded.track_id,provider=excluded.provider;
  assert (select track_id='456' from studio_music_picks where user_id=actor);
  assert (select track_id='song-1' from studio_music_picks where user_id=other_user);

  update weekly_reel_drafts set attempts=2 where id=draft;
  assert not exists(select from studio_music_picks where reel_id=draft and attempts=2);
  perform pg_temp.blocked('update studio_music_picks set track_id=''789'' where attempts=1',pick_lock);
  insert into studio_music_picks values (actor,draft,2,'epidemic','song-2');
  delete from studio_music_picks where user_id=actor and reel_id=draft and attempts=2;
  assert found and (select count(*)=2 from studio_music_picks), 'clearing a pick only removes this revision';
  insert into studio_music_picks values (actor,draft,2,'instagram','789');
  begin
    update weekly_reel_drafts set music_submit_at=now() where id=draft;
    assert false, 'Submission without a claim accepted';
  exception when check_violation then null;
  end;

  -- Compare-and-set must lose on the stale revision and the second request.
  update weekly_reel_drafts set music_claim=first_claim,music_started_at=now()
    where id=draft and attempts=1 and status='ready' and music_claim is null and music_submit_at is null;
  assert not found;
  update weekly_reel_drafts set music_claim=first_claim,music_started_at=now()
    where id=draft and attempts=2 and status='ready' and music_claim is null and music_submit_at is null;
  assert found;
  update weekly_reel_drafts set music_claim=second_claim,music_started_at=now()
    where id=draft and attempts=2 and status='ready' and music_claim is null and music_submit_at is null;
  assert not found;
  perform pg_temp.blocked('update weekly_reel_drafts set attempts=3,status=''rendering''',approval_lock);
  perform pg_temp.blocked('update weekly_reel_drafts set status=''dismissed''',approval_lock);
  perform pg_temp.blocked('update weekly_reel_drafts set music_claim=gen_random_uuid()',approval_lock);
  perform pg_temp.blocked('update studio_music_picks set track_id=''999'' where attempts=2',pick_lock);
  perform pg_temp.blocked('delete from studio_music_picks where attempts=2',pick_lock);
  perform pg_temp.blocked(format('insert into studio_music_picks values (%L,%L,2,''instagram'',''456'')',
    other_user,draft),pick_lock);

  -- A pre-submit error can be released. An expired holder cannot submit or reclaim a newer lease.
  update weekly_reel_drafts set music_claim=null,music_started_at=null
    where id=draft and music_claim=first_claim and music_submit_at is null;
  assert found;
  update weekly_reel_drafts set music_claim=first_claim,music_started_at=now()-interval '4 minutes' where id=draft;
  perform pg_temp.blocked('update weekly_reel_drafts set music_submit_at=now()','Instagram approval expired');
  update studio_music_picks set track_id='987' where user_id=actor and attempts=2;
  assert found;
  update weekly_reel_drafts set music_claim=second_claim,music_started_at=now()
    where id=draft and music_claim=first_claim and music_started_at<now()-interval '3 minutes' and music_submit_at is null;
  assert found;
  update weekly_reel_drafts set music_submit_at=now() where id=draft and music_claim=first_claim;
  assert not found;
  update weekly_reel_drafts set music_submit_at=now()
    where id=draft and attempts=2 and music_claim=second_claim and music_submit_at is null;
  assert found;

  -- Uncertain network outcome: no retry, release, edit, manual sharing or fresh worker render.
  perform pg_temp.blocked('update weekly_reel_drafts set music_claim=null,music_started_at=null,music_submit_at=null',submitted);
  perform pg_temp.blocked('update weekly_reel_drafts set attempts=3,status=''rendering''',submitted);
  perform pg_temp.blocked('update weekly_reel_drafts set status=''shared''',submitted);
  perform pg_temp.blocked('delete from studio_music_picks where attempts=2',pick_lock);
  assert (select music_media_id is null and music_submit_at is not null from weekly_reel_drafts);
  begin
    update weekly_reel_drafts set music_media_id='1234567890' where id=draft;
    assert false, 'A receipt must also mark the Reel shared';
  exception when check_violation then null;
  end;

  -- Only a receipt can finalize that submission. It cannot be reopened or overwritten.
  update weekly_reel_drafts set status='shared',reviewed_at=now(),music_media_id='1234567890'
    where id=draft and attempts=2 and music_claim=second_claim and music_media_id is null;
  assert found;
  perform pg_temp.blocked('update weekly_reel_drafts set status=''ready''',submitted);
  perform pg_temp.blocked('update weekly_reel_drafts set music_media_id=''111''',submitted);
  assert (select status='shared' and music_media_id='1234567890' from weekly_reel_drafts);
end $$;
reset role;

-- Deleting an auth account must still cascade through its locked and stale picks.
delete from auth.users where id=current_setting('fixture.owner')::uuid;
do $$ begin
  assert (select count(*)=1 and bool_and(user_id=current_setting('fixture.other')::uuid) from studio_music_picks);
  assert (select count(*)=1 and bool_and(user_id=current_setting('fixture.other')::uuid) from studio_music_favorites);
end $$;
rollback;
