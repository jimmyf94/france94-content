type Source = { activity: string | null; visual_summary: string | null };
type Brief = { query: string; label: string; genre: string };

const sports = {
  bike: 'Cycling',
  run: 'Running',
  swim: 'Swimming',
  strength: 'Strength training',
  mobility: 'Mobility',
} as const;

// Keep private descriptions local. Only these editorial choices and the
// controlled sport names below can become part of a provider search.
const cues = {
  sprint: /\b(sprints?|sprinting|intervals?|fractionne|acceleration|finish line|ligne d arrivee)\b/,
  trainer: /\b(zwift|indoor|home ?trainer|turbo trainer|stationary bike|treadmill|tapis de course|velo d interieur)\b/,
  night: /\b(night|nighttime|headlamp|after dark|nuit|nocturne|frontale)\b/,
  landscape: /\b(landscapes?|scenic|mountains?|sunrise|sunset|coast\w*|open water|paysages?|montagnes?|soleil|littoral|eau libre)\b/,
};

export function musicBrief(videos: readonly Source[] = []): Brief {
  const disciplines = new Set<string>();
  const scenes = videos.map(({ activity, visual_summary }) => {
    if (activity && Object.hasOwn(sports, activity)) disciplines.add(sports[activity as keyof typeof sports]);
    return (visual_summary ?? '').toLowerCase().normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]+/g, ' ');
  });
  const sport = disciplines.size > 0 && disciplines.size <= 2 ? [...disciplines].sort().join(' & ') : 'Triathlon';
  const brief = (style: string, genre: string, sound: string): Brief => ({
    genre,
    label: `${sport} · ${style}`,
    query: `${sound} for a fast-cut ${sport.toLowerCase()} montage, instrumental with a strong beat`,
  });
  // Count each source once per cue so verbose descriptions don't dominate.
  const prevalent = (cue: RegExp) => scenes.length > 0 && scenes.filter(s => cue.test(s)).length >= scenes.length / 2;
  if (prevalent(cues.sprint)) return brief('Sprint', 'drum and bass', 'Explosive drum and bass with an immediate drop');
  if (sport !== sports.swim && prevalent(cues.trainer)) return brief('Indoor', 'techno', 'Driving techno with a tight, relentless kick');
  if (prevalent(cues.night)) return brief('Night', 'dark electronic', 'Dark electronic music with gritty pulsing bass');
  if (prevalent(cues.landscape)) return brief('Scenic', 'cinematic', 'Uplifting cinematic electronica with a quick build');

  switch (sport) {
    case sports.bike: return brief('Momentum', 'techno', 'Driving melodic techno with a rolling bassline');
    case sports.run: return brief('Stride', 'breakbeat', 'Energetic breakbeat with crisp syncopated drums');
    case sports.swim: return brief('Flow', 'liquid drum and bass', 'Liquid drum and bass with spacious synths');
    case sports.strength: return brief('Power', 'trap', 'Heavy trap with punchy bass and sharp percussion');
    case sports.mobility: return brief('Rhythm', 'house', 'Warm organic house with a steady pulse');
    default: return brief('Highlights', 'electronic', 'High-energy electronic music with a short build and a bold drop');
  }
}
