-- Only for an empty disposable PostgreSQL cluster owned by the test user.
-- createdb weekly_reel_test && psql -X -d weekly_reel_test -f supabase/tests/weekly_reels.sql
\set ON_ERROR_STOP on
begin;
do $$ begin
  if current_database() <> 'weekly_reel_test' or to_regclass('public.content_assets') is not null then
    raise exception 'Requires a disposable, empty weekly_reel_test database';
  end if;
end $$;
set local timezone = 'UTC';
set local datestyle = 'ISO, YMD';
set local plpgsql.check_asserts = on;
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema storage;
create table storage.buckets (id text, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table public.drive_inbox_poll (singleton boolean);
create table public.workout_week_exports (
  week_start date primary key, source_hash text default 'week-hash',
  drive jsonb, status text default 'exported', dirty boolean default false,
  privacy_change boolean default false
);
create table public.content_assets (
  id uuid primary key default gen_random_uuid(), drive_file_id text, media_type text default 'video',
  capture_time timestamptz, metadata_raw jsonb, activity text default 'bike',
  status text default 'processed', analysis_status text default 'complete', candidate_eligibility text default 'eligible',
  publish_recommendation text default 'publish_now', usage_status text default 'unused', hard_locked boolean default false,
  reuse_allowed_after timestamptz, manually_marked_stale_at timestamptz, needs_full_video_review boolean default false,
  quality_score numeric default 8, human_score numeric default 7, duration_seconds numeric default 16,
  visual_summary text, suggested_title text, checksum text, video_width int, video_height int, file_size bigint
);
grant select on all tables in schema public to service_role;
\ir ../migrations/20261217151500_weekly_reels.sql

-- Change only the folder fingerprint and clock in this throwaway transaction.
do $$ declare rel regclass; begin
  assert (select not public and allowed_mime_types=array['video/mp4'] from storage.buckets where id='weekly-reels');
  assert (select relrowsecurity from pg_class where oid='weekly_reel_drafts'::regclass);
  for rel in select oid from pg_class where relnamespace='public'::regnamespace
    and relname like 'weekly_reel_%' and relkind in ('r','v')
  loop
    assert not has_table_privilege('anon',rel,'select');
    assert not has_table_privilege('authenticated',rel,'select,insert,update,delete');
  end loop;
  execute 'create or replace view weekly_reel_weeks with (security_invoker=true) as ' ||
    regexp_replace(pg_get_viewdef('weekly_reel_weeks'), '[a-f0-9]{64}',
      encode(sha256(convert_to('fixture-parent','UTF8')), 'hex'));
  execute 'create or replace view weekly_reel_queue with (security_invoker=true) as ' ||
    replace(pg_get_viewdef('weekly_reel_queue'), 'now()', 'current_setting(''fixture.at'')::timestamptz');
end $$;

insert into workout_week_exports (week_start,drive)
select monday, jsonb_build_object('weeklyParent','fixture-parent','folder','week-folder',
  'files',jsonb_build_object(stem||'_stack_white.webm','stack',stem||'_animation_white.webm','classic'))
from (values (date '2026-03-16','S12_2026-03-16_2026-03-22_bilan'),
             (date '2026-03-23','S13_2026-03-23_2026-03-29_bilan')) w(monday,stem);

-- Sunday night UTC is already Monday in Paris. A photo with wall-clock EXIF must stay on Sunday.
insert into content_assets (drive_file_id,capture_time,media_type,metadata_raw) values
  ('monday','2026-03-22 23:20Z','video',null),
  ('midweek','2026-03-25 12:00Z','video',null),
  ('sunday','2026-03-29 23:20Z','image','{"imageMediaMetadata":{"time":"2026:03:29 23:20:00"}}'),
  ('next-week','2026-03-29 22:01Z','video',null);
insert into content_assets (drive_file_id,capture_time) select 'prev-'||i,'2026-03-17 12:00Z' from generate_series(1,3) i;

set local role service_role;
set local fixture.at='2026-03-29 17:09:59Z';
do $$ begin
  assert (select week_number=12 from weekly_reel_queue), 'before Sunday 19:10 Paris';
  assert (select array_agg(drive_file_id order by shot_day)=array['monday','midweek','sunday']
          from weekly_reel_sources where week_start='2026-03-23'), 'local dates across daylight saving';
end $$;
set local fixture.at='2026-03-29 17:10:00Z';
do $$ begin
  assert (select week_number=13 and stack_id='stack' from weekly_reel_queue), 'exact Sunday cutoff, no backfill';
end $$;
reset role;

savepoint filters;
do $$ begin
  update content_assets set suggested_title='STRAVA overlay' where drive_file_id='midweek';
  assert not exists(select from weekly_reel_queue), 'no already-branded clips, no fallback to older weeks';
  update content_assets set suggested_title=null,reuse_allowed_after=now()+interval '1 day' where drive_file_id='midweek';
  assert not exists(select from weekly_reel_queue), 'respect media cooldowns';
  update content_assets set reuse_allowed_after=null,usage_status='approved_pending' where drive_file_id='midweek';
  assert not exists(select from weekly_reel_queue), 'reserved assets are unavailable to new drafts';
  update content_assets set usage_status='unused' where drive_file_id='midweek';
  assert exists(select from weekly_reel_queue), 'late third upload permits the draft';
  update workout_week_exports set drive=jsonb_set(drive,'{weeklyParent}','"wrong-root"');
  assert not exists(select from weekly_reel_queue), 'unrelated weekly folder';
  update workout_week_exports set drive=jsonb_set(drive,'{weeklyParent}','"fixture-parent"')
    #- '{files,S13_2026-03-23_2026-03-29_bilan_stack_white.webm}';
  assert not exists(select from weekly_reel_queue), 'classic animation cannot substitute for Stack';
end $$;
rollback to filters;

set local role service_role;
do $$ declare t timestamptz:=current_setting('fixture.at'); begin
  insert into weekly_reel_drafts(week_start,source_hash,stack_id,attempts,next_attempt_at)
    select week_start,source_hash,stack_id,1,t+interval '20 min' from weekly_reel_queue;
  assert found and not exists(select from weekly_reel_queue), 'claim excludes a second worker';
  begin
    insert into weekly_reel_drafts(week_start,source_hash,stack_id,attempts,next_attempt_at)
      select week_start,source_hash,stack_id,1,t from weekly_reel_weeks where week_number=13;
    raise exception 'duplicate week accepted';
  exception when unique_violation then null;
  end;
  update weekly_reel_drafts set next_attempt_at=t;
  assert (select not notice_only from weekly_reel_queue), 'an expired lease retries the render';
  update weekly_reel_drafts d set status='ready', duration_seconds=17, rendered_at=t, video_count=2, photo_count=1,
    asset_ids=array(select id from weekly_reel_sources m where m.week_start=d.week_start);
  assert (select notice_only from weekly_reel_queue), 'retry a failed notification without creating another render';
  update weekly_reel_drafts set notified_at=t;
  assert not exists(select from weekly_reel_queue), 'no duplicate notification';
  assert (select week_number=13 from weekly_reel_reviews), 'only completed media available for review';
end $$;
reset role;

do $$ begin
  update content_assets set hard_locked=true where drive_file_id='midweek';
  assert not exists(select from weekly_reel_reviews), 'lock hides the old render immediately';
  assert not exists(select from weekly_reel_queue), 'two remaining assets cannot make a replacement';
  insert into content_assets(drive_file_id,capture_time) values ('alternate','2026-03-27 12:00Z');
  assert (select not notice_only from weekly_reel_queue), 'rebuild with alternate footage instead of sending a stale link';
  update content_assets set hard_locked=false where drive_file_id='midweek';
  assert exists(select from weekly_reel_reviews);
  update workout_week_exports set privacy_change=true;
  assert not exists(select from weekly_reel_reviews), 'privacy change withdraws existing draft';
  update workout_week_exports set privacy_change=false,dirty=true;
  assert not exists(select from weekly_reel_reviews), 'partial export hides old video';
  update workout_week_exports set dirty=false,source_hash='changed';
  assert not exists(select from weekly_reel_reviews) and (select not notice_only from weekly_reel_queue),
    'new workout totals require a new render';
  update workout_week_exports set source_hash='week-hash',
    drive=jsonb_set(drive,'{files,S13_2026-03-23_2026-03-29_bilan_stack_white.webm}','"replacement"');
  assert not exists(select from weekly_reel_reviews) and (select stack_id='replacement' and not notice_only from weekly_reel_queue),
    'replaced Stack cannot leave a stale Reel available';
  update weekly_reel_drafts set status='shared';
  assert not exists(select from weekly_reel_queue), 'no re-render after manual publication';
end $$;
rollback;
