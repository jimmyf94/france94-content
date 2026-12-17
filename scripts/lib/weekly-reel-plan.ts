export type WeeklyMedia = {
  id: string;
  drive_file_id: string;
  checksum: string | null;
  shot_day: string;
  media_type: 'video' | 'image';
  activity: string;
  duration_seconds: number | null;
  video_width: number | null;
  video_height: number | null;
  quality_score: number | null;
  human_score: number | null;
  publish_recommendation: string | null;
  suggested_title: string | null;
  visual_summary: string | null;
};

export type WeeklyExcerpt = {
  content_asset_id: string; start_sec: number; end_sec: number; visual_summary: string;
};

type Take = { asset: WeeklyMedia; from: number; length: number; text: string };
export type ReelShot = { asset: WeeklyMedia; offset: number; frames: number };

function takes(assets: WeeklyMedia[], excerpts: WeeklyExcerpt[]): Take[] {
  const available: Take[] = [];
  const files = new Set<string>();
  const checksums = new Set<string>();
  for (const asset of assets) {
    if (files.has(asset.drive_file_id) || (asset.checksum && checksums.has(asset.checksum))) continue;
    const remember = () => {
      files.add(asset.drive_file_id);
      if (asset.checksum) checksums.add(asset.checksum);
    };
    const before = available.length;
    const text = [asset.suggested_title, asset.visual_summary].join(' ');
    if (asset.media_type === 'image') {
      remember();
      available.push({ asset, from: 0, length: Infinity, text });
      continue;
    }
    const seconds = Number(asset.duration_seconds);
    const parts = excerpts.filter(c => c.content_asset_id === asset.id);
    // When analysis split a video, never cut across a camera turn or scene change.
    for (const c of parts.length ? parts : [{ start_sec: 0, end_sec: seconds, visual_summary: text }]) {
      const from = Math.max(0, Number(c.start_sec));
      const length = Math.min(Number(c.end_sec), seconds || Infinity) - from;
      if (length >= 1 && !/strava|incrustation|stats overlay|GPS overlay|bilan hebdo/i.test(c.visual_summary)) {
        available.push({ asset, from, length, text: c.visual_summary });
      }
    }
    if (available.length > before) remember();
  }
  return available;
}

function portrait(a: WeeklyMedia) {
  return Number(a.video_height) > Number(a.video_width);
}
const isVideo = (t: Take) => t.asset.media_type === 'video';
const selfie = (t: Take) => /selfie|autoportrait|mirror shot/i.test(t.text);
function similarPhotos(a: Take, b: Take) {
  if (isVideo(a) || isVideo(b) || a.asset.activity !== b.asset.activity) return false;
  if (selfie(a) && selfie(b)) return true;
  const title = a.asset.suggested_title?.trim().toLowerCase();
  return !!title && a.asset.shot_day === b.asset.shot_day && title === b.asset.suggested_title?.trim().toLowerCase();
}
const quality = (t: Take) => Number(t.asset.quality_score) + (t.asset.publish_recommendation === 'publish_now' ? 1 : 0);

function shot(take: Take, frames: number): ReelShot {
  // Avoid both edges of an analysed passage. Keep the centre of the action.
  const offset = isVideo(take) ? take.from + Math.max(0, take.length - frames / 30) * .45 : 0;
  return { asset: take.asset, offset, frames };
}

/** Cuts land on half-second beats. The last shot runs continuously under the full Stack. */
export function weeklyReelPlan(assets: WeeklyMedia[], excerpts: WeeklyExcerpt[], stackFrames: number): ReelShot[] {
  const options = takes(assets, excerpts);
  const backdrop = (t: Take) => quality(t) + (isVideo(t) ? 5 : 0) + (portrait(t.asset) ? 3 : 0)
    + (/POV|forward|scenery|landscape|wide shot|paysage|vue de la route|lane markers/i.test(t.text) ? 6 : 0)
    - (selfie(t) ? 10 : 0);
  const end = options.filter(t => t.length >= stackFrames / 30)
    .sort((a, b) => backdrop(b) - backdrop(a))[0];
  if (!end) throw new Error('Need a continuous shot or a still for the recap');

  const sequence: Take[] = [];
  const scores = (t: Take) => {
    const prev = sequence.at(-1);
    const a = t.asset;
    const sameSport = sequence.filter(p => p.asset.activity === a.activity).length;
    return quality(t) + Number(a.human_score) * .3 + (isVideo(t) ? 3 : 0) + (portrait(a) ? 1 : 0)
      + (!prev && isVideo(t) ? 5 : 0) + (!prev && /cheer|laugh|sprint|splash|encourage/i.test(t.text) ? 3 : 0)
      + (prev && isVideo(prev) !== isVideo(t) ? 2 : 0)
      + (sameSport === 0 ? 4 : -sameSport)
      - (prev?.asset.activity === a.activity ? 4 : 0)
      - (sequence.some(p => p.asset.shot_day === a.shot_day) ? 2 : 0)
      - (a.id === end.asset.id ? 2 : 0);
  };
  while (sequence.length < 7) {
    const next = options.filter(t => (t.asset.id !== end.asset.id || t.from >= end.from + end.length || t.from + t.length <= end.from)
      && !sequence.some(s => s.asset.id === t.asset.id)
      && !similarPhotos(t, end) && !sequence.some(s => similarPhotos(s, t)))
      .sort((a,b) => scores(b) - scores(a))[0];
    if (!next) break;
    sequence.push(next);
  }
  // With a sparse week, allow a second portrait instead of borrowing another week's images.
  const ids = new Set([end, ...sequence].map(t => t.asset.id));
  for (const t of options) {
    if (ids.size >= 3) break;
    if (!ids.has(t.asset.id)) { sequence.push(t); ids.add(t.asset.id); }
  }
  if (ids.size < 3) throw new Error('Not enough distinct shots');
  const shots = sequence.map((take, i) => {
    const beats = isVideo(take) ? (i === 0 ? 5 : 4) : (sequence.length < 5 ? 3 : 2);
    return shot(take, Math.min(Math.floor(take.length * 2), beats) * 15);
  });
  return [...shots, shot(end, stackFrames)];
}
