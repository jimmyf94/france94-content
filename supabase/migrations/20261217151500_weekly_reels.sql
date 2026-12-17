-- One private review per ISO week. This queue has no connection to publishing jobs.
create table public.weekly_reel_drafts (
  id uuid primary key default gen_random_uuid(),
  week_start date not null unique check (extract(isodow from week_start) = 1),
  source_hash text not null,
  stack_id text not null,
  status text not null default 'rendering' check (status in ('rendering','ready','dismissed','shared')),
  attempts integer not null check (attempts > 0),
  next_attempt_at timestamptz not null,
  asset_ids uuid[] not null default '{}',
  video_count integer not null default 0 check (video_count >= 0),
  photo_count integer not null default 0 check (photo_count >= 0),
  duration_seconds numeric,
  rendered_at timestamptz,
  reviewed_at timestamptz,
  notified_at timestamptz,
  check (status='rendering' or (rendered_at is not null and duration_seconds is not null
    and duration_seconds > 0 and cardinality(asset_ids) >= 3
    and cardinality(asset_ids)=video_count+photo_count))
);
alter table public.weekly_reel_drafts enable row level security;
revoke all on public.weekly_reel_drafts from public, anon, authenticated;
grant select,insert,update on public.weekly_reel_drafts to service_role;
insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('weekly-reels','weekly-reels',false,52428800,array['video/mp4']);

alter table public.drive_inbox_poll add column weekly_reels_dispatched_at timestamptz;
grant update (weekly_reels_dispatched_at) on public.drive_inbox_poll to service_role;

-- The exporter manifest is the index. Pin the requested weekly parent without
-- committing its Drive ID and never use a partially updated or withdrawn recap.
create view public.weekly_reel_weeks with (security_invoker=true) as
select w.week_start, w.week_start+6 as week_end, extract(week from w.week_start)::int as week_number,
  w.source_hash, w.drive->>'weeklyParent' as parent_id, w.drive->>'folder' as folder_id,
  file.name as filename, w.drive->'files'->>file.name as stack_id
from public.workout_week_exports w
cross join lateral (select 'S'||extract(week from w.week_start)::int||'_'||
  to_char(w.week_start,'YYYY-MM-DD')||'_'||to_char(w.week_start+6,'YYYY-MM-DD')||
  '_bilan_stack_white.webm' as name) file
where w.status='exported' and not w.dirty and not w.privacy_change and w.source_hash is not null
  and w.drive->>'folder' ~ '^[A-Za-z0-9_-]+$'
  and w.drive->'files'->>file.name ~ '^[A-Za-z0-9_-]+$'
  and sha256(convert_to(w.drive->>'weeklyParent','UTF8')) =
      decode('dc959a3fbed27dbca9e7eb168bb292a64fee4a44ea8cab45574b65b4d10afee4','hex');

-- Ingest stores offset-free photo EXIF as wall time with a Z suffix.
-- Video creation timestamps are instants. Use the same calendar as the Sunday job.
create view public.weekly_reel_sources with (security_invoker=true) as
select m.id, m.drive_file_id, m.media_type, m.activity, m.duration_seconds,
  m.video_width, m.video_height, m.quality_score, m.human_score, m.publish_recommendation,
  m.checksum, m.visual_summary, m.suggested_title, t.local_capture::date as shot_day,
  date_trunc('week',t.local_capture)::date as week_start,
  (coalesce(m.usage_status,'unused') in ('unused','suggested','story_used_reusable_later')
   and (m.reuse_allowed_after is null or m.reuse_allowed_after<=now())) as selectable
from public.content_assets m
cross join lateral (select case
  when m.media_type='image' and m.metadata_raw #>> '{imageMediaMetadata,time}' ~ '^[0-9]{4}:[0-9]{2}:[0-9]{2} '
    then m.capture_time at time zone 'UTC'
  else m.capture_time at time zone 'Europe/Paris' end as local_capture) t
where m.status='processed' and m.analysis_status='complete' and m.capture_time is not null
  and m.media_type in ('image','video') and m.activity in ('swim','bike','run','strength','mobility')
  and m.candidate_eligibility='eligible' and m.hard_locked is not true and m.needs_full_video_review is not true
  and m.manually_marked_stale_at is null and m.drive_file_id ~ '^[A-Za-z0-9_-]+$'
  and coalesce(m.file_size,0) <= 524288000
  and coalesce(m.usage_status,'unused') not in ('archived','hard_locked')
  and coalesce(m.publish_recommendation,'') not in ('archive','needs_human_review')
  and (coalesce(m.visual_summary,'')||' '||coalesce(m.suggested_title,'')) !~* '(strava|incrustation|stats overlay|GPS overlay|bilan hebdo)';

create view public.weekly_reel_reviews with (security_invoker=true) as
select d.id,w.week_start,w.week_end,w.week_number,d.video_count,d.photo_count,
  d.duration_seconds,d.status,d.rendered_at,d.attempts
from public.weekly_reel_drafts d
join public.weekly_reel_weeks w using (week_start,source_hash,stack_id)
where d.status in ('ready','dismissed','shared')
  and (select count(*) from public.weekly_reel_sources m
       where m.id=any(d.asset_ids) and m.week_start=d.week_start)=cardinality(d.asset_ids);

-- Exactly one eligible window, Sunday 19:10 Paris through the following Sunday.
-- The same five-minute poll catches late exports and delayed media imports.
create view public.weekly_reel_queue with (security_invoker=true) as
select w.*,d.id,d.attempts,d.status,
  (r.id is not null) as notice_only
from public.weekly_reel_weeks w
left join public.weekly_reel_drafts d on d.week_start=w.week_start
left join public.weekly_reel_reviews r on r.id=d.id
where w.week_start = date_trunc('week',(now() at time zone 'Europe/Paris') - interval '6 days 19 hours 10 minutes')::date
  and (d.id is null or (d.next_attempt_at<=now() and
       (d.status='rendering' or (d.status='ready' and d.reviewed_at is null and
         (r.id is null or d.notified_at is null)))))
  and (r.id is not null
      or exists(select from public.weekly_reel_sources m
        where m.week_start=w.week_start and m.selectable offset 2 limit 1));

revoke all on public.weekly_reel_weeks, public.weekly_reel_sources, public.weekly_reel_reviews,
  public.weekly_reel_queue from public, anon, authenticated;
grant select on public.weekly_reel_weeks, public.weekly_reel_sources, public.weekly_reel_reviews,
  public.weekly_reel_queue to service_role;
