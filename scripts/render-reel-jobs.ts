/**
 * Process queued reel `production_jobs` with FFmpeg; upload MP4 to public Supabase bucket.
 * Run: npm run render:reels
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { getDriveClient } from './ingest-drive-content.js';
import { fetchDriveFileMedia, maxPublishingFileBytes } from './lib/drive-media-download.js';
import { formatGoogleDriveApiError } from './lib/google-drive-auth.js';
import { renderReel, resolveFfmpegBin } from './lib/production/render-reel.js';
import { renderTimeline } from './lib/production/render-timeline.js';
import { loadCustomFont } from './lib/reel-font-storage.js';
import { parseTimeline, timelineAssetIds } from './lib/reel-timeline.js';
import { matchesTimelineRevision, TIMELINE_RENDER_STRATEGY } from './lib/publishing/reel-publish.js';
import { heicBufferToJpeg, inferHeicFormat } from './lib/heic-normalize.js';
import { loadReelRenderDefaults } from './lib/reel-render-defaults.js';
import {
  normalizeReelSpecOverlay,
  resolveClipsV1ProductionSpec,
} from './lib/reel-text-style.js';
import {
  createRenderProgressPatch,
  mergeRenderLogWithProgress,
  progressForDownload,
  progressForStage,
  type ReelRenderProgress,
  type ReelRenderProgressPatch,
} from './lib/reel-render-progress.js';
import type { ReelRenderTextStyle } from './lib/reel-text-style.js';
import { uploadPublicMedia } from './lib/publishing/public-upload.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

for (const envPath of [path.join(repoRoot, '.env'), path.join(repoRoot, '.env.local')]) {
  dotenv.config({ path: envPath });
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v?.trim()) throw new Error(`Missing required environment variable: ${name}`);
  return v.trim();
}

type ProductionJobRow = {
  id: string;
  post_candidate_id: string;
  production_type: string;
  status: string;
  source_asset_ids: string[] | null;
  instructions: unknown;
  reel_specification: unknown;
};

const jobColumns = 'id,post_candidate_id,production_type,status,source_asset_ids,instructions,reel_specification';
type Claim = { id: string; token: string };
class SupersededRender extends Error {}

/** clips-v1 specs carry their own asset ordering (unique asset ids by first appearance). */
function assetIdsFromSpec(spec: unknown): string[] | null {
  if (spec == null || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const o = spec as Record<string, unknown>;
  if (o.version !== 'clips-v1' || !Array.isArray(o.clips)) return null;
  const ids: string[] = [];
  for (const c of o.clips) {
    if (c == null || typeof c !== 'object') continue;
    const id = (c as Record<string, unknown>).asset_id;
    if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id);
  }
  return ids.length > 0 ? ids : null;
}

type AssetRow = {
  id: string;
  drive_file_id: string | null;
  media_type: string | null;
  mime_type: string | null;
};

async function setJob(
  supabase: SupabaseClient,
  claim: Claim,
  patch: Record<string, unknown>,
): Promise<void> {
  const payload = {
    ...patch, updated_at: new Date().toISOString(),
    ...(patch.render_log ? { render_log: { ...patch.render_log, claim: claim.token } } : {}),
  };
  // Enqueuing another edit reuses the same row. Only the worker that claimed
  // this particular render may attach results, progress or error messages.
  const { data, error } = await supabase.from('production_jobs').update(payload)
    .eq('id', claim.id).eq('status', 'rendering').eq('render_log->>claim', claim.token)
    .select('id').maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new SupersededRender('Render replaced by another edit.');
}

function parseCandidateIdArg(): string | undefined {
  const fromEquals = process.argv.find((a) => a.startsWith('--candidate-id='));
  if (fromEquals) {
    const v = fromEquals.slice('--candidate-id='.length).trim();
    if (v) return v;
  }
  const idx = process.argv.indexOf('--candidate-id');
  if (idx >= 0) {
    const v = process.argv[idx + 1]?.trim();
    if (v && !v.startsWith('-')) return v;
  }
  return undefined;
}

/** Atomically claim a queued job so parallel workers do not double-render. */
async function tryClaimJob(supabase: SupabaseClient, claim: Claim): Promise<ProductionJobRow | null> {
  const { data, error } = await supabase
    .from('production_jobs')
    .update({ status: 'rendering', error_message: null, updated_at: new Date().toISOString(),
      render_log: { claim: claim.token } })
    .eq('id', claim.id)
    .eq('status', 'queued')
    .select(jobColumns)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as ProductionJobRow | null;
}

const PROGRESS_WRITE_MIN_MS = 1000;

class JobProgressTracker {
  private current: ReelRenderProgress;
  private lastWriteMs = 0;
  private lastStage: string;

  constructor(
    private supabase: SupabaseClient,
    private claim: Claim,
    startedAt: string,
  ) {
    this.current = createRenderProgressPatch({
      stage: 'starting',
      progress_pct: 2,
      message: 'Starting render…',
      started_at: startedAt,
    });
    this.lastStage = this.current.stage;
  }

  async update(patch: ReelRenderProgressPatch, force = false): Promise<void> {
    this.current = createRenderProgressPatch(patch, this.current);
    await this.flush(force);
  }

  async flush(force = false): Promise<void> {
    const now = Date.now();
    const stageChanged = this.current.stage !== this.lastStage;
    if (!force && now - this.lastWriteMs < PROGRESS_WRITE_MIN_MS && !stageChanged) return;
    await setJob(this.supabase, this.claim, { render_log: this.current });
    this.lastWriteMs = now;
    this.lastStage = this.current.stage;
  }

  snapshot(): ReelRenderProgress {
    return this.current;
  }
}

async function loadRenderSpec(
  supabase: SupabaseClient,
  candidateId: string,
  jobSpec: unknown,
): Promise<unknown> {
  const { data: candidateRow, error: candErr } = await supabase
    .from('post_candidates')
    .select('reel_instructions,hook')
    .eq('id', candidateId)
    .maybeSingle();
  if (candErr) throw new Error(candErr.message);

  if (!candidateRow || !matchesTimelineRevision(candidateRow.reel_instructions, jobSpec)) {
    throw new Error('Timeline changed. Render the current edit.');
  }
  if ((jobSpec as { timeline?: unknown } | null)?.timeline) return jobSpec;
  const resolved = resolveClipsV1ProductionSpec(candidateRow?.reel_instructions, jobSpec);
  if (!resolved) return jobSpec;

  return normalizeReelSpecOverlay(resolved, (candidateRow?.hook as string | null) ?? null);
}

async function processOneJob(
  supabase: SupabaseClient,
  drive: Awaited<ReturnType<typeof getDriveClient>>,
  job: ProductionJobRow,
  claim: Claim,
  defaultTextStyle: ReelRenderTextStyle,
): Promise<void> {
  const jobId = job.id;
  const candidateId = job.post_candidate_id;
  const startedAt = new Date().toISOString();
  const progress = new JobProgressTracker(supabase, claim, startedAt);
  await progress.flush(true);

  const spec = await loadRenderSpec(supabase, candidateId, job.reel_specification ?? job.instructions);
  const rawTimeline = (spec as { timeline?: unknown } | null)?.timeline;
  const timeline = rawTimeline ? parseTimeline(rawTimeline) : null;
  const specAssetIds = timeline ? timelineAssetIds(timeline) : assetIdsFromSpec(spec);
  const rawIds =
    specAssetIds ??
    (Array.isArray(job.source_asset_ids) ? job.source_asset_ids.filter(Boolean) : []);
  const uniqueIds = [...new Set(rawIds)];

  if (uniqueIds.length === 0) {
    await setJob(supabase, claim, {
      status: 'needs_manual_production',
      error_message: 'No source_asset_ids on production job; need 1–3 video assets.',
      render_log: { reason: 'asset_count' },
    });
    return;
  }

  if (!timeline && uniqueIds.length > 3) {
    await setJob(supabase, claim, {
      status: 'needs_manual_production',
      error_message: `Reel v1 supports 1–3 source videos; this job has ${uniqueIds.length}.`,
      render_log: { reason: 'too_many_assets', count: uniqueIds.length },
    });
    return;
  }

  const byId = new Map<string, AssetRow>();
  // Large edits can have many independent graphics. Bound the PostgREST URL.
  for (let start = 0; start < uniqueIds.length; start += 60) {
    const { data, error } = await supabase
      .from('content_assets')
      .select('id, drive_file_id, media_type, mime_type')
      .in('id', uniqueIds.slice(start, start + 60));
    if (error) throw new Error(error.message);
    for (const asset of data ?? []) byId.set(asset.id, asset);
  }

  const ordered: AssetRow[] = [];
  for (const id of uniqueIds) {
    const row = byId.get(id);
    if (!row) {
      await setJob(supabase, claim, {
        status: 'needs_manual_production',
        error_message: `Unknown content_asset id: ${id}`,
        render_log: { reason: 'unknown_asset' },
      });
      return;
    }
    const mt = (row.media_type ?? '').trim().toLowerCase();
    if (!timeline && mt !== 'video') {
      await setJob(supabase, claim, {
        status: 'needs_manual_production',
        error_message: `Asset ${id} is not video (media_type=${row.media_type ?? 'n/a'}).`,
        render_log: { reason: 'non_video' },
      });
      return;
    }
    if (!row.drive_file_id?.trim()) {
      await setJob(supabase, claim, {
        status: 'needs_manual_production',
        error_message: `Asset ${id} has no drive_file_id.`,
        render_log: { reason: 'missing_drive' },
      });
      return;
    }
    ordered.push(row);
  }

  const maxBytes = maxPublishingFileBytes();
  const buffers: Buffer[] = [];
  for (let i = 0; !timeline && i < ordered.length; i++) {
    const row = ordered[i]!;
    await progress.update(progressForDownload(i + 1, ordered.length));
    try {
      const buf = await fetchDriveFileMedia(drive, row.drive_file_id!, maxBytes);
      buffers.push(buf);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await setJob(supabase, claim, {
        status: 'needs_manual_production',
        error_message: `Drive download failed for asset ${row.id}: ${formatGoogleDriveApiError(e)}`,
        render_log: { reason: 'drive_download', detail: msg },
      });
      return;
    }
  }

  let rendered: Awaited<ReturnType<typeof renderReel>>;
  try {
    rendered = timeline ? await renderTimeline({
      timeline,
      loadFont: id => loadCustomFont(supabase,id),
      loadAsset: async id => {
        const row = byId.get(id)!;
        const bytes = await fetchDriveFileMedia(drive, row.drive_file_id!, maxBytes);
        const heic = inferHeicFormat(row.mime_type, null);
        return heic ? heicBufferToJpeg(bytes, heic) : bytes;
      },
      onProgress: patch => progress.update(patch),
    }) : await renderReel({
      sourceVideos: buffers,
      instructions: spec,
      sourceAssetIds: ordered.map((r) => r.id),
      defaultTextStyle,
      onProgress: (patch) => {
        void progress.update(patch).catch(e => console.warn('[render:reels] progress skipped', e));
      },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await setJob(supabase, claim, {
      status: 'failed',
      error_message: msg,
      render_log: { stage: 'ffmpeg', error: msg },
    });
    return;
  }

  const bucket = requireEnv('PUBLIC_MEDIA_BUCKET_NAME');
  const publicBase = requireEnv('PUBLIC_MEDIA_BASE_URL');
  // Never overwrite an earlier edit's public bytes or reuse stale CDN data.
  if (timeline) await loadRenderSpec(supabase, candidateId, spec);
  const prefix = `instagram/production/${candidateId}/${jobId}-${claim.token}`;
  const objectPath = prefix + '.mp4';

  let publicUrl: string;
  try {
    await progress.update(progressForStage('upload', 'Uploading rendered video…'), true);
    const up = await uploadPublicMedia({
      supabase,
      bucket,
      publicBaseUrl: publicBase,
      objectPath,
      body: rendered.mp4,
      contentType: 'video/mp4',
    });
    publicUrl = up.publicUrl;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await setJob(supabase, claim, {
      status: 'failed',
      error_message: `Upload failed: ${msg}`,
      render_log: { ...rendered.log, stage: 'upload' },
    });
    return;
  }

  let thumbnailUrl: string | null = null;
  if (rendered.thumbnailJpeg?.length) {
    try {
      await progress.update(progressForStage('upload', 'Uploading thumbnail…'));
      const up = await uploadPublicMedia({
        supabase,
        bucket,
        publicBaseUrl: publicBase,
        objectPath: prefix + '.jpg',
        body: rendered.thumbnailJpeg,
        contentType: 'image/jpeg',
      });
      thumbnailUrl = up.publicUrl;
    } catch (e) {
      console.warn(`[render:reels]\tthumbnail upload failed\t${jobId}`, e);
    }
  }

  if (timeline) await loadRenderSpec(supabase, candidateId, spec);
  await setJob(supabase, claim, {
    status: 'produced',
    output_video_url: publicUrl,
    thumbnail_url: thumbnailUrl,
    render_strategy: timeline ? TIMELINE_RENDER_STRATEGY : 'ffmpeg-deterministic-v2',
    render_log: mergeRenderLogWithProgress(
      createRenderProgressPatch(progressForStage('done'), progress.snapshot()),
      rendered.log,
    ),
    reel_specification: spec ?? null,
    error_message: null,
  });

  // Attach the rendered preview to the candidate so the review UI surfaces it.
  if (thumbnailUrl) {
    try {
      let attach = supabase
        .from('post_candidates')
        .update({ cover_thumbnail_url: thumbnailUrl, updated_at: new Date().toISOString() })
        .eq('id', candidateId);
      if (timeline) attach = attach.eq('reel_instructions->>timelineRevision',
        (spec as { timelineRevision: string }).timelineRevision);
      const { error } = await attach;
      if (error) console.warn(`[render:reels]\tcandidate thumb attach failed\t${candidateId}: ${error.message}`);
    } catch (e) {
      console.warn(`[render:reels]\tcandidate thumb attach failed\t${candidateId}`, e);
    }
  }
}

async function main(): Promise<void> {
  const supabaseUrl = requireEnv('SUPABASE_URL');
  const key = requireEnv('SUPABASE_SERVICE_ROLE_KEY');
  const supabase = createClient(supabaseUrl, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const singleCandidateId = parseCandidateIdArg();

  let query = supabase
    .from('production_jobs')
    .select('id')
    .eq('production_type', 'reel')
    .eq('status', 'queued')
    .order('created_at', { ascending: true });

  if (singleCandidateId) {
    query = query.eq('post_candidate_id', singleCandidateId);
  }

  const { data: jobs, error } = await query;

  if (error) throw new Error(error.message);

  const list = jobs ?? [];
  if (singleCandidateId && list.length === 0) {
    console.log(`[render:reels]\tno queued job for candidate ${singleCandidateId}`);
    return;
  }
  console.log(`[render:reels]\tqueued jobs: ${list.length}`);

  try {
    const probe = resolveFfmpegBin(true);
    console.log(`[render:reels]\tffmpeg drawtext: ${probe.bin} (available=${probe.drawtextAvailable})`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`[render:reels]\tffmpeg drawtext probe failed: ${msg}`);
  }

  const defaultTextStyle = await loadReelRenderDefaults(supabase);
  const drive = await getDriveClient();

  for (const job of list) {
    const claim = { id: job.id, token: randomUUID() };
    try {
      const claimed = await tryClaimJob(supabase, claim);
      if (!claimed) {
        console.log(`[render:reels]\tskip (already claimed)\t${job.id}`);
        continue;
      }
      await processOneJob(supabase, drive, claimed, claim, defaultTextStyle);
      console.log(`[render:reels]\tdone\t${job.id}`);
    } catch (e) {
      if (e instanceof SupersededRender) continue;
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[render:reels]\tfail\t${job.id}\t${msg}`);
      try {
        await setJob(supabase, claim, {
          status: 'failed',
          error_message: msg,
        });
      } catch (e2) {
        console.error('[render:reels]\tcould not persist failure', e2);
      }
    }
  }
}

main().catch((e) => {
  console.error(e);
  if (e instanceof Error && e.stack) console.error(e.stack);
  process.exit(1);
});
