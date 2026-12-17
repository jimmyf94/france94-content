-- NULL keeps the standard Instagram-managed placement. Zero is an explicit cue.
alter table public.studio_music_picks
  add column cue_ms integer,
  add constraint studio_music_picks_instagram_cue check (
    cue_ms is null or (provider = 'instagram' and cue_ms between 0 and 600000)
  );
