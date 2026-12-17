-- Store references only. Temporary streams, music files and user searches stay out of Postgres.
create table public.studio_music_favorites (
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null,
  track_id text not null,
  created_at timestamptz not null default now(),
  primary key(user_id, provider, track_id),
  check ((provider = 'instagram' and track_id ~ '^[1-9][0-9]{0,19}$')
      or (provider = 'epidemic' and track_id ~ '^[a-zA-Z0-9_-]{1,64}$'))
);
create table public.studio_music_picks (
  user_id uuid not null references auth.users(id) on delete cascade,
  reel_id uuid not null references public.weekly_reel_drafts(id) on delete cascade,
  attempts integer not null check (attempts > 0),
  provider text not null,
  track_id text not null,
  primary key(user_id, reel_id, attempts),
  check ((provider = 'instagram' and track_id ~ '^[1-9][0-9]{0,19}$')
      or (provider = 'epidemic' and track_id ~ '^[a-zA-Z0-9_-]{1,64}$'))
);
alter table public.studio_music_favorites enable row level security;
alter table public.studio_music_picks enable row level security;
revoke all on public.studio_music_favorites, public.studio_music_picks from public, anon, authenticated;
grant select,insert,update,delete on public.studio_music_favorites, public.studio_music_picks to service_role;

alter table public.weekly_reel_drafts
  add column music_claim uuid,
  add column music_started_at timestamptz,
  add column music_submit_at timestamptz,
  add column music_media_id text,
  add constraint music_claim_state check (
    (music_started_at is null) = (music_claim is null) and
    (music_submit_at is null or music_claim is not null) and
    (music_media_id is null or (music_media_id ~ '^[1-9][0-9]*$' and music_submit_at is not null and status = 'shared'))
  );

-- Serialize a new selection with the publisher's compare-and-set claim.
create function public.studio_guard_music_pick() returns trigger
language plpgsql set search_path = '' as $$
declare
  target public.studio_music_picks;
begin
  target := case when tg_op = 'DELETE' then old else new end;
  perform 1 from public.weekly_reel_drafts
    where id=target.reel_id and attempts=target.attempts and status='ready'
      and music_submit_at is null
      and (music_claim is null or music_started_at < now() - interval '3 minutes')
    for update;
  if not found and (tg_op <> 'DELETE' or pg_trigger_depth() = 1) then
    raise exception 'Reel changed or publishing in progress';
  end if;
  return target;
end;
$$;
create trigger studio_guard_music_pick before insert or update or delete on public.studio_music_picks
  for each row execute function public.studio_guard_music_pick();

-- Once submission begins, a network timeout must never make this Reel eligible again.
create function public.studio_guard_music_post() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.music_submit_at is not null then
    if old.music_media_id is not null or new.music_claim is distinct from old.music_claim
        or new.music_submit_at is distinct from old.music_submit_at
        or new.attempts <> old.attempts or new.music_media_id is null then
      raise exception 'Instagram submission already recorded';
    end if;
  elsif old.music_claim is not null and old.music_started_at >= now() - interval '3 minutes' then
    if new.attempts <> old.attempts or new.status <> old.status
        or (new.music_claim is not null and new.music_claim <> old.music_claim) then
      raise exception 'Instagram approval in progress';
    end if;
  elsif old.music_claim is not null and new.music_submit_at is not null then
    raise exception 'Instagram approval expired';
  end if;
  return new;
end;
$$;
create trigger studio_guard_music_post before update on public.weekly_reel_drafts
  for each row execute function public.studio_guard_music_post();
revoke all on function public.studio_guard_music_pick(), public.studio_guard_music_post() from public, anon, authenticated;
