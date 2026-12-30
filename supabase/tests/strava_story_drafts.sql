-- Run only against an empty, disposable PG17 cluster as its owner:
-- createdb strava_story_test && psql -X -d strava_story_test -f supabase/tests/strava_story_drafts.sql
\set ON_ERROR_STOP on
begin;
do $$ begin
  if current_database() <> 'strava_story_test' or to_regclass('public.content_assets') is not null then
    raise exception 'Requires a disposable, empty strava_story_test database';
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
create table public.workout_route_exports (id bigint, revision uuid, activity_date date, status text, queue text, drive jsonb);
create table public.workout_overlay_gallery (
  id bigint, revision uuid, start_date_local timestamp, distance_m numeric, discipline text, sport_type text
);
create table public.strava_activities (
  id bigint, start_date timestamptz, elapsed_time_s int, start_date_local timestamp, sport_type text
);
create table public.content_assets (
  id uuid primary key default gen_random_uuid(), media_type text default 'video', drive_file_id text, suggested_title text,
  metadata_raw jsonb, capture_time timestamptz, activity text default 'bike', quality_score numeric,
  status text default 'processed', analysis_status text default 'complete', candidate_eligibility text default 'eligible',
  hard_locked boolean, publish_recommendation text, usage_status text, reuse_allowed_after timestamptz,
  video_width int, video_height int, manually_marked_stale_at timestamptz, needs_full_video_review boolean, checksum text, duration_seconds numeric
);
grant select on all tables in schema public to service_role;
\ir ../migrations/20261217090000_strava_story_drafts.sql
\ir ../migrations/20261217093200_strava_story_orange.sql
\ir ../migrations/20261217095000_strava_story_publish.sql
\ir ../migrations/20261220152000_story_options.sql
\ir ../migrations/20261221190000_story_workout_timing.sql

-- Substitute only the private folder fingerprint inside this transaction.
do $$ begin
  execute 'create or replace view public.strava_story_matches with (security_invoker = true) as ' ||
    regexp_replace(pg_get_viewdef('public.strava_story_matches'), '[a-f0-9]{64}',
      encode(sha256(convert_to('fixture-root','UTF8')), 'hex'));
  assert (select not public from storage.buckets where id='strava-stories');
  assert (select relrowsecurity from pg_class where oid='public.strava_story_drafts'::regclass);
  assert not has_table_privilege('authenticated','public.strava_story_matches','select');
  assert not has_table_privilege('anon','public.strava_story_drafts','select');
  assert not has_function_privilege('authenticated','public.story_media_for_workout(text,date,timestamp,timestamptz,numeric,uuid)','execute');
  assert not has_function_privilege('anon','public.story_media_for_workout(text,date,timestamp,timestamptz,numeric,uuid)','execute');
end $$;

-- 23:30 UTC yesterday is 00:30 local today. Use relative dates even near midnight.
insert into strava_activities values (42,current_date-interval '30 min',3600,current_date+time '00:30','Ride');
insert into workout_overlay_gallery values (42,gen_random_uuid(),current_date+time '00:30',12000,'bike','Ride');
insert into workout_route_exports
select id,revision,current_date,'exported',null,
  jsonb_build_object('root','fixture-root','folder','day','stem',stem,'files',
    jsonb_build_object(stem||'_stats_white.png','stats',stem||'_recap_white.png','white',
                       stem||'_recap_orange.png','recap',
                       stem||'_recap_red.png','red',stem||'_recap_white.svg','svg'))
from workout_overlay_gallery, (select 'S01_'||current_date||'_Cycling_12km_42' as stem) s;
insert into content_assets (drive_file_id,capture_time,quality_score) values
  ('no-date',null,10), ('yesterday',current_date-interval '61 min',10),
  ('tomorrow',current_date+time '23:01',10), ('off-session',current_date+time '14:00',10),
  ('locked',current_date-interval '28 min',10), ('wrong-sport',current_date-interval '27 min',10),
  ('excluded',current_date-interval '26 min',10), ('closer',current_date-interval '29 min',6),
  ('best',current_date-interval '20 min',8);
update content_assets set hard_locked=true where drive_file_id='locked';
update content_assets set activity='run' where drive_file_id='wrong-sport';
update content_assets set candidate_eligibility='excluded' where drive_file_id='excluded';

-- A 00:30–01:30 swim at UTC+1. Camera EXIF is wall time, video timestamps are UTC.
savepoint timing;
update strava_activities set sport_type='Swim';
update workout_overlay_gallery set discipline='swim',sport_type='Swim';
delete from content_assets;
insert into content_assets (drive_file_id,activity,media_type,capture_time,metadata_raw,quality_score) values
  ('post-swim','travel','image',current_date+time '01:37:50',
   jsonb_build_object('imageMediaMetadata',jsonb_build_object('time',to_char(current_date,'YYYY:MM:DD')||' 01:37:50')),9),
  ('in-pool','swim','video',current_date+time '00:20',null,4),
  ('afternoon','swim','video',current_date+time '13:00',null,10);
do $$ begin
  assert (select array_agg(drive_file_id order by ordinality)=array['in-pool','post-swim','afternoon']
    from story_media_for_workout('swim',current_date,current_date+time '00:30',current_date-interval '30 min',3600,null)
    with ordinality), 'prefer a clear session match, then nearby media, then other same-day swims';
  delete from content_assets where activity='swim';
  assert (select drive_file_id='post-swim' from strava_story_matches), 'EXIF photo 7m50 after a swim';
  assert not exists (select from story_media_for_workout(null,current_date,current_date+time '00:30',
    current_date-interval '30 min',3600,null)), 'unsupported workouts cannot take ambiguous media';
end $$;
insert into strava_story_drafts (activity_id,asset_id,export_revision,status)
  select activity_id,asset_id,export_revision,'ready' from strava_story_matches;
insert into content_assets (drive_file_id,activity,capture_time,quality_score) values
  ('before','other',current_date-interval '45 min',5), ('after','other',current_date+time '00:45',5),
  ('too-early','other',current_date-interval '45 min 1 sec',10), ('too-late','other',current_date+time '00:45:01',10),
  ('undated','travel',null,10), ('different-sport','bike',current_date,10),
  ('blocked','other',current_date,10), ('review','other',current_date,10), ('excluded','travel',current_date,10),
  ('archive','other',current_date,10), ('cooldown','other',current_date,10),
  ('admin','admin',current_date,10), ('ad','sponsor',current_date,10), ('hold','personal',current_date,10);
update content_assets set hard_locked=true where drive_file_id='blocked';
update content_assets set needs_full_video_review=true where drive_file_id='review';
update content_assets set candidate_eligibility='excluded' where drive_file_id='excluded';
update content_assets set publish_recommendation='archive' where drive_file_id='archive';
update content_assets set publish_recommendation='needs_human_review' where drive_file_id='hold';
update content_assets set reuse_allowed_after=now()+interval '1 day' where drive_file_id='cooldown';
do $$ begin
  assert (select array_agg(drive_file_id order by drive_file_id)=array['after','before','post-swim']
    from strava_story_options), 'only eligible videos within the inclusive 15-minute margins';
end $$;

-- A later import starts exactly 7m50 after the photo. Never unpin an existing choice.
insert into strava_activities values (43,current_date+time '00:45:40',1800,current_date+time '01:45:40','Run');
insert into workout_overlay_gallery values (43,gen_random_uuid(),current_date+time '01:45:40',5000,'run','Run');
do $$ begin
  assert (select drive_file_id='post-swim' from strava_story_matches), 'a later tie preserves the draft';
  update content_assets set hard_locked=true where drive_file_id='post-swim';
  assert not exists (select from strava_story_matches), 'pinning cannot bypass a lock';
  update content_assets set hard_locked=false where drive_file_id='post-swim';
  delete from strava_story_drafts;
  assert (select array_agg(drive_file_id)=array['before']
    from story_media_for_workout('swim',current_date,current_date+time '00:30',current_date-interval '30 min',3600,null)),
    'skip a tie and a clip closer to the run';
  assert (select array_agg(drive_file_id order by drive_file_id)=array['after','too-late']
    from story_media_for_workout('run',current_date,current_date+time '01:45:40',current_date+time '00:45:40',1800,null)),
    'the closer workout gets the clips, neither gets the tied photo';
  delete from content_assets;
  insert into content_assets (drive_file_id,activity,capture_time) values ('unclassified',null,current_date+time '00:20');
  assert exists (select from strava_story_matches where drive_file_id='unclassified');
  update strava_activities set start_date=current_date+time '00:15',start_date_local=current_date+time '01:15' where id=43;
  assert not exists (select from strava_story_matches), 'both workouts in progress, no unambiguous owner';
  delete from content_assets;
  update workout_overlay_gallery set start_date_local=current_date+time '00:05' where id=42;
  update strava_activities set start_date=current_date-interval '55 min',start_date_local=current_date+time '00:05' where id=42;
  insert into content_assets (drive_file_id,activity,capture_time) values ('previous-day','other',current_date-interval '61 min');
  assert not exists (select from strava_story_matches), 'a close capture still needs the same local date';
end $$;
rollback to timing;

-- A virtual world's local clock can differ from the athlete's camera by hours.
savepoint virtual_clock;
insert into strava_activities values (44,'2025-01-03 09:56:29+00',3600,'2025-01-03 04:56:29','VirtualRide');
insert into workout_overlay_gallery values (44,gen_random_uuid(),'2025-01-03 04:56:29',30000,'bike','VirtualRide');
insert into content_assets (drive_file_id,activity,media_type,capture_time,metadata_raw) values
  ('paris-photo','other','image','2025-01-03 10:57+00','{"imageMediaMetadata":{"time":"2025:01:03 10:57:00"}}'),
  ('virtual-clock','other','image','2025-01-03 04:57+00','{"imageMediaMetadata":{"time":"2025:01:03 04:57:00"}}'),
  ('utc-video','other','video','2025-01-03 09:57+00',null);
do $$ begin
  assert (select array_agg(drive_file_id order by drive_file_id)=array['paris-photo','utc-video']
    from story_media_for_workout('bike','2025-01-03','2025-01-03 04:56:29','2025-01-03 09:56:29+00',3600,null)),
    'match physical Paris capture times for a VirtualRide, not the virtual world clock';
end $$;
rollback to virtual_clock;

set local role service_role;
do $$ begin
  assert (select due and drive_file_id='best' and overlay_id='recap' and layout='recap'
          from strava_story_matches), 'exact sport and local day, then session, quality and one layout';
end $$;
insert into strava_story_drafts (activity_id,asset_id,export_revision,status)
select activity_id,asset_id,export_revision,'ready' from strava_story_matches;
do $$ begin
  update strava_story_drafts set next_attempt_at=now()+interval '15 min';
  assert (select not due from strava_story_matches), 'live leases block retries';
  update strava_story_drafts set next_attempt_at=now()-interval '1 second';
  assert (select due from strava_story_matches), 'failed notification retries without re-render';
  update strava_story_drafts set status='dismissed';
  assert (select not due from strava_story_matches), 'dismissal cancels delivery';
  update strava_story_drafts set status='ready', notified_at=now();
  assert (select not due from strava_story_matches), 'sent notices must not repeat';
  update strava_story_drafts set refresh_requested=true;
  assert (select due and status='ready' and not needs_notice from strava_story_matches),
    'the current preview stays available until a replacement is ready';
  update strava_story_drafts set refresh_requested=false;
  begin
    insert into strava_story_drafts (activity_id,asset_id,export_revision)
      select 42,id,gen_random_uuid() from content_assets where drive_file_id='closer';
    raise exception 'duplicate workout accepted';
  exception when unique_violation then null;
  end;
  begin
    insert into strava_story_drafts (activity_id,asset_id,export_revision)
      select 43,asset_id,export_revision from strava_story_matches;
    raise exception 'duplicate media accepted';
  exception when unique_violation then null;
  end;
end $$;
savepoint before_change;
do $$ declare draft strava_story_drafts; alt uuid; token uuid; fingerprint text; begin
  select * into draft from strava_story_drafts;
  assert (select array_agg(drive_file_id order by position)=array['best','closer','off-session'] from strava_story_options);
  assert not has_table_privilege('authenticated','public.strava_story_options','select');
  assert not has_function_privilege('anon','public.request_story_render(uuid,int,uuid,uuid,text,uuid)','execute');
  select asset_id into alt from strava_story_options where position=2;
  assert not request_story_render(draft.id,10,draft.export_revision,alt);
  assert not request_story_render(draft.id,0,draft.export_revision,(select id from content_assets where drive_file_id='locked'));
  update strava_story_drafts set ig_publish_token=gen_random_uuid();
  assert not request_story_render(draft.id,0,draft.export_revision,alt);
  update strava_story_drafts set ig_publish_token=null;
  select source_key into fingerprint from strava_story_options where asset_id=alt;
  token:=claim_story_preview(draft.id,alt,fingerprint);
  assert token is not null;
  assert claim_story_preview(draft.id,alt,fingerprint) is null;
  assert not request_story_render(draft.id,0,draft.export_revision,alt,'select',token);
  update strava_story_previews set ready=true where render_id=token;
  assert not request_story_render(draft.id,0,draft.export_revision,alt,'select',gen_random_uuid());
  assert request_story_render(draft.id,0,draft.export_revision,alt,'select',token);
  assert (select media_id=token and attempts=1 and not refresh_requested from strava_story_matches);
  assert (select preview_id=draft.id from strava_story_options where asset_id=draft.asset_id);
  assert request_story_render(draft.id,1,draft.export_revision,draft.asset_id,'select',draft.id);
  assert (select media_id=draft.id and attempts=2 and drive_file_id='best' from strava_story_matches);
  assert request_story_render(draft.id,2,draft.export_revision,alt,'select',token);
  assert request_story_render(draft.id,3,draft.export_revision,alt);
  assert not request_story_render(draft.id,3,draft.export_revision,alt);
  assert (select due and refresh_requested and drive_file_id='closer' from strava_story_matches);
end $$;
rollback to before_change;
savepoint older;
reset role;
update strava_activities set start_date=start_date-interval '72 hours';
update content_assets set capture_time=capture_time-interval '72 hours' where media_type='video';
set local role service_role;
do $$ declare draft strava_story_drafts; begin
  select * into draft from strava_story_drafts;
  assert exists (select from strava_story_options where not selected and not preparing);
  assert not exists(select from strava_story_options where due);
  assert request_story_render(draft.id,0,draft.export_revision,draft.asset_id,'prepare');
  assert exists(select from strava_story_options where due);
  assert request_story_render(draft.id,0,draft.export_revision,draft.asset_id);
  assert (select due and clip_variant=1 from strava_story_matches);
end $$;
rollback to older;
savepoint before_publish;
do $$ declare attempt uuid := gen_random_uuid(); begin
  update strava_story_drafts set ig_publish_token=attempt,ig_started_at=now()
    where status='ready' and ig_publish_token is null and ig_published_at is null;
  assert found, 'owner can claim the current draft';
  update strava_story_drafts set ig_publish_token=gen_random_uuid()
    where status='ready' and ig_publish_token is null and ig_published_at is null;
  assert not found, 'another tab cannot claim the same draft';
  update strava_story_drafts set ig_submit_at=now(),ig_container_id='123' where ig_publish_token=attempt;
  update strava_story_drafts set ig_publish_token=null where ig_publish_token=attempt and ig_submit_at is null;
  assert not found, 'a timeout cannot release a submitted Story';
  update strava_story_drafts set ig_published_at=now(),status='shared' where ig_publish_token=attempt;
  begin
    update strava_story_drafts set status='ready';
    raise exception 'a published draft reopened';
  exception when check_violation then null;
  end;
end $$;
rollback to before_publish;
reset role;

do $$ begin
  update content_assets set quality_score=10 where drive_file_id='closer';
  assert (select drive_file_id='best' from strava_story_matches), 'a rendered match must stay pinned';
  update workout_route_exports set queue='withdraw';
  assert not exists(select from strava_story_matches), 'withdrawn routes must disappear immediately';
  update workout_route_exports set queue=null;
  update workout_route_exports set revision=gen_random_uuid();
  update workout_overlay_gallery set revision=(select revision from workout_route_exports);
  assert (select due and status='rendering' and not needs_notice from strava_story_matches),
    'a new overlay revision hides old bytes and re-renders without a second alert';
  update strava_story_drafts set status='shared';
  assert not exists(select from strava_story_matches), 'never regenerate a posted Story';
  delete from strava_story_drafts;
  update workout_route_exports set drive=drive #- array['files',(drive->>'stem')||'_recap_orange.png'];
  assert (select overlay_id='white' and layout='recap' from strava_story_matches), 'monochrome fallback preserves layout';
  update workout_route_exports set drive=drive #- array['files',(drive->>'stem')||'_recap_white.png'];
  update workout_route_exports set drive=drive #- array['files',(drive->>'stem')||'_recap_red.png'];
  assert (select layout='stats' and overlay_id='stats' from strava_story_matches), 'stats-only overlay fallback';
  delete from content_assets where drive_file_id in ('best','closer','off-session');
  assert not exists(select from strava_story_matches), 'no fallback to ineligible, undated or unrelated media';
  insert into content_assets (drive_file_id,media_type,capture_time,metadata_raw) values
    ('photo','image',current_date+time '23:45',
     jsonb_build_object('imageMediaMetadata',jsonb_build_object('time',to_char(current_date,'YYYY:MM:DD')||' 23:45:00')));
  assert (select drive_file_id='photo' from strava_story_matches), 'EXIF wall time must not shift to tomorrow';
  update workout_route_exports set drive=jsonb_set(drive,'{root}','"other-root"');
  assert not exists(select from strava_story_matches), 'unrelated Drive root';
  update workout_route_exports set drive=jsonb_set(drive,'{root}','"fixture-root"');
  update strava_activities set start_date=now()-interval '49 hours';
  assert not exists(select from strava_story_matches), 'no alerts for historical imports';
end $$;
rollback;
