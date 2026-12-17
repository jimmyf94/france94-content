-- A single private master for video sync. The editor provisions the licensed
-- recording outside source control. The worker only needs read access.
create table public.weekly_reel_music (
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  part integer not null check (part between 0 and 63),
  audio_base64 text not null check (length(audio_base64) between 4 and 262144),
  primary key (sha256,part)
);
alter table public.weekly_reel_music enable row level security;
revoke all on public.weekly_reel_music from public, anon, authenticated;
grant select on public.weekly_reel_music to service_role;
