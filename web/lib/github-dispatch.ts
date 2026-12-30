export type GithubDispatchResult =
  | { ok: true; runId?: number }
  | { ok: false; status: number; error: string };

function resolveGhRepository(): string | null {
  const explicit = process.env.GH_REPOSITORY?.trim();
  if (explicit) return explicit;
  const owner = process.env.VERCEL_GIT_REPO_OWNER?.trim();
  const slug = process.env.VERCEL_GIT_REPO_SLUG?.trim();
  if (owner && slug) return `${owner}/${slug}`;
  return null;
}

export function isGithubDispatchConfigured(): boolean {
  return Boolean(process.env.GH_DISPATCH_TOKEN?.trim() && resolveGhRepository());
}

function githubHeaders(token: string) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

export async function dispatchGithubWorkflow(
  workflowFile: string,
  inputs?: Record<string, string>,
): Promise<GithubDispatchResult> {
  const token = process.env.GH_DISPATCH_TOKEN?.trim();
  if (!token) {
    return {
      ok: false,
      status: 503,
      error: 'GH_DISPATCH_TOKEN is not configured (fine-scoped PAT with actions:write)',
    };
  }

  const repo = resolveGhRepository();
  if (!repo) {
    return {
      ok: false,
      status: 503,
      error: 'GH_REPOSITORY is not configured (owner/repo)',
    };
  }

  const ref = process.env.GH_DISPATCH_REF?.trim() || 'main';
  const track = workflowFile === 'auto-ingest.yml' && inputs?.stage === 'assets_only' && !!inputs.trigger?.trim();
  const dispatchRes = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/dispatches`,
    {
      method: 'POST',
      headers: githubHeaders(token),
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
      body: JSON.stringify({
        ref,
        ...(inputs ? { inputs } : {}),
        ...(track ? { return_run_details: true } : {}),
      }),
    },
  );

  if (!dispatchRes.ok) {
    console.error(`[github-dispatch] ${workflowFile} failed`, dispatchRes.status);
    return {
      ok: false,
      status: 502,
      error: `GitHub dispatch failed (${dispatchRes.status})`,
    };
  }

  // A legacy 204 is a successful dispatch. Never infer ownership from a list of recent runs.
  if (track && dispatchRes.status === 200) {
    const details = await dispatchRes.json().catch(() => null);
    const id = details?.workflow_run_id;
    if (Number.isSafeInteger(id) && id > 0) return { ok: true, runId: id };
  }
  return { ok: true };
}

type Recovery = 'cancel_requested' | 'active' | 'finished' | 'unknown';

// Only pass the ID recorded from this poller's automatic assets-only dispatch.
export async function recoverQueuedIngest(runId: number, now: number): Promise<Recovery> {
  const repo = resolveGhRepository();
  const token = process.env.GH_DISPATCH_TOKEN?.trim();
  const ref = process.env.GH_DISPATCH_REF?.trim() || 'main';
  if (!repo || !token || !Number.isSafeInteger(runId) || runId <= 0 || !Number.isFinite(now)) return 'unknown';

  const url = `https://api.github.com/repos/${repo}/actions/runs/${runId}`;
  // One deadline for the entire check, including the last status read and cancellation.
  const options: RequestInit = {
    headers: githubHeaders(token), cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12_000),
  };
  async function inspect(): Promise<'queued' | 'pending' | 'active' | 'finished' | 'unknown'> {
    const response = await fetch(url, { ...options, method: 'GET' });
    if (response.status !== 200) return 'unknown';
    const run = await response.json();
    if (run?.id !== runId || run.repository?.full_name !== repo || run.head_branch !== ref ||
        run.path !== '.github/workflows/auto-ingest.yml' || run.event !== 'workflow_dispatch' ||
        run.run_attempt !== 1) return 'unknown';
    if (run.status === 'completed') return 'finished';
    if (['in_progress', 'requested', 'waiting'].includes(run.status)) return 'active';
    if (run.status !== 'queued' && run.status !== 'pending') return 'unknown';
    if (typeof run.created_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(run.created_at)) return 'unknown';
    const age = now - Date.parse(run.created_at);
    if (!Number.isFinite(age)) return 'unknown';
    return age >= 15 * 60_000 ? run.status : 'active';
  }

  try {
    const initial = await inspect();
    if (initial !== 'queued' && initial !== 'pending') return initial;
    const response = await fetch(url + '/jobs', { ...options, method: 'GET' });
    if (response.status !== 200) return 'unknown';
    const { jobs, total_count } = await response.json();
    if (!Array.isArray(jobs) || jobs.length !== total_count) return 'unknown';
    // Pending runs behind another import have no jobs. The head of the queue
    // can still report pending after GitHub has materialized both jobs.
    if (!jobs.length) return 'active';
    if (initial === 'pending' && (jobs.length !== 2 ||
        !jobs.some(j => j.name === 'notification' && j.conclusion === 'skipped'))) return 'active';
    const ticks = jobs.filter(j => j.name === 'tick');
    const tick = ticks[0];
    if (ticks.length !== 1 || tick.run_id !== runId || tick.run_attempt !== 1 ||
        !Array.isArray(tick.steps)) return 'unknown';
    if (tick.status !== 'queued' || tick.steps.length || (tick.runner_id !== null && tick.runner_id !== 0) ||
        (tick.runner_name !== null && tick.runner_name !== '') ||
        jobs.some(j => j !== tick && j.conclusion !== 'skipped')) return 'active';

    // Narrow the race with a runner picking up the job. Do not force-cancel or
    // assume a 202 means the asynchronous cancellation has already finished.
    const latest = await inspect();
    if (latest !== 'queued' && latest !== 'pending') return latest;
    if (latest !== initial) return 'active';
    const cancelled = await fetch(url + '/cancel', { ...options, method: 'POST' });
    return cancelled.status === 202 ? 'cancel_requested' : 'unknown';
  } catch {
    return 'unknown';
  }
}
