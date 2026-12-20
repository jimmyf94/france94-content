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

-- Install the Story schema and upgrade the existing Reel in this same disposable DB.
create table workout_route_exports (id bigint primary key, revision uuid, activity_date date, status text, queue text, drive jsonb);
create table workout_overlay_gallery (
  id bigint primary key, revision uuid, start_date_local timestamp, distance_m numeric,
  discipline text default 'bike', sport_type text default 'Ride'
);
create table strava_activities (id bigint primary key, start_date timestamptz, elapsed_time_s int);
grant select on workout_route_exports, workout_overlay_gallery, strava_activities to service_role;
\ir ../migrations/20261217090000_strava_story_drafts.sql
\ir ../migrations/20261217093200_strava_story_orange.sql
\ir ../migrations/20261217095000_strava_story_publish.sql
\ir ../migrations/20261217161000_weekly_story_sequence.sql

do $$ declare rel regclass; begin
  foreach rel in array array['weekly_reel_stories'::regclass,'weekly_reel_story_sets'::regclass] loop
    assert not has_table_privilege('anon',rel,'select');
    assert not has_table_privilege('authenticated',rel,'select');
    assert has_table_privilege('service_role',rel,'select');
  end loop;
  execute 'create or replace view weekly_reel_stories with (security_invoker=true) as ' ||
    regexp_replace(pg_get_viewdef('weekly_reel_stories'), '[a-f0-9]{64}',
      encode(sha256(convert_to('fixture-root','UTF8')), 'hex'));
  execute 'create or replace view weekly_reel_queue with (security_invoker=true) as ' ||
    replace(pg_get_viewdef('weekly_reel_queue'), 'now()', 'current_setting(''fixture.at'')::timestamptz');
  update workout_week_exports set drive=jsonb_set(drive,'{files,S13_2026-03-23_2026-03-29_bilan_stack_white.webm}','"stack"')
    where week_start='2026-03-23';
  assert (select status='shared' from weekly_reel_reviews), 'legacy MP4s remain visible after upgrade';
  delete from weekly_reel_drafts;
end $$;

-- IDs deliberately run backwards. Two workouts on Friday have just one suitable asset.
insert into workout_overlay_gallery(id,revision,start_date_local) values
  (50,gen_random_uuid(),'2026-03-23 00:15'),(40,gen_random_uuid(),'2026-03-25 12:45'),
  (30,gen_random_uuid(),'2026-03-27 12:55'),(20,gen_random_uuid(),'2026-03-27 15:00'),
  (10,gen_random_uuid(),'2026-03-29 23:05');
insert into strava_activities
  select id,start_date_local at time zone 'Europe/Paris',3600 from workout_overlay_gallery;
insert into workout_route_exports
  select id,revision,start_date_local::date,'exported',null,
    jsonb_build_object('root','fixture-root','folder','day','stem',stem,'files',
      jsonb_build_object(stem||'_stats_white.png','stats',stem||'_recap_orange.png','recap'))
  from workout_overlay_gallery
  cross join lateral (select 'S13_'||start_date_local::date||'_Cycling_'||id as stem) s;

set local fixture.at='2026-03-30 00:00:00Z';
set local role service_role;
savepoint reconstruct;
do $$ declare t timestamptz:=current_setting('fixture.at'); begin
  assert not exists(select from weekly_reel_queue), 'unused footage alone never triggers a weekly Reel';
  insert into weekly_reel_drafts(week_start,source_hash,stack_id,attempts,next_attempt_at)
    select week_start,source_hash,stack_id,1,t from weekly_reel_weeks where week_number=13;
  assert not exists(select from weekly_reel_stories), 'legacy footage reconstruction requires explicit opt-in';
  update weekly_reel_drafts set reconstruct_stories=true;
  assert (select array_agg(activity_id order by start_date_local)=array[50,40,30,10]::bigint[]
          and bool_and(story_id is null and not reuse_file and overlay_id='recap') from weekly_reel_stories),
    'one reconstruction per asset, matching the local day across DST';
  assert (select cardinality(story_keys)=4 and not notice_only from weekly_reel_queue);
  insert into strava_story_drafts(activity_id,asset_id,export_revision,status)
    select 50,c.id,e.revision,'dismissed' from content_assets c join workout_route_exports e on e.id=50
    where c.drive_file_id='monday';
  assert not exists(select from weekly_reel_queue), 'never reconstruct a week with an existing dismissed Story';
end $$;
rollback to reconstruct;

-- The shared Monday Story predates the 48-hour Story window. Its PNG was re-exported.
insert into strava_story_drafts(activity_id,asset_id,export_revision,status,attempts,next_attempt_at)
  select e.id,c.id,case when e.id=50 then gen_random_uuid() else e.revision end,fixture.status,1,
    current_setting('fixture.at')::timestamptz+interval '1 minute'
  from (values (50,'monday','shared'),(40,'midweek','dismissed'),(30,'alternate','rendering')) fixture(activity,asset,status)
  join workout_route_exports e on e.id=fixture.activity
  join content_assets c on c.drive_file_id=fixture.asset;
do $$ declare t timestamptz:=current_setting('fixture.at'); begin
  assert (select activity_id=50 and not reuse_file and story_id is not null and drive_file_id='monday'
          from weekly_reel_stories), 'rebuild older shared Story on its pinned asset when the overlay changes';
  assert not exists(select from weekly_reel_queue), 'wait for an in-flight Story';
  update strava_story_drafts set next_attempt_at=t where status='rendering';
  assert (select cardinality(story_keys)=1 and not notice_only from weekly_reel_queue),
    'one Story suffices, skipped and expired incomplete Stories are excluded';
  insert into weekly_reel_drafts(week_start,source_hash,stack_id,attempts,next_attempt_at,story_keys)
    select week_start,source_hash,stack_id,1,t+interval '20 minutes',story_keys from weekly_reel_queue;
  assert not exists(select from weekly_reel_queue), 'active render lease excludes duplicates';
  update weekly_reel_drafts set next_attempt_at=t;
  assert (select not notice_only from weekly_reel_queue), 'expired render can retry';
  update weekly_reel_drafts set status='ready', duration_seconds=12, rendered_at=t, video_count=1,
    asset_ids=array(select asset_id from weekly_reel_stories);
  assert (select video_count=1 and photo_count=0 from weekly_reel_reviews), 'one Story plus recap is valid';
  begin
    update weekly_reel_drafts set story_keys='{}';
    raise exception 'missing Story key accepted';
  exception when check_violation then null;
  end;
  assert (select notice_only from weekly_reel_queue), 'notification retry must not render again';
  update weekly_reel_drafts set notified_at=t;
  assert not exists(select from weekly_reel_queue), 'notification receipt prevents duplicate delivery';

  insert into strava_story_drafts(activity_id,asset_id,export_revision,status,attempts)
    select 10,c.id,e.revision,'ready',1 from content_assets c join workout_route_exports e on e.id=10
    where c.drive_file_id='sunday';
  assert (select reuse_file from weekly_reel_stories where activity_id=10), 'reuse the current ready Story';
  assert (select not notice_only and story_keys=array(
    select story_key from weekly_reel_stories order by activity_id desc) and cardinality(story_keys)=2
    from weekly_reel_queue), 'late Story refreshes the open Reel in workout order, skipping unapproved footage';
  update weekly_reel_drafts set story_keys=(select story_keys from weekly_reel_queue), photo_count=1,
    asset_ids=array(select asset_id from weekly_reel_stories order by start_date_local);
  assert exists(select from weekly_reel_reviews) and not exists(select from weekly_reel_queue);
  update strava_story_drafts set attempts=2 where activity_id=10;
  assert not exists(select from weekly_reel_reviews) and (select not notice_only from weekly_reel_queue),
    'replaced Story invalidates the video and requests a fresh render';
  update strava_story_drafts set attempts=1,status='dismissed' where activity_id=10;
  assert not exists(select from weekly_reel_reviews) and (select cardinality(story_keys)=1 from weekly_reel_queue),
    'dismissal immediately hides a Reel containing that Story';
  update strava_story_drafts set status='ready' where activity_id=10;
end $$;
reset role;

do $$ begin
  update workout_route_exports set queue='withdraw' where id=50;
  assert not exists(select from weekly_reel_reviews) and (select cardinality(story_keys)=1 from weekly_reel_queue),
    'withdrawn workout immediately invalidates the Reel, including a shared Story';
  update workout_route_exports set queue=null where id=50;
  update content_assets set hard_locked=true where drive_file_id='sunday';
  assert not exists(select from weekly_reel_reviews), 'locked source blocks a reused Story too';
  update content_assets set hard_locked=false where drive_file_id='sunday';
  assert exists(select from weekly_reel_reviews);
  update weekly_reel_drafts set reviewed_at=current_setting('fixture.at')::timestamptz;
  update strava_story_drafts set status='ready' where activity_id=40;
  assert not exists(select from weekly_reel_queue), 'new Stories cannot replace a reviewed Reel';
  update workout_route_exports set queue='withdraw';
  assert not exists(select from weekly_reel_reviews) and not exists(select from weekly_reel_queue),
    'no Stories left means no draft or animation-only replacement';
end $$;

-- Upgrade a reviewed Story draft in place, then exercise the raw video queue.
\ir ../migrations/20261217164000_weekly_video_cuts.sql
alter table public.weekly_reel_drafts add column music_claim uuid, add column music_media_id text;
\ir ../migrations/20261220153000_weekly_grid_remix.sql
do $$ declare rel regclass; begin
  for rel in select oid from pg_class where relnamespace='public'::regnamespace
    and relname like 'weekly_reel_%' and relkind in ('r','v')
  loop
    assert not has_table_privilege('anon',rel,'select,insert,update,delete');
    assert not has_table_privilege('authenticated',rel,'select,insert,update,delete');
    assert has_table_privilege('service_role',rel,'select');
  end loop;
  execute 'create or replace view weekly_reel_available_animations with (security_invoker=true) as ' ||
    regexp_replace(pg_get_viewdef('weekly_reel_available_animations'), '[a-f0-9]{64}',
      encode(sha256(convert_to('fixture-parent','UTF8')), 'hex'));
  execute 'create or replace view weekly_reel_queue with (security_invoker=true) as ' ||
    replace(pg_get_viewdef('weekly_reel_queue'), 'now()', 'current_setting(''fixture.at'')::timestamptz');
  assert not exists(select from weekly_reel_reviews), 'withdrawn legacy Stories stay hidden';
  update workout_route_exports set queue=null;
end $$;

set local role service_role;
do $$ begin
  assert (select photo_count=1 and video_count=1 from weekly_reel_reviews), 'legacy review survives column rename';
  assert not exists(select from weekly_reel_queue), 'keep a reviewed legacy draft';
  update weekly_reel_drafts set reviewed_at=null;
  assert (select not notice_only and id is not null and recap_id='classic' and cardinality(video_keys)=3
    from weekly_reel_queue), 'a notified but unreviewed legacy draft gets a video cut';
end $$;
reset role;

savepoint fresh_week;
delete from weekly_reel_drafts;
delete from strava_story_drafts;
set local fixture.at='2026-03-29 17:09:59Z';
do $$ begin
  assert (select week_number=12 and not notice_only from weekly_reel_queue);
end $$;
set local fixture.at='2026-03-29 17:10:00Z';
do $$ begin
  update workout_week_exports set drive=drive #- '{files,S13_2026-03-23_2026-03-29_bilan_stack_white.webm}';
  assert (select week_number=13 and filename='S13_2026-03-23_2026-03-29_bilan_animation_white.webm'
    and recap_id='classic' and id is null and not notice_only from weekly_reel_queue),
    'Sunday 19:10 Paris with no Stack or Stories';
  update content_assets set suggested_title='Strava overlay' where drive_file_id='alternate';
  update content_assets set duration_seconds=0.99 where drive_file_id='midweek';
  update content_assets set reuse_allowed_after=now()+interval '1 day' where drive_file_id='monday';
  assert not exists(select from weekly_reel_queue), 'no photos, short, branded, reserved or prior-week footage';
  update content_assets set reuse_allowed_after=null, duration_seconds=1 where drive_file_id='monday';
  assert (select cardinality(video_keys)=1 from weekly_reel_queue), 'one full second of clean video suffices';
  update workout_week_exports set drive=jsonb_set(drive,'{weeklyParent}','"wrong-parent"');
  assert not exists(select from weekly_reel_queue), 'wrong folder';
  update workout_week_exports set drive=jsonb_set(drive,'{weeklyParent}','"fixture-parent"')
    #- '{files,S13_2026-03-23_2026-03-29_bilan_animation_white.webm}';
  assert not exists(select from weekly_reel_queue), 'classic animation required';
end $$;
rollback to fresh_week;

set local role service_role;
do $$ declare t timestamptz:=current_setting('fixture.at'); begin
  assert (select video_keys=array(select video_key from weekly_reel_videos
    where week_start='2026-03-23' order by id) from weekly_reel_queue), 'snapshot sorted by immutable asset ID';
  update weekly_reel_drafts set status='rendering', attempts=attempts+1, recap_id='classic',
    next_attempt_at=t+interval '20 minutes', notified_at=null;
  assert not exists(select from weekly_reel_queue) and not exists(select from weekly_reel_reviews), 'active lease';
  update weekly_reel_drafts set next_attempt_at=t;
  assert (select not notice_only from weekly_reel_queue), 'expired video lease retries';
  update weekly_reel_drafts set status='ready', rendered_at=t, video_count=2, photo_count=0,
    video_keys=(select video_keys from weekly_reel_queue), story_keys=null, reconstruct_stories=false,
    asset_ids=array(select id from weekly_reel_videos where drive_file_id in ('midweek','monday') order by shot_day desc);
  assert (select notice_only from weekly_reel_queue) and (select video_count=2 from weekly_reel_reviews),
    'selection can be a reordered subset, notification retry keeps the original version';
  begin
    update weekly_reel_drafts set video_count=1,photo_count=1;
    raise exception 'photo accepted in video cut';
  exception when check_violation then null;
  end;
  update weekly_reel_drafts set notified_at=t;
  assert not exists(select from weekly_reel_queue), 'notification delivered once';
end $$;
reset role;

savepoint grid_rerender;
update workout_week_exports set drive=jsonb_set(drive,
  '{files,S13_2026-03-23_2026-03-29_bilan_grid_motion_white.webm}','"grid"') where week_start='2026-03-23';
do $$ declare draft weekly_reel_drafts; begin
  select * into draft from weekly_reel_drafts;
  assert exists(select from weekly_reel_reviews), 'retain current Classic review';
  assert (select recap_id='grid' from weekly_reel_queue), 'prefer the grid';
  assert not has_function_privilege('authenticated','public.request_weekly_remix(uuid,int)','execute');
  assert not request_weekly_remix(draft.id,draft.attempts+1);
  update weekly_reel_drafts set music_claim=gen_random_uuid();
  assert not request_weekly_remix(draft.id,draft.attempts);
  update weekly_reel_drafts set music_claim=null,status='shared';
  assert not request_weekly_remix(draft.id,draft.attempts);
  update weekly_reel_drafts set status='ready';
  assert request_weekly_remix(draft.id,draft.attempts);
  assert not request_weekly_remix(draft.id,draft.attempts);
  perform set_config('fixture.at',(now()+interval '10 weeks')::text,true);
  assert exists(select from weekly_reel_queue where remix=1 and not notice_only and recap_id='grid'), 'manual edits outside the automatic window';
end $$;
rollback to grid_rerender;

do $$ begin
  update content_assets set checksum='changed' where drive_file_id='midweek';
  assert not exists(select from weekly_reel_reviews) and (select not notice_only from weekly_reel_queue),
    'changed selected bytes block review and trigger a new cut';
  update content_assets set checksum=null,usage_status='approved_pending' where drive_file_id='midweek';
  assert not exists(select from weekly_reel_reviews), 'selected video must stay selectable';
  update content_assets set usage_status='unused' where drive_file_id='midweek';
  assert exists(select from weekly_reel_reviews) and not exists(select from weekly_reel_queue);
  update content_assets set duration_seconds=9 where drive_file_id='alternate';
  assert (select not notice_only from weekly_reel_queue), 'refresh when even unselected planner inputs change';
  update weekly_reel_drafts set status='shared';
  assert exists(select from weekly_reel_reviews) and not exists(select from weekly_reel_queue), 'protect shared cut';
  update weekly_reel_drafts set status='dismissed';
  assert not exists(select from weekly_reel_queue), 'protect dismissed cut';
  update weekly_reel_drafts set status='ready',reviewed_at=now();
  assert not exists(select from weekly_reel_queue), 'protect reopened cut';
  update workout_week_exports set privacy_change=true;
  assert not exists(select from weekly_reel_reviews), 'withdrawn classic recap hides the video';
  update workout_week_exports set privacy_change=false,drive=jsonb_set(drive,
    '{files,S13_2026-03-23_2026-03-29_bilan_animation_white.webm}','"replacement"');
  update weekly_reel_drafts set reviewed_at=null;
  assert not exists(select from weekly_reel_reviews) and
    (select recap_id='replacement' and not notice_only from weekly_reel_queue), 'changed classic recap';
end $$;
rollback;
