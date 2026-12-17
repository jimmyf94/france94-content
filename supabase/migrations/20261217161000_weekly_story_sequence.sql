-- A single Story plus its animated weekly summary is a valid draft.
alter table public.weekly_reel_drafts
  add column story_keys text[],
  add column reconstruct_stories boolean not null default false,
  drop constraint weekly_reel_drafts_check,
  add constraint weekly_reel_complete check (status='rendering' or
    (rendered_at is not null and duration_seconds is not null and duration_seconds>0
     and cardinality(asset_ids)>0 and cardinality(asset_ids)=video_count+photo_count
     and (story_keys is null or cardinality(story_keys)=cardinality(asset_ids))));

-- Use the saved Story for each workout, including shared Stories outside the
-- 48-hour creation window. Check the current gallery even for a stored MP4.
-- If an exporter refresh superseded a graphic, rebuild with the same asset.
-- Historical reconstruction is opt-in per legacy week with no Studio Stories.
create view public.weekly_reel_stories with (security_invoker=true) as
with matches as (
  select w.week_start,g.start_date_local,e.id as activity_id,d.id as story_id,
    coalesce(d.export_revision=e.revision and not d.refresh_requested,false) as reuse_file,
    m.id as asset_id,m.media_type,m.drive_file_id,m.checksum,
    case m.activity when 'swim' then 'Swimming' when 'bike' then 'Cycling'
      when 'run' then 'Running' when 'strength' then 'Strength' end as discipline,
    e.drive->>'root' as root_id,e.drive->>'folder' as folder_id,png.overlay_id,png.filename,
    encode(sha256(convert_to(concat_ws('|',e.id,e.revision,png.overlay_id,d.id,d.attempts,
      d.refresh_requested,m.id,m.drive_file_id,m.checksum,m.media_type),'UTF8')),'hex') as story_key
  from public.weekly_reel_weeks w
  join public.workout_route_exports e on e.activity_date between w.week_start and w.week_end
  join public.workout_overlay_gallery g on g.id=e.id and g.revision=e.revision
  join public.strava_activities a on a.id=e.id
  left join public.strava_story_drafts d on d.activity_id=e.id
  left join public.weekly_reel_drafts r on r.week_start=w.week_start
  cross join lateral (
    select file.value as overlay_id,file.key as filename
    from unnest(array['_recap_orange.png','_recap_white.png','_recap_black.png','_recap_red.png',
                      '_stats_orange.png','_stats_white.png','_stats_black.png','_stats_red.png'])
      with ordinality as s(suffix, priority)
    join lateral jsonb_each_text(e.drive->'files') file on file.key=(e.drive->>'stem')||s.suffix
    where file.value ~ '^[A-Za-z0-9_-]+$'
    order by s.priority limit 1
  ) png
  cross join lateral (
    select c.id,c.media_type,c.drive_file_id,c.checksum,c.activity
    from public.content_assets c
    cross join lateral (select case
      when c.media_type='image' and c.metadata_raw #>> '{imageMediaMetadata,time}' ~ '^[0-9]{4}:[0-9]{2}:[0-9]{2} '
        then c.capture_time at time zone 'UTC'
      else g.start_date_local + (c.capture_time-a.start_date) end as local_capture) t
    where c.status='processed' and c.analysis_status='complete'
      and c.media_type in ('image','video') and c.drive_file_id ~ '^[A-Za-z0-9_-]+$'
      and c.candidate_eligibility='eligible' and c.hard_locked is not true
      and c.manually_marked_stale_at is null and c.needs_full_video_review is not true
      and coalesce(c.usage_status,'unused') not in ('archived','hard_locked')
      and coalesce(c.publish_recommendation,'') not in ('archive','needs_human_review')
      and c.activity=case when g.discipline in ('swim','bike','run') then g.discipline
        when g.sport_type in ('WeightTraining','Crossfit') then 'strength' end
      and t.local_capture::date=e.activity_date
      and (c.id=d.asset_id or (d.id is null and r.reconstruct_stories
        and exists(select from public.weekly_reel_sources s where s.id=c.id and s.selectable)
        and not exists(select from public.strava_story_drafts used where used.asset_id=c.id)))
    order by (t.local_capture between g.start_date_local-interval '15 minutes'
      and g.start_date_local+coalesce(a.elapsed_time_s,0)*interval '1 second'+interval '15 minutes') desc,
      coalesce(c.quality_score,0) desc,(c.publish_recommendation in ('story_only','publish_now')) desc nulls last,
      (c.video_height>c.video_width) desc nulls last,abs(extract(epoch from t.local_capture-g.start_date_local)),c.id
    limit 1
  ) m
  where e.status='exported' and e.queue is distinct from 'withdraw'
    and e.activity_date=g.start_date_local::date
    and right(e.drive->>'stem',length(e.id::text)+1)='_'||e.id::text
    and split_part(e.drive->>'stem','_',2)=to_char(e.activity_date,'YYYY-MM-DD')
    and sha256(convert_to(e.drive->>'root','UTF8')) =
      decode('93855c79a8b4e52632c439c87b4316f224d0125469de73807d332edbeea6e7da','hex')
    and (d.status in ('ready','shared') or
      (d.id is null and r.reconstruct_stories and not exists(
        select from public.strava_story_drafts sd join public.workout_route_exports se on se.id=sd.activity_id
        where se.activity_date between w.week_start and w.week_end)))
)
select distinct on (week_start,asset_id) * from matches order by week_start,asset_id,start_date_local,activity_id;

create view public.weekly_reel_story_sets with (security_invoker=true) as
select week_start, array_agg(story_key order by start_date_local,activity_id) as story_keys
from public.weekly_reel_stories group by week_start;

-- A dismissed, locked, withdrawn or superseded Story immediately invalidates
-- any draft containing it. Extra Stories can refresh a still-open draft.
create or replace view public.weekly_reel_reviews with (security_invoker=true) as
select d.id,w.week_start,w.week_end,w.week_number,d.video_count,d.photo_count,
  d.duration_seconds,d.status,d.rendered_at,d.attempts
from public.weekly_reel_drafts d
join public.weekly_reel_weeks w using (week_start,source_hash,stack_id)
left join public.weekly_reel_story_sets s on s.week_start=d.week_start
where d.status in ('ready','dismissed','shared') and
  (case when d.story_keys is null then
    (select count(*) from public.weekly_reel_sources m
      where m.id=any(d.asset_ids) and m.week_start=d.week_start)=cardinality(d.asset_ids)
   else d.story_keys <@ s.story_keys end);

create or replace view public.weekly_reel_queue with (security_invoker=true) as
select w.*,d.id,d.attempts,d.status,
  coalesce(r.id is not null and d.story_keys=s.story_keys,false) as notice_only, s.story_keys
from public.weekly_reel_weeks w
join public.weekly_reel_story_sets s using (week_start)
left join public.weekly_reel_drafts d on d.week_start=w.week_start
left join public.weekly_reel_reviews r on r.id=d.id
where w.week_start = date_trunc('week',(now() at time zone 'Europe/Paris') - interval '6 days 19 hours 10 minutes')::date
  and (d.id is null or (d.next_attempt_at<=now() and d.reviewed_at is null and
       (d.status='rendering' or (d.status='ready' and
        (r.id is null or d.story_keys is distinct from s.story_keys or d.notified_at is null)))))
  and not exists (
    select from public.strava_story_drafts p join public.workout_route_exports pe on pe.id=p.activity_id
    where pe.activity_date between w.week_start and w.week_end
      and p.status='rendering' and p.next_attempt_at>now());

revoke all on public.weekly_reel_stories, public.weekly_reel_story_sets from public, anon, authenticated;
grant select on public.weekly_reel_stories, public.weekly_reel_story_sets to service_role;
