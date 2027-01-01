/**
 * Auto-ingest tick: Drive inbox → analyze → geocode → rename → optional post candidates.
 * Scheduled asset intake is independent of the post review queue.
 *
 * Usage: npm run auto:ingest-tick
 */
import 'dotenv/config';

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { analyzePendingAssets } from './analyze-content-assets.js';
import { generatePostCandidates } from './generate-post-candidates.js';
import { ingestDriveFolder } from './ingest-drive-content.js';
import { reportImport, type ImportAsset } from './notify-ingest.js';
import { processAnalyzedAssets } from './process-analyzed-assets.js';
import { reverseGeocodePendingAssets } from './reverse-geocode-assets.js';

const PIPELINE_SINGLETON = true;

type PipelineRow = {
  auto_ingest_enabled: boolean;
  auto_pause_threshold: number;
  auto_ingest_interval_minutes: number;
  last_run_finished_at: string | null;
  last_run_summary: { asset_stop_reason?: AssetDrainStopReason } | null;
};

type AutoIngestStage = 'full' | 'candidates_only' | 'assets_only';

function resolveAutoIngestStage(): AutoIngestStage {
  const raw = process.env.AUTO_INGEST_STAGE?.trim();
  if (raw === 'candidates_only') return 'candidates_only';
  if (raw === 'assets_only') return 'assets_only';
  if (raw === 'full') return 'full';
  if (!raw) return 'assets_only';
  throw new Error('Unknown AUTO_INGEST_STAGE');
}

function resolvePostCandidateSeriesSlug(): string | null {
  const raw = process.env.POST_CANDIDATE_SERIES_SLUG?.trim();
  return raw || null;
}

export function isAutomaticGithubEvent(event = process.env.GITHUB_EVENT_NAME, trigger = process.env.AUTO_INGEST_TRIGGER): boolean {
  return event === 'schedule' || event === 'push' ||
    (event === 'workflow_dispatch' && (trigger === 'new_media' || trigger === 'retry' || trigger === 'resume'));
}

type TickSummary = {
  ingested: number;
  ingest_scanned?: number;
  ingest_skipped?: number;
  ingest_errors?: number;
  analyzed: number;
  analysis_failed?: number;
  processed: number;
  process_failed?: number;
  geocoded: number;
  geocode_failed?: number;
  candidates_created: number;
  needs_review_count_after: number;
  asset_passes?: number;
  asset_stop_reason?: AssetDrainStopReason;
  recovered_analyzing?: number;
  recovered_renaming?: number;
  remaining_new?: number;
  remaining_analyzed?: number;
  remaining_move_retry?: number;
  remaining_geocode?: number;
  series_slug?: string;
};

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v?.trim()) throw new Error(`Missing required environment variable: ${name}`);
  return v.trim();
}

function envInt(name: string, defaultValue: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return defaultValue;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) {
    throw new Error(`Invalid integer for ${name}: ${raw}`);
  }
  return n;
}

function truncate(msg: string, max = 2000): string {
  return msg.length <= max ? msg : `${msg.slice(0, max)}…`;
}

function getSupabase(): SupabaseClient {
  return createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function loadPipeline(supabase: SupabaseClient): Promise<PipelineRow> {
  const { data, error } = await supabase
    .from('pipeline_settings')
    .select('auto_ingest_enabled,auto_pause_threshold,auto_ingest_interval_minutes,last_run_finished_at,last_run_summary')
    .eq('singleton', PIPELINE_SINGLETON)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) {
    throw new Error('pipeline_settings row missing; apply migration 20260513120000_pipeline_settings.sql');
  }
  const row = data as PipelineRow;
  return {
    ...row,
    auto_ingest_interval_minutes: row.auto_ingest_interval_minutes ?? 30,
  };
}

export function shouldSkipIntervalGate(
  settings: PipelineRow,
  automatic = isAutomaticGithubEvent(),
  trigger = process.env.AUTO_INGEST_TRIGGER,
): boolean {
  if (!automatic) return false;
  if (trigger === 'new_media') return false;
  // Continue a capped batch on the next check, even on a long retry interval.
  const reason = settings.last_run_summary?.asset_stop_reason;
  if (reason === 'max_runtime' || reason === 'max_passes') return false;
  const finished = settings.last_run_finished_at;
  if (!finished) return false;
  const finishedMs = new Date(finished).getTime();
  if (Number.isNaN(finishedMs)) return false;
  const elapsedMs = Date.now() - finishedMs;
  const minMs = settings.auto_ingest_interval_minutes * 60_000;
  return elapsedMs < minMs;
}

async function needsReviewCount(supabase: SupabaseClient): Promise<number> {
  const { count, error } = await supabase
    .from('post_candidates')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'needs_review');
  if (error) throw new Error(error.message);
  return count ?? 0;
}

async function countSince(
  supabase: SupabaseClient,
  table: 'content_assets' | 'post_candidates',
  sinceIso: string,
): Promise<number> {
  const dateColumn = table === 'content_assets' ? 'imported_at' : 'created_at';
  const { count, error } = await supabase
    .from(table)
    .select('id', { count: 'exact', head: true })
    .gte(dateColumn, sinceIso);
  if (error) {
    const detail = [error.message, error.details, error.hint].filter(Boolean).join(' — ');
    throw new Error(detail || `countSince failed on ${table}`);
  }
  return count ?? 0;
}

async function countAssetsUpdatedSince(
  supabase: SupabaseClient,
  sinceIso: string,
  status: string,
): Promise<number> {
  const { count, error } = await supabase
    .from('content_assets')
    .select('id', { count: 'exact', head: true })
    .eq('status', status)
    .gte('updated_at', sinceIso);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

async function countGeocodedSince(supabase: SupabaseClient, sinceIso: string): Promise<number> {
  const { count, error } = await supabase
    .from('content_assets')
    .select('id', { count: 'exact', head: true })
    .not('geo_label', 'is', null)
    .gte('updated_at', sinceIso);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

type StaleClaimRecoverySummary = {
  analyzing: number;
  renaming: number;
};

type AssetDrainRemaining = {
  new: number;
  analyzed: number;
  move_retry: number;
  geocode: number;
};

export type AssetDrainStopReason = 'drained' | 'max_passes' | 'max_runtime' | 'no_progress';

type AssetDrainSummary = {
  ingest_scanned: number;
  ingested: number;
  ingest_skipped: number;
  ingest_errors: number;
  analyzed: number;
  analysis_failed: number;
  processed: number;
  process_failed: number;
  geocoded: number;
  geocode_failed: number;
  passes: number;
  stop_reason: AssetDrainStopReason;
  recovered: StaleClaimRecoverySummary;
  remaining: AssetDrainRemaining;
};

function totalRemainingAssets(remaining: AssetDrainRemaining): number {
  return remaining.new + remaining.analyzed + remaining.move_retry + remaining.geocode;
}

export function resolveAssetDrainStopReason(params: {
  remaining: AssetDrainRemaining;
  madeProgress: boolean;
  passes: number;
  maxPasses: number;
  elapsedMs: number;
  maxRuntimeMs: number;
}): AssetDrainStopReason | null {
  if (totalRemainingAssets(params.remaining) === 0) return 'drained';
  if (params.elapsedMs >= params.maxRuntimeMs) return 'max_runtime';
  if (params.passes >= params.maxPasses) return 'max_passes';
  if (!params.madeProgress) return 'no_progress';
  return null;
}

async function countNewAssets(supabase: SupabaseClient): Promise<number> {
  const { count, error } = await supabase
    .from('content_assets')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'new');
  if (error) throw new Error(error.message);
  return count ?? 0;
}

async function countPendingAnalyzedAssets(supabase: SupabaseClient): Promise<number> {
  const { count, error } = await supabase
    .from('content_assets')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'analyzed')
    .eq('analysis_status', 'complete')
    .is('final_filename', null)
    .is('processed_at', null);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

async function countMoveRetryAssets(supabase: SupabaseClient): Promise<number> {
  const { count, error } = await supabase
    .from('content_assets')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'error')
    .eq('rename_status', 'success')
    .eq('move_status', 'failed')
    .not('final_filename', 'is', null)
    .is('processed_at', null);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

async function countPendingGeocodeAssets(supabase: SupabaseClient): Promise<number> {
  const { count, error } = await supabase
    .from('content_assets')
    .select('id', { count: 'exact', head: true })
    .not('latitude', 'is', null)
    .not('longitude', 'is', null)
    .is('geo_resolved_at', null);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

async function countAssetDrainRemaining(supabase: SupabaseClient): Promise<AssetDrainRemaining> {
  const [newCount, analyzed, moveRetry, geocode] = await Promise.all([
    countNewAssets(supabase),
    countPendingAnalyzedAssets(supabase),
    countMoveRetryAssets(supabase),
    countPendingGeocodeAssets(supabase),
  ]);
  return {
    new: newCount,
    analyzed,
    move_retry: moveRetry,
    geocode,
  };
}

async function recoverStaleAssetClaims(
  supabase: SupabaseClient,
): Promise<StaleClaimRecoverySummary> {
  const staleMinutes = envInt('AUTO_INGEST_STALE_CLAIM_MINUTES', 120);
  const cutoff = new Date(Date.now() - staleMinutes * 60_000).toISOString();
  const now = new Date().toISOString();

  const { data: analyzingRows, error: analyzingError } = await supabase
    .from('content_assets')
    .update({
      status: 'new',
      analysis_status: null,
      error_message: null,
      updated_at: now,
    })
    .eq('status', 'analyzing')
    .lt('updated_at', cutoff)
    .select('id');
  if (analyzingError) throw new Error(analyzingError.message);

  const { data: renamingRows, error: renamingError } = await supabase
    .from('content_assets')
    .update({
      status: 'analyzed',
      rename_status: 'failed',
      move_status: 'failed',
      error_message: null,
      updated_at: now,
    })
    .eq('status', 'renaming')
    .eq('analysis_status', 'complete')
    .is('final_filename', null)
    .is('processed_at', null)
    .lt('updated_at', cutoff)
    .select('id');
  if (renamingError) throw new Error(renamingError.message);

  return {
    analyzing: analyzingRows?.length ?? 0,
    renaming: renamingRows?.length ?? 0,
  };
}

async function runAssetDrain(supabase: SupabaseClient, assets: Map<string, ImportAsset>): Promise<AssetDrainSummary> {
  const maxPasses = envInt('AUTO_INGEST_MAX_ASSET_PASSES', 20);
  const maxRuntimeMs = envInt('AUTO_INGEST_MAX_RUNTIME_MS', 25 * 60 * 1000);
  const startedMs = Date.now();

  // Track only this run's successful writes, including moves resumed from earlier runs.
  // Keep the private Drive IDs and labels out of the pipeline summary and logs.
  const ingest = await ingestDriveFolder(({ drive_file_id, media_type, file_size, status }) => {
    assets.set(drive_file_id, { drive_file_id, media_type, file_size, status });
  });
  const recovered = await recoverStaleAssetClaims(supabase);
  if (recovered.analyzing > 0 || recovered.renaming > 0) {
    console.log(
      `[auto-ingest]\trecovered stale claims: analyzing=${recovered.analyzing}\trenaming=${recovered.renaming}`,
    );
  }

  let analyzed = 0;
  let analysisFailed = 0;
  let processed = 0;
  let processFailed = 0;
  let geocoded = 0;
  let geocodeFailed = 0;
  let passes = 0;
  let stopReason: AssetDrainStopReason | null = null;
  let remaining = await countAssetDrainRemaining(supabase);

  while (!stopReason) {
    const prePassStop = resolveAssetDrainStopReason({
      remaining,
      madeProgress: true,
      passes,
      maxPasses,
      elapsedMs: Date.now() - startedMs,
      maxRuntimeMs,
    });
    if (prePassStop) {
      stopReason = prePassStop;
      break;
    }

    passes += 1;
    console.log(
      `[auto-ingest]\tasset pass ${passes}/${maxPasses}\tremaining new=${remaining.new} analyzed=${remaining.analyzed} move_retry=${remaining.move_retry} geocode=${remaining.geocode}`,
    );

    console.log('[auto-ingest]\tstep: analyze');
    // Validate the full path with a small first batch before committing more API calls.
    const analysis = await analyzePendingAssets(passes === 1 ? 2 : undefined, startedMs + maxRuntimeMs);

    console.log('[auto-ingest]\tstep: geocode');
    const geo = await reverseGeocodePendingAssets();

    console.log('[auto-ingest]\tstep: process (rename/move)');
    const rename = await processAnalyzedAssets(asset => {
      const { drive_file_id, media_type, file_size, duration_seconds, suggested_title,
        activity, content_lane, quality_score, geo_locality } = asset;
      assets.set(drive_file_id, { drive_file_id, media_type, file_size, duration_seconds, suggested_title,
        activity, content_lane, quality_score, geo_locality, status: 'processed' });
    });

    analyzed += analysis.analyzed;
    analysisFailed += analysis.failed;
    geocoded += geo.geocoded;
    geocodeFailed += geo.failed;
    processed += rename.processed;
    processFailed += rename.failed;

    remaining = await countAssetDrainRemaining(supabase);
    const madeProgress = analysis.processed > 0 || geo.geocoded > 0 || rename.processed > 0;
    if ((analysis.failed && !analysis.analyzed) || (rename.failed && !rename.processed)) {
      stopReason = 'no_progress';
      break;
    }

    stopReason = resolveAssetDrainStopReason({
      remaining,
      madeProgress,
      passes,
      maxPasses,
      elapsedMs: Date.now() - startedMs,
      maxRuntimeMs,
    });
  }

  return {
    ingest_scanned: ingest.scanned,
    ingested: ingest.inserted,
    ingest_skipped: ingest.skipped,
    ingest_errors: ingest.errors,
    analyzed,
    analysis_failed: analysisFailed,
    processed,
    process_failed: processFailed,
    geocoded,
    geocode_failed: geocodeFailed,
    passes,
    stop_reason: stopReason ?? 'max_passes',
    recovered,
    remaining,
  };
}

async function patchPipeline(
  supabase: SupabaseClient,
  patch: Record<string, unknown>,
): Promise<void> {
  const { error } = await supabase
    .from('pipeline_settings')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('singleton', PIPELINE_SINGLETON);
  if (error) throw new Error(error.message);
}

export async function runAutoIngestTick(assets = new Map<string, ImportAsset>()): Promise<void> {
  const supabase = getSupabase();
  const settings = await loadPipeline(supabase);
  const needsReview = await needsReviewCount(supabase);
  const stage = resolveAutoIngestStage();
  const seriesSlug = resolvePostCandidateSeriesSlug();

  console.log(
    `[auto-ingest]\tstage=${stage}\tenabled=${settings.auto_ingest_enabled}\tneeds_review=${needsReview}\tthreshold=${settings.auto_pause_threshold}\tinterval_min=${settings.auto_ingest_interval_minutes}` +
      (seriesSlug ? `\tseries=${seriesSlug}` : ''),
  );

  if (!settings.auto_ingest_enabled && isAutomaticGithubEvent()) {
    console.log('[auto-ingest]\tdisabled; exiting');
    return;
  }

  if (shouldSkipIntervalGate(settings)) {
    console.log(
      `[auto-ingest]\tskipped_interval_gate: last finished ${settings.last_run_finished_at}, interval ${settings.auto_ingest_interval_minutes}m`,
    );
    return;
  }

  if (stage !== 'assets_only' && needsReview >= settings.auto_pause_threshold && isAutomaticGithubEvent()) {
    await patchPipeline(supabase, {
      last_run_status: 'paused_threshold_reached',
      last_run_summary: { needs_review_count: needsReview, threshold: settings.auto_pause_threshold },
    });
    console.log(
      `[auto-ingest]\tpaused: needs_review (${needsReview}) >= threshold (${settings.auto_pause_threshold})`,
    );
    return;
  }

  const startedAt = new Date().toISOString();
  await patchPipeline(supabase, {
    last_run_started_at: startedAt,
    last_run_status: 'running',
    last_run_summary: seriesSlug ? { series_slug: seriesSlug } : null,
  });

  let summary: TickSummary = {
    ingested: 0,
    analyzed: 0,
    processed: 0,
    geocoded: 0,
    candidates_created: 0,
    needs_review_count_after: needsReview,
  };

  try {
    if (stage === 'full' || stage === 'assets_only') {
      console.log('[auto-ingest]\tstep: drain asset stages');
      const assetDrain = await runAssetDrain(supabase, assets);
      summary = {
        ...summary,
        ingested: assetDrain.ingested,
        ingest_scanned: assetDrain.ingest_scanned,
        ingest_skipped: assetDrain.ingest_skipped,
        ingest_errors: assetDrain.ingest_errors,
        analyzed: assetDrain.analyzed,
        analysis_failed: assetDrain.analysis_failed,
        processed: assetDrain.processed,
        process_failed: assetDrain.process_failed,
        geocoded: assetDrain.geocoded,
        geocode_failed: assetDrain.geocode_failed,
        asset_passes: assetDrain.passes,
        asset_stop_reason: assetDrain.stop_reason,
        recovered_analyzing: assetDrain.recovered.analyzing,
        recovered_renaming: assetDrain.recovered.renaming,
        remaining_new: assetDrain.remaining.new,
        remaining_analyzed: assetDrain.remaining.analyzed,
        remaining_move_retry: assetDrain.remaining.move_retry,
        remaining_geocode: assetDrain.remaining.geocode,
      };
    } else {
      console.log('[auto-ingest]\tskipping ingest/analyze/process/geocode (candidates_only)');
    }

    if (stage !== 'assets_only') {
      console.log('[auto-ingest]\tstep: generate post candidates');
      await generatePostCandidates(seriesSlug ? { seriesSlug } : undefined);
    } else {
      console.log('[auto-ingest]\tskipping post candidates (assets_only)');
    }

    summary = {
      ...summary,
      ingested:
        stage === 'candidates_only' ? await countSince(supabase, 'content_assets', startedAt) : summary.ingested,
      analyzed:
        stage === 'candidates_only'
          ? await countAssetsUpdatedSince(supabase, startedAt, 'analyzed')
          : summary.analyzed,
      processed:
        stage === 'candidates_only'
          ? await countAssetsUpdatedSince(supabase, startedAt, 'processed')
          : summary.processed,
      geocoded:
        stage === 'candidates_only'
          ? await countGeocodedSince(supabase, startedAt)
          : summary.geocoded,
      candidates_created: await countSince(supabase, 'post_candidates', startedAt),
      needs_review_count_after: await needsReviewCount(supabase),
      ...(seriesSlug ? { series_slug: seriesSlug } : {}),
    };

    const finishedAt = new Date().toISOString();
    const newNeedsReview = summary.needs_review_count_after;

    if (summary.ingest_errors || summary.analysis_failed || summary.process_failed ||
        (summary.asset_stop_reason === 'no_progress' && (summary.remaining_new ||
          summary.remaining_analyzed || summary.remaining_move_retry))) {
      throw new Error(`Incomplete asset run. Ingest errors: ${summary.ingest_errors}, analysis failures: ${summary.analysis_failed}, move failures: ${summary.process_failed}`);
    }

    if (stage !== 'assets_only' && newNeedsReview >= settings.auto_pause_threshold) {
      await patchPipeline(supabase, {
        last_run_finished_at: finishedAt,
        last_run_status: 'paused_threshold_reached',
        last_run_summary: summary,
      });
      console.log(
        `[auto-ingest]\tfinished; auto-paused (needs_review=${newNeedsReview} >= ${settings.auto_pause_threshold})`,
      );
    } else {
      await patchPipeline(supabase, {
        last_run_finished_at: finishedAt,
        last_run_status: 'ok',
        last_run_summary: summary,
      });
      console.log('[auto-ingest]\tfinished ok', JSON.stringify(summary));
    }
    if (stage !== 'candidates_only') await reportImport(summary, [...assets.values()]);
  } catch (e) {
    const msg = truncate(e instanceof Error ? e.message : String(e));
    await patchPipeline(supabase, {
      last_run_finished_at: new Date().toISOString(),
      last_run_status: 'error',
      last_run_summary: { ...summary, error: msg },
    });
    console.error('[auto-ingest]\terror', msg);
    throw e;
  }
}

function isExecutedDirectly(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  return path.resolve(invoked) === fileURLToPath(import.meta.url);
}

if (isExecutedDirectly()) {
  const assets = new Map<string, ImportAsset>();
  runAutoIngestTick(assets).catch(async (err) => {
    if (process.env.AUTO_INGEST_STAGE?.trim() !== 'candidates_only') await reportImport('failed', [...assets.values()]);
    console.error(err);
    process.exit(1);
  });
}
