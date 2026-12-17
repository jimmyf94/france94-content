-- Historical drafts retain their Stack ID and their original review checks.
-- New cuts use the classic animation and a snapshot of every eligible video.
drop view public.weekly_reel_queue;
alter view public.weekly_reel_reviews rename to weekly_reel_legacy_reviews;
alter table public.weekly_reel_drafts rename column stack_id to recap_id;
alter table public.weekly_reel_drafts
  add column video_keys text[],
  add constraint weekly_reel_video_only check (video_keys is null or status='rendering' or
    (photo_count=0 and story_keys is null and not reconstruct_stories
     and cardinality(video_keys)>=cardinality(asset_ids) and array_position(video_keys,null) is null));

-- Resolve the exact white animation independently of the older Stack export.
create view public.weekly_reel_animations with (security_invoker=true) as
select w.week_start, w.week_start+6 as week_end, extract(week from w.week_start)::int as week_number,
  w.source_hash, w.drive->>'weeklyParent' as parent_id, w.drive->>'folder' as folder_id,
  file.name as filename, w.drive->'files'->>file.name as recap_id
from public.workout_week_exports w
cross join lateral (select 'S'||extract(week from w.week_start)::int||'_'||
  to_char(w.week_start,'YYYY-MM-DD')||'_'||to_char(w.week_start+6,'YYYY-MM-DD')||
  '_bilan_animation_white.webm' as name) file
where w.status='exported' and not w.dirty and not w.privacy_change and w.source_hash is not null
  and w.drive->>'folder' ~ '^[A-Za-z0-9_-]+$'
  and w.drive->'files'->>file.name ~ '^[A-Za-z0-9_-]+$'
  and sha256(convert_to(w.drive->>'weeklyParent','UTF8')) =
      decode('dc959a3fbed27dbca9e7eb168bb292a64fee4a44ea8cab45574b65b4d10afee4','hex');

-- Hash the complete planner input, including asset ID, Drive ID and checksum.
create view public.weekly_reel_videos with (security_invoker=true) as
select m.*, encode(sha256(convert_to(to_jsonb(m)::text,'UTF8')),'hex') as video_key
from public.weekly_reel_sources m
where m.selectable and m.media_type='video' and m.duration_seconds>=1
  and m.duration_seconds<'Infinity'::float8;

-- Validate the actual selection on every read. Additional eligible footage can
-- refresh an open draft without withdrawing a previously reviewed cut.
create view public.weekly_reel_video_reviews with (security_invoker=true) as
select d.id,w.week_start,w.week_end,w.week_number,d.video_count,d.photo_count,
  d.duration_seconds,d.status,d.rendered_at,d.attempts
from public.weekly_reel_drafts d
join public.weekly_reel_animations w using (week_start,source_hash,recap_id)
where d.status in ('ready','dismissed','shared') and d.video_keys is not null
  and (select count(*) from public.weekly_reel_videos v
       where v.week_start=d.week_start and v.id=any(d.asset_ids)
         and v.video_key=any(d.video_keys))=cardinality(d.asset_ids);

create view public.weekly_reel_reviews with (security_invoker=true) as
select * from public.weekly_reel_video_reviews
union all
select r.* from public.weekly_reel_legacy_reviews r
join public.weekly_reel_drafts d on d.id=r.id and d.video_keys is null;

-- Only the most recent Sunday at 19:10 Paris time is eligible. A null snapshot
-- upgrades a legacy open draft even when its original alert was delivered.
create view public.weekly_reel_queue with (security_invoker=true) as
select w.*,d.id,d.attempts,d.status,
  (r.id is not null and d.video_keys=s.video_keys) as notice_only,s.video_keys
from public.weekly_reel_animations w
join lateral (
  select array_agg(v.video_key order by v.id) as video_keys
  from public.weekly_reel_videos v where v.week_start=w.week_start
) s on s.video_keys is not null
left join public.weekly_reel_drafts d on d.week_start=w.week_start
left join public.weekly_reel_video_reviews r on r.id=d.id
where w.week_start = date_trunc('week',(now() at time zone 'Europe/Paris') - interval '6 days 19 hours 10 minutes')::date
  and (d.id is null or (d.next_attempt_at<=now() and d.reviewed_at is null and
       (d.status='rendering' or (d.status='ready' and
        (r.id is null or d.video_keys is distinct from s.video_keys or d.notified_at is null)))));

revoke all on public.weekly_reel_animations, public.weekly_reel_videos, public.weekly_reel_video_reviews,
  public.weekly_reel_reviews, public.weekly_reel_queue from public, anon, authenticated;
grant select on public.weekly_reel_animations, public.weekly_reel_videos, public.weekly_reel_video_reviews,
  public.weekly_reel_reviews, public.weekly_reel_queue to service_role;
