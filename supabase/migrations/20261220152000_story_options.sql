alter table public.strava_story_drafts
  add column render_id uuid,
  add column clip_variant integer not null default 0,
  add column compare_until timestamptz;

-- Finished options use the same private bucket as the primary draft. A chosen
-- preview becomes the primary media by reference, without re-encoding.
create table public.strava_story_previews(
  draft_id uuid references public.strava_story_drafts(id) on delete cascade,
  asset_id uuid references public.content_assets(id) on delete cascade,
  source_key text not null,
  render_id uuid not null default gen_random_uuid(),
  ready boolean not null default false,
  attempts int not null default 0,
  retry_at timestamptz not null default now(),
  primary key(draft_id,asset_id)
);
alter table public.strava_story_previews enable row level security;
revoke all on public.strava_story_previews from public,anon,authenticated;
grant select,insert,update,delete on public.strava_story_previews to service_role;

-- Use the same activity-local clock, exclusions and ranking for automatic
-- matching and the Studio picker. An existing match always remains first.
create function public.story_media_for_workout(
  p_sport text, p_day date, p_local timestamp, p_start timestamptz, p_elapsed numeric, p_pinned uuid
) returns table(id uuid, media_type text, drive_file_id text, suggested_title text)
language sql stable security invoker set search_path = '' as $$
  select m.id, m.media_type, m.drive_file_id, m.suggested_title
  from public.content_assets m
  -- Ingest stores offset-free camera EXIF as wall time with a Z suffix.
  -- QuickTime timestamps are UTC instants. Use the actual workout offset for those.
  cross join lateral (select case
    when m.media_type='image' and m.metadata_raw #>> '{imageMediaMetadata,time}' ~ '^[0-9]{4}:[0-9]{2}:[0-9]{2} '
      then m.capture_time at time zone 'UTC'
    else p_local + (m.capture_time-p_start) end as local_capture) t
  where m.status='processed' and m.analysis_status='complete'
    and m.media_type in ('image','video') and m.activity=p_sport
    and m.capture_time is not null and t.local_capture::date=p_day
    and m.candidate_eligibility='eligible' and m.hard_locked is not true
    and m.manually_marked_stale_at is null and m.needs_full_video_review is not true
    and m.publish_recommendation is distinct from 'archive'
    and m.publish_recommendation is distinct from 'needs_human_review'
    and coalesce(m.usage_status,'unused') not in ('archived','hard_locked')
    and (p_pinned=m.id or (coalesce(m.usage_status,'unused') in ('unused','suggested','story_used_reusable_later')
      and (m.reuse_allowed_after is null or m.reuse_allowed_after<=now())
      and not exists (select from public.strava_story_drafts used where used.asset_id=m.id)))
  order by (m.id=p_pinned) desc nulls last,
    (t.local_capture between p_local-interval '15 minutes'
      and p_local + coalesce(p_elapsed,0)*interval '1 second'+interval '15 minutes') desc,
    coalesce(m.quality_score,0) desc,
    (m.publish_recommendation in ('story_only','publish_now')) desc nulls last,
    (m.video_height>m.video_width) desc nulls last,
    abs(extract(epoch from t.local_capture-p_local)), m.id
  limit 3
$$;
revoke all on function public.story_media_for_workout(text,date,timestamp,timestamptz,numeric,uuid) from public, anon, authenticated;
grant execute on function public.story_media_for_workout(text,date,timestamp,timestamptz,numeric,uuid) to service_role;

-- Explicit refreshes also work for older drafts. New drafts are still limited to 48 hours.
create or replace view public.strava_story_matches with (security_invoker = true) as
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
    from unnest(array['_recap_orange.png','_recap_white.png','_recap_black.png','_recap_red.png',
                      '_stats_orange.png','_stats_white.png','_stats_black.png','_stats_red.png'])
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
  ((w.start_date between now()-interval '48 hours' and now() or d.refresh_requested)
    and d.ig_publish_token is null and d.ig_published_at is null
    and (d.id is null or d.status='rendering' or
      (d.status='ready' and (d.refresh_requested or d.export_revision<>w.export_revision or
        (d.notified_at is null and d.reviewed_at is null))))
    and coalesce(d.next_attempt_at,now()) <= now()) as due,
  coalesce(d.refresh_requested,false) as refresh_requested,
  coalesce(d.render_id,d.id) as media_id,d.clip_variant
from workouts w
left join public.strava_story_drafts d on d.activity_id=w.activity_id
cross join lateral (
  select * from public.story_media_for_workout(
    w.sport, w.activity_date, w.start_date_local, w.start_date, w.elapsed_time_s, d.asset_id
  ) as media where d.asset_id is null or media.id=d.asset_id limit 1
) c
where (coalesce(d.status,'rendering') in ('rendering','ready') and w.start_date between now()-interval '48 hours' and now())
   or d.export_revision=w.export_revision;

create view public.strava_story_options with (security_invoker=true) as
select s.id,s.attempts,s.export_revision,c.id as asset_id,c.media_type,c.drive_file_id,
  c.suggested_title,c.id=s.asset_id as selected,c.ordinality as position,
  g.sport_type,s.discipline,s.root_id,s.folder_id,s.overlay_id,s.filename,m.duration_seconds,
  fingerprint.source_key,
  case when c.id=s.asset_id then s.media_id when p.ready then p.render_id end as preview_id,
  coalesce(p.attempts>=3 and not p.ready and p.retry_at<=now(),false) as failed,
  (a.start_date between now()-interval '48 hours' and now() or coalesce(d.compare_until>now(),false)) as preparing,
  (c.id<>s.asset_id and (a.start_date between now()-interval '48 hours' and now() or d.compare_until>now())
    and not coalesce(p.ready,false) and coalesce(p.attempts,0)<3 and coalesce(p.retry_at,now())<=now()) as due
from public.strava_story_matches s
join public.strava_story_drafts d on d.id=s.id
join public.workout_overlay_gallery g on g.id=s.activity_id and g.revision=s.export_revision
join public.strava_activities a on a.id=s.activity_id
cross join lateral public.story_media_for_workout(
  case s.discipline when 'Cycling' then 'bike' when 'Swimming' then 'swim'
    when 'Running' then 'run' when 'Strength' then 'strength' end,
  s.activity_date,g.start_date_local,a.start_date,a.elapsed_time_s,s.asset_id
) with ordinality c
join public.content_assets m on m.id=c.id
cross join lateral (select encode(sha256(convert_to(jsonb_build_array(
  s.export_revision,s.overlay_id,c.drive_file_id,m.checksum,c.media_type,g.sport_type)::text,'UTF8')),'hex') as source_key) fingerprint
left join public.strava_story_previews p on p.draft_id=s.id and p.asset_id=c.id and p.source_key=fingerprint.source_key
where s.status='ready' and not s.refresh_requested and d.ig_publish_token is null and d.ig_published_at is null;
revoke all on public.strava_story_options from public,anon,authenticated;
grant select on public.strava_story_options to service_role;

create function public.claim_story_preview(p_id uuid,p_asset uuid,p_key text)
returns uuid language plpgsql security invoker set search_path='' as $$
declare token uuid;
begin
  insert into public.strava_story_previews as old(draft_id,asset_id,source_key,attempts,retry_at)
    select id,asset_id,source_key,1,now()+interval '15 minutes' from public.strava_story_options
    where id=p_id and asset_id=p_asset and source_key=p_key and due
  on conflict(draft_id,asset_id) do update set
    render_id=gen_random_uuid(),
    attempts=case when old.source_key=p_key then old.attempts+1 else 1 end,
    source_key=p_key,ready=false,retry_at=now()+interval '15 minutes'
    where old.source_key<>p_key or (not old.ready and old.retry_at<=now() and old.attempts<3)
  returning render_id into token;
  return token;
end $$;

-- Selection, refresh and composition all check the same live workout and source.
create function public.request_story_render(p_id uuid,p_attempts int,p_revision uuid,p_asset uuid,
  p_action text default 'regenerate', p_preview uuid default null)
returns boolean language plpgsql security invoker set search_path='' as $$
declare draft public.strava_story_drafts; chosen public.strava_story_options;
begin
  select * into draft from public.strava_story_drafts d
  where d.id=p_id and d.status='ready' and d.attempts=p_attempts and not d.refresh_requested
    and d.export_revision=p_revision and d.ig_publish_token is null and d.ig_published_at is null for update;
  if not found then return false; end if;
  select * into chosen from public.strava_story_options where id=p_id and asset_id=p_asset;
  if not found then return false; end if;
  if p_action='prepare' and chosen.selected then
    update public.strava_story_drafts set compare_until=now()+interval '1 hour' where id=p_id;
    update public.strava_story_previews set attempts=0,retry_at=now()
      where draft_id=p_id and not ready and attempts>=3 and retry_at<=now();
  elsif p_action='select' and not chosen.selected and chosen.preview_id=p_preview then
    -- Preserve the old pick for an immediate switch back.
    insert into public.strava_story_previews(draft_id,asset_id,source_key,render_id,ready)
      select id,asset_id,source_key,preview_id,true from public.strava_story_options where id=p_id and selected
      on conflict(draft_id,asset_id) do update set source_key=excluded.source_key,
        render_id=excluded.render_id,ready=true;
    update public.strava_story_drafts set asset_id=p_asset,render_id=chosen.preview_id,
      attempts=attempts+1,clip_variant=0 where id=p_id;
  elsif p_action='regenerate' and chosen.selected then
    update public.strava_story_drafts set refresh_requested=true,clip_variant=clip_variant+1,
      reviewed_at=null,next_attempt_at=now() where id=p_id;
  else return false;
  end if;
  return true;
exception when unique_violation then return false;
end $$;
revoke all on function public.request_story_render(uuid,int,uuid,uuid,text,uuid),public.claim_story_preview(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.request_story_render(uuid,int,uuid,uuid,text,uuid),public.claim_story_preview(uuid,uuid,text) to service_role;
