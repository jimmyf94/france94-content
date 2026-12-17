-- Private review only. No post_candidates or publishing_jobs, even on manual confirmation.
create table public.strava_story_drafts (
  id uuid primary key default gen_random_uuid(),
  activity_id bigint not null unique,
  asset_id uuid not null unique references public.content_assets(id) on delete cascade,
  export_revision uuid not null,
  status text not null default 'rendering' check (status in ('rendering','ready','dismissed','shared')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  notified_at timestamptz,
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.strava_story_drafts enable row level security;
revoke all on public.strava_story_drafts from public, anon, authenticated;
grant select,insert,update on public.strava_story_drafts to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('strava-stories','strava-stories',false,31457280,array['image/jpeg','video/mp4']);

alter table public.drive_inbox_poll add column stories_dispatched_at timestamptz;
grant update (stories_dispatched_at) on public.drive_inbox_poll to service_role;

-- The export registry is the index of the Drive folder. The gallery also enforces
-- Strava visibility. Recheck both on every review, download and notification.
create view public.strava_story_matches with (security_invoker = true) as
with workouts as (
  select e.id as activity_id, e.revision as export_revision, e.activity_date,
    g.start_date_local, g.distance_m, a.start_date, a.elapsed_time_s,
    case when g.discipline in ('swim','bike','run') then g.discipline
      when g.sport_type in ('WeightTraining','Crossfit') then 'strength' end as sport,
    e.drive->>'root' as root_id, e.drive->>'folder' as folder_id,
    png.overlay_id, png.layout, png.filename
  from public.workout_route_exports e
  join public.workout_overlay_gallery g on g.id=e.id and g.revision=e.revision
  join public.strava_activities a on a.id=e.id
  cross join lateral (
    select file.value as overlay_id, split_part(s.suffix,'_',2) as layout, file.key as filename
    from unnest(array['_recap_white.png','_stats_white.png','_recap_black.png','_stats_black.png',
                      '_recap_orange.png','_recap_red.png','_stats_orange.png','_stats_red.png'])
      with ordinality as s(suffix, priority)
    join lateral jsonb_each_text(e.drive->'files') file on file.key=(e.drive->>'stem')||s.suffix
    where file.value ~ '^[A-Za-z0-9_-]+$'
    order by s.priority limit 1
  ) png
  where e.status='exported' and e.queue is distinct from 'withdraw'
    and e.activity_date=g.start_date_local::date
    and right(e.drive->>'stem',length(e.id::text)+1)='_'||e.id::text
    and split_part(e.drive->>'stem','_',2)=to_char(e.activity_date,'YYYY-MM-DD')
    -- Pin the requested private root without putting its Drive URL into the public repo.
    and sha256(convert_to(e.drive->>'root','UTF8')) =
      decode('93855c79a8b4e52632c439c87b4316f224d0125469de73807d332edbeea6e7da','hex')
)
select d.id, w.activity_id, w.export_revision, w.activity_date, w.distance_m, w.layout,
  case w.sport when 'run' then 'Running' when 'bike' then 'Cycling'
    when 'swim' then 'Swimming' when 'strength' then 'Strength' end as discipline,
  w.root_id, w.folder_id, w.overlay_id, w.filename,
  c.id as asset_id, c.drive_file_id, c.media_type, c.suggested_title as source_title,
  -- Hide obsolete bytes until the new overlay has been rendered on this draft.
  case when d.export_revision<>w.export_revision then 'rendering' else d.status end as status,
  d.attempts, d.created_at,
  (d.notified_at is null and d.reviewed_at is null) as needs_notice,
  (w.start_date between now()-interval '48 hours' and now()
    and (d.id is null or d.status='rendering' or
      (d.status='ready' and (d.export_revision<>w.export_revision or
        (d.notified_at is null and d.reviewed_at is null))))
    and coalesce(d.next_attempt_at,now()) <= now()) as due
from workouts w
left join public.strava_story_drafts d on d.activity_id=w.activity_id
cross join lateral (
  select m.id, m.media_type, m.drive_file_id, m.suggested_title
  from public.content_assets m
  -- Ingest stores offset-free camera EXIF as wall time with a Z suffix.
  -- QuickTime timestamps are UTC instants. Use the actual workout offset for those.
  cross join lateral (select case
    when m.media_type='image' and m.metadata_raw #>> '{imageMediaMetadata,time}' ~ '^[0-9]{4}:[0-9]{2}:[0-9]{2} '
      then m.capture_time at time zone 'UTC'
    else w.start_date_local + (m.capture_time-w.start_date) end as local_capture) t
  where m.status='processed' and m.analysis_status='complete'
    and m.media_type in ('image','video') and m.activity=w.sport
    and m.capture_time is not null and t.local_capture::date=w.activity_date
    and m.candidate_eligibility='eligible' and m.hard_locked is not true
    and m.publish_recommendation is distinct from 'archive'
    and m.publish_recommendation is distinct from 'needs_human_review'
    and coalesce(m.usage_status,'unused') not in ('archived','hard_locked')
    and (d.asset_id=m.id or (d.id is null
      and coalesce(m.usage_status,'unused') in ('unused','suggested','story_used_reusable_later')
      and (m.reuse_allowed_after is null or m.reuse_allowed_after<=now())
      and not exists (select from public.strava_story_drafts used where used.asset_id=m.id)))
  order by (t.local_capture between w.start_date_local-interval '15 minutes'
      and w.start_date_local + coalesce(w.elapsed_time_s,0)*interval '1 second'+interval '15 minutes') desc,
    coalesce(m.quality_score,0) desc,
    (m.publish_recommendation in ('story_only','publish_now')) desc nulls last,
    (m.video_height>m.video_width) desc nulls last,
    abs(extract(epoch from t.local_capture-w.start_date_local)), m.id
  limit 1
) c
where (coalesce(d.status,'rendering') in ('rendering','ready') and w.start_date between now()-interval '48 hours' and now())
   or d.export_revision=w.export_revision;
revoke all on public.strava_story_matches from public, anon, authenticated;
grant select on public.strava_story_matches to service_role;
