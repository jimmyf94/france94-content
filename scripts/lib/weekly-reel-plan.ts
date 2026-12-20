export type WeeklyVideo = {
  id: string; video_key: string; drive_file_id: string; checksum: string | null;
  media_type: 'video'; activity: string; shot_day: string; duration_seconds: number;
  video_width: number | null; video_height: number | null; quality_score: number | null;
  visual_summary: string | null;
};
export type WeeklyClip = {
  content_asset_id: string; start_sec: number; end_sec: number; visual_summary: string | null;
};
type Passage = { video: WeeklyVideo; start: number; end: number; summary: string; uses: number };
export type Shot = { video: WeeklyVideo; frames: number; speed: number; offset: number };

// Measured from the Mixkit 126 master. The bass comes in at 55.30s.
// Round the absolute beat positions only once to avoid drift across the edit.
const beat = 60 / 139;
const frame = (beats: number) => Math.round(beats * beat * 30);
const drop = 55.30;
const overlay = /strava|incrustation|stats overlay|GPS overlay|bilan hebdo/i;

function passages(videos: WeeklyVideo[], clips: WeeklyClip[]) {
  const available: Passage[] = [];
  const files = new Set<string>();
  for (const video of videos) {
    if (video.media_type !== 'video' || files.has(video.drive_file_id) ||
        (video.checksum && files.has(video.checksum)) || overlay.test(video.visual_summary ?? '')) continue;
    const length = Number(video.duration_seconds);
    const parts = clips.filter(c => c.content_asset_id === video.id);
    for (const c of parts.length ? parts : [{ start_sec: 0, end_sec: length, visual_summary: video.visual_summary }]) {
      const start = Math.max(0, Number(c.start_sec)) + .08;
      const end = Math.min(Number(c.end_sec), length) - .12;
      const summary = c.visual_summary ?? '';
      if (!Number.isFinite(end) || !(end - start >= .6) || overlay.test(summary)) continue;
      available.push({ video, start, end, summary, uses: 0 });
      files.add(video.drive_file_id);
      if (video.checksum) files.add(video.checksum);
    }
  }
  return available;
}

function sections(duration: number) {
  // A short cold open leads to the first card. Keep all of the original
  // animation and give the final tally at least six beats of continuous motion.
  const body = Math.max(32, Math.ceil(duration / (4 * beat)) * 4);
  const intro = Math.max(4, body - Math.ceil(duration / beat / 4) * 4 + 4);
  return { beats: sectionBeats(body), total: body + 4, intro };
}

function sectionBeats(body: number) {
  const beats = [1, 1, 2];
  const pattern = [4, 2, 2, 3, 1, 4, 2, 2, 4, 2];
  let remaining = body - 6;
  for (let i = 0; remaining; i++) {
    const n = Math.min(remaining, pattern[i % pattern.length], 4 - ((beats.reduce((a,b) => a+b,0)) % 4));
    beats.push(n);
    remaining -= n;
  }
  beats.push(6);
  return beats;
}

// A finished Classic render stores its exact frame count (via its duration).
// Recover the section boundaries, including for a short week where the worker
// may have split individual sections across several short pieces of footage.
export function weeklyCuts(totalFrames: number): number[] {
  const total = Math.round(totalFrames / (beat * 30));
  if (!Number.isInteger(totalFrames) || total % 4 !== 0 || frame(total) !== totalFrames ||
      total < sections(1).total || total > sections(45).total) throw new Error('Invalid Classic frame count');
  let cursor = 0;
  return sectionBeats(total - 4).slice(0, -1).map(count => frame(cursor += count));
}

export function videoPlan(videos: WeeklyVideo[], clips: WeeklyClip[], duration: number, remix = 0) {
  if (!Number.isFinite(duration) || duration < 1 || duration > 45) throw new Error('Invalid Classic animation');
  const options = passages(videos, clips);
  if (!options.length) throw new Error('No usable video passages');
  // A requested recut changes the opening angle and in-points. Retries of
  // the same request reproduce the same sequence and music timing.
  const shift = remix % options.length;
  if (shift) options.push(...options.splice(0, shift));
  const { beats, total, intro } = sections(duration);
  const shots: Shot[] = [];
  const seen = new Map<string, number>();
  const days = new Set<string>();
  const landscape = (p: Passage) => /forward|path|road|POV|landscape|wide shot|paysage|route|chemin/i.test(p.summary)
    && !/selfie|autoportrait/i.test(p.summary);
  const hero = (p: Passage) => /cheer|sprint|splash|encourage|sourire|smil|laugh/i.test(p.summary);
  const vertical = (p: Passage) => Number(p.video.video_height) > Number(p.video.video_width);
  const spans = new Map<string, [number, number][]>();
  let cursor = 0;
  // Reserve a steady, face-free closing passage under the totals if one exists.
  const close = options.filter(p => p.end - p.start >= 2.65).sort((a,b) =>
    Number(landscape(b)) * 3 + Number(vertical(b)) - Number(landscape(a)) * 3 - Number(vertical(a)))[0];
  const closingStart = close ? close.end - 2.64 : 0;
  for (const [i, count] of beats.entries()) {
    const closing = i === beats.length - 1;
    let left = count;
    while (left) {
      let size = left;
      while (size > 1 && !options.some(p => p.end - p.start >= (frame(cursor + size) - frame(cursor)) / 30)) size--;
      const frames = frame(cursor + size) - frame(cursor);
      const seconds = frames / 30;
      const prev = shots.at(-1)?.video;
      const choices = options.filter(p => p.end - p.start >= seconds).map(p => {
        const a = p.video;
        const final = closing && p === close;
        const end = !closing && p === close && closingStart > p.start + seconds ? closingStart : p.end;
        const speed = Math.min((end - p.start) / seconds, closing ? 1 :
          size === 1 ? 1.53 : landscape(p) ? 1.34 : i % 2 ? 1.12 : 1);
        const length = seconds * speed;
        const span = end - p.start - length;
        const taken = spans.get(a.id) ?? [];
        // Spread returns to the same camera angle across distinct source moments.
        const cue = remix ? (remix * .381966 + i * .17) % 1 : (hero(p) ? .52 : .22);
        const offsets = [final ? end - length : p.start + span * cue,
          p.start + span * .78, p.start, end - length, ...taken.map(t => t[1] + .04)];
        const fresh = offsets.find(o => o >= p.start && o + length <= end + .00001 &&
          taken.every(([from,to]) => o >= to || o + length <= from));
        const score = (remix && i === 0 && p === options[0] ? 35 : 0) + (final ? 200 : 0) + (fresh != null ? 40 : 0)
          + (a.id !== prev?.id ? 24 : 0) + (!seen.has(a.id) ? 15 : 0) + (!days.has(a.shot_day) ? 4 : 0)
          + (prev?.activity !== a.activity ? 3 : 0) + (vertical(p) ? 2 : 0)
          + (i === 0 && hero(p) ? 12 : 0) + Number(a.quality_score) - p.uses * 5 - (seen.get(a.id) ?? 0);
        return { p, score, offset: fresh ?? p.start + span * ((.63 * (1+p.uses)) % 1), speed, length };
      }).sort((a,b) => b.score - a.score);
      const { p, offset, speed, length } = choices[0];
      p.uses++;
      seen.set(p.video.id, (seen.get(p.video.id) ?? 0) + 1);
      days.add(p.video.shot_day);
      spans.set(p.video.id, [...(spans.get(p.video.id) ?? []), [offset, offset + length]]);
      shots.push({ video: p.video, offset, speed, frames });
      cursor += size;
      left -= size;
    }
  }
  return { shots, frames: frame(total), introFrames: frame(intro), musicStart: drop - intro * beat };
}
