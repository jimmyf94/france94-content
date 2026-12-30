-- Both automatic drafts and the Studio picker call this function. Timing is
-- evidence for this Story only. Never change the asset's library classification.
create or replace function public.story_media_for_workout(
  p_sport text, p_day date, p_local timestamp, p_start timestamptz, p_elapsed numeric, p_pinned uuid
) returns table(id uuid, media_type text, drive_file_id text, suggested_title text)
language sql stable security invoker set search_path = '' as $$
  -- Include workouts whose overlays haven't arrived yet when breaking ties.
  -- A virtual course can report a different zone from the camera in France.
  with sessions as materialized (
    select a.id, a.start_date, a.start_date_local, a.elapsed_time_s * interval '1 second' as duration,
      case when a.sport_type='VirtualRide' then a.start_date at time zone 'Europe/Paris'
           else a.start_date_local end as camera_start
    from public.strava_activities a
    where a.start_date_local >= p_day and a.start_date_local < p_day + 1
  ), workout as (
    select s.id, s.camera_start from sessions s
    where s.start_date=p_start and s.start_date_local=p_local
    order by s.id limit 1
  )
  select m.id, m.media_type, m.drive_file_id, m.suggested_title
  from public.content_assets m
  cross join workout w
  -- Ingest stores offset-free photo EXIF as wall time with a Z suffix.
  -- For timestamped photos and QuickTime video, compare actual UTC instants.
  cross join lateral (select case
    when m.media_type='image' and m.metadata_raw #>> '{imageMediaMetadata,time}' ~ '^[0-9]{4}:[0-9]{2}:[0-9]{2} '
      then m.capture_time at time zone 'UTC' end as wall_time) camera
  cross join lateral (select coalesce(camera.wall_time-w.camera_start, m.capture_time-p_start) as since_start) t
  cross join lateral (select greatest(interval '0', -t.since_start,
    t.since_start - coalesce(p_elapsed,0)*interval '1 second') as gap) timing
  where p_sport in ('swim','bike','run','strength')
    and m.status='processed' and m.analysis_status='complete'
    and m.media_type in ('image','video') and m.capture_time is not null
    and coalesce(camera.wall_time, p_local+t.since_start)::date=p_day
    and m.candidate_eligibility='eligible' and m.hard_locked is not true
    and m.manually_marked_stale_at is null and m.needs_full_video_review is not true
    and m.publish_recommendation is distinct from 'archive'
    and m.publish_recommendation is distinct from 'needs_human_review'
    and coalesce(m.usage_status,'unused') not in ('archived','hard_locked')
    and (p_pinned=m.id or (coalesce(m.usage_status,'unused') in ('unused','suggested','story_used_reusable_later')
      and (m.reuse_allowed_after is null or m.reuse_allowed_after<=now())
      and not exists (select from public.strava_story_drafts used where used.asset_id=m.id)))
    and (m.activity=p_sport or (
      coalesce(m.activity,'other') in ('travel','personal','recovery','route','other')
      and p_elapsed>0 and timing.gap<=interval '15 minutes'
      -- A second session at least as close vetoes a new timing match. A late
      -- import must not dislodge a pinned draft that still passes all safeguards.
      and (p_pinned=m.id or not exists (
        select from sessions other where other.id<>w.id
          and coalesce(camera.wall_time-other.camera_start, m.capture_time-other.start_date)
              between -timing.gap and other.duration+timing.gap
      ))
    ))
  order by (m.id=p_pinned) desc nulls last,
    (timing.gap<=interval '15 minutes') desc,
    coalesce(m.activity=p_sport,false) desc,
    case when m.activity is distinct from p_sport then timing.gap end,
    coalesce(m.quality_score,0) desc,
    (m.publish_recommendation in ('story_only','publish_now')) desc nulls last,
    (m.video_height>m.video_width) desc nulls last,
    abs(extract(epoch from t.since_start)), m.id
  limit 3
$$;
revoke all on function public.story_media_for_workout(text,date,timestamp,timestamptz,numeric,uuid) from public, anon, authenticated;
grant execute on function public.story_media_for_workout(text,date,timestamp,timestamptz,numeric,uuid) to service_role;
