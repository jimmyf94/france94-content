-- Keep historical cuts reviewable against their original overlay, even if a
-- new grid arrives later. Prefer the grid only for complete pre-challenge weeks.
alter table public.weekly_reel_drafts add column remix integer not null default 0 check (remix>=0);
create view public.weekly_reel_available_animations with (security_invoker=true) as
select w.week_start, w.week_start+6 as week_end, extract(week from w.week_start)::int as week_number,
  w.source_hash, w.drive->>'weeklyParent' as parent_id, w.drive->>'folder' as folder_id,
  file.name as filename, w.drive->'files'->>file.name as recap_id
from public.workout_week_exports w
cross join lateral (select 'S'||extract(week from w.week_start)::int||'_'||
  to_char(w.week_start,'YYYY-MM-DD')||'_'||to_char(w.week_start+6,'YYYY-MM-DD')||
  '_bilan_'||kind||'_white.webm' as name from unnest(case when w.week_start < date '2027-04-05'
    then array['grid_motion','animation'] else array['animation'] end) kind) file
where w.status='exported' and not w.dirty and not w.privacy_change and w.source_hash is not null
  and w.drive->>'folder' ~ '^[A-Za-z0-9_-]+$'
  and w.drive->'files'->>file.name ~ '^[A-Za-z0-9_-]+$'
  and sha256(convert_to(w.drive->>'weeklyParent','UTF8')) =
      decode('dc959a3fbed27dbca9e7eb168bb292a64fee4a44ea8cab45574b65b4d10afee4','hex');

revoke all on public.weekly_reel_available_animations from public,anon,authenticated;
grant select on public.weekly_reel_available_animations to service_role;
create or replace view public.weekly_reel_animations with (security_invoker=true) as
select distinct on (week_start) *
from public.weekly_reel_available_animations
order by week_start, (right(filename,length('_bilan_grid_motion_white.webm'))='_bilan_grid_motion_white.webm') desc;

create or replace view public.weekly_reel_video_reviews with (security_invoker=true) as
select d.id,w.week_start,w.week_end,w.week_number,d.video_count,d.photo_count,
  d.duration_seconds,d.status,d.rendered_at,d.attempts
from public.weekly_reel_drafts d
join public.weekly_reel_available_animations w using (week_start,source_hash,recap_id)
where d.status in ('ready','dismissed','shared') and d.video_keys is not null
  and (select count(*) from public.weekly_reel_videos v
       where v.week_start=d.week_start and v.id=any(d.asset_ids)
         and v.video_key=any(d.video_keys))=cardinality(d.asset_ids);

create or replace view public.weekly_reel_queue with (security_invoker=true) as
select w.*,d.id,d.attempts,d.status,
  (r.id is not null and d.video_keys=s.video_keys) as notice_only,s.video_keys,coalesce(d.remix,0) as remix
from public.weekly_reel_animations w
join lateral (
  select array_agg(v.video_key order by v.id) as video_keys
  from public.weekly_reel_videos v where v.week_start=w.week_start
) s on s.video_keys is not null
left join public.weekly_reel_drafts d on d.week_start=w.week_start
left join public.weekly_reel_video_reviews r on r.id=d.id and w.recap_id=d.recap_id
where (w.week_start = date_trunc('week',(now() at time zone 'Europe/Paris') - interval '6 days 19 hours 10 minutes')::date
       or (d.remix>0 and (d.status='rendering' or d.notified_at is null)))
  and d.music_claim is null and d.music_media_id is null
  and (d.id is null or (d.next_attempt_at<=now() and d.reviewed_at is null and
       (d.status='rendering' or (d.status='ready' and
        (r.id is null or d.video_keys is distinct from s.video_keys or d.notified_at is null)))));

-- A manual recut is one queue request per current review. Do not reopen
-- a posted Reel or interrupt a music submission in another tab.
create function public.request_weekly_remix(p_id uuid,p_attempts int) returns boolean
language plpgsql security invoker set search_path='' as $$
begin
  update public.weekly_reel_drafts d set remix=remix+1,status='rendering',
    next_attempt_at=now(),notified_at=null,reviewed_at=null
  where d.id=p_id and d.status='ready' and d.attempts=p_attempts
    and d.music_claim is null and d.music_media_id is null
    and exists(select from public.weekly_reel_reviews r where r.id=d.id and r.attempts=d.attempts)
    and exists(select from public.weekly_reel_animations a where a.week_start=d.week_start)
    and exists(select from public.weekly_reel_videos v where v.week_start=d.week_start);
  return found;
end $$;
revoke all on function public.request_weekly_remix(uuid,int) from public,anon,authenticated;
grant execute on function public.request_weekly_remix(uuid,int) to service_role;
