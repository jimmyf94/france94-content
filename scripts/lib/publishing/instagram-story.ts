/** Server-side Graph calls for the manually approved Studio Story flow only. */
import { graphApiVersion, requireInstagramEnv } from './instagram-graph.js';

const taggedUser = 'france94tri';

export class StoryGraphError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
    this.name = 'StoryGraphError';
  }
}

function graphId(id: unknown): string {
  if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) {
    throw new StoryGraphError('Instagram could not confirm the requested ID.');
  }
  return id;
}

function storyEnv(expectedAccountId?: string) {
  let env;
  try {
    env = requireInstagramEnv();
  } catch {
    throw new StoryGraphError('Connect your Instagram account to Studio to publish directly.');
  }
  const id = graphId(env.igUserId);
  if (expectedAccountId !== undefined && expectedAccountId !== id) {
    throw new StoryGraphError('The connected Instagram account changed. Review the destination again.');
  }
  // Keep the version floor local to Stories so existing feed jobs are unaffected.
  const version = graphApiVersion();
  const major = /^v(\d+)\.0$/.exec(version)?.[1];
  const base = `https://graph.facebook.com/${Number(major) >= 25 ? version : 'v25.0'}`;
  return { id, base, accessToken: env.accessToken };
}

// Graph error bodies can echo a signed media URL. Never return them or retry a write.
async function graph(
  env: ReturnType<typeof storyEnv>,
  path: string,
  form?: Record<string, string>,
): Promise<Record<string, unknown>> {
  let response: Response;
  let result: unknown;
  try {
    response = await fetch(`${env.base}/${path}`, {
      method: form ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${env.accessToken}` },
      body: form ? new URLSearchParams(form) : undefined,
      signal: AbortSignal.timeout(8_000),
      cache: 'no-store',
      redirect: 'error',
    });
    result = await response.json();
  } catch {
    throw new StoryGraphError('Instagram did not confirm the request. Check Instagram before trying again.');
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new StoryGraphError('Instagram returned an unexpected response.');
  }
  const data = result as Record<string, unknown>;
  if (!response.ok || data.error) {
    const rawCode = (data.error as { code?: unknown } | undefined)?.code;
    const code = typeof rawCode === 'number' ? rawCode : undefined;
    const message = code === 190 || response.status === 401
      ? 'Reconnect Instagram in Studio to restore access.'
      : code === 10 || code === 200 || response.status === 403
        ? 'Check that Studio has permission to publish on this Instagram account.'
        : 'Instagram rejected the Story request. Check the account and media in Studio.';
    throw new StoryGraphError(message, code);
  }
  return data;
}

export async function getStoryAccount(): Promise<{ id: string; username: string }> {
  const env = storyEnv();
  // The quota endpoint requires the same publishing permissions as /media.
  // A profile read alone would also succeed with a read-only token.
  const [{ id, username }] = await Promise.all([
    graph(env, `${env.id}?fields=id,username`),
    graph(env, `${env.id}/content_publishing_limit?fields=quota_usage`),
  ]);
  if (id !== env.id || typeof username !== 'string' || !/^[a-zA-Z0-9._]{1,30}$/.test(username)
    || username.startsWith('.') || username.endsWith('.') || username.includes('..')) {
    throw new StoryGraphError('Instagram could not verify the connected account.');
  }
  if (username.toLowerCase() === taggedUser) {
    throw new StoryGraphError('Studio is connected to @france94tri. Connect your own Instagram account to tag it.');
  }
  return { id, username };
}

/** https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media */
export async function createTaggedStory(
  accountId: string,
  mediaType: 'image' | 'video',
  signedUrl: string,
): Promise<string> {
  const env = storyEnv(accountId);
  if (!signedUrl.startsWith('https://') || !URL.canParse(signedUrl)) {
    throw new StoryGraphError('Studio needs a valid HTTPS link to the Story media.');
  }
  const result = await graph(env, `${env.id}/media`, {
    media_type: 'STORIES',
    [mediaType === 'image' ? 'image_url' : 'video_url']: signedUrl,
    // Position the native mention below the recap (ends at y=1380/1920)
    // and above the Instagram reply controls. Both Story formats support x/y.
    user_tags: JSON.stringify([{ username: taggedUser, x: .5, y: .78 }]),
  });
  return graphId(result.id);
}

type StoryStatus = 'IN_PROGRESS' | 'ERROR' | 'EXPIRED' | 'FINISHED' | 'PUBLISHED';

export async function storyContainerStatus(containerId: string): Promise<StoryStatus> {
  const { status_code: status } = await graph(storyEnv(), `${graphId(containerId)}?fields=status_code`);
  switch (status) {
    case 'IN_PROGRESS':
    case 'ERROR':
    case 'EXPIRED':
    case 'FINISHED':
    case 'PUBLISHED':
      return status;
    default:
      throw new StoryGraphError('Instagram did not return a known Story status.');
  }
}

export async function publishTaggedStory(
  accountId: string,
  containerId: string,
): Promise<{ id: string; tagFailed: boolean }> {
  const env = storyEnv(accountId);
  const result = await graph(env, `${env.id}/media_publish`, { creation_id: graphId(containerId) });
  // The Story is live even when Meta drops a tag. Do not retry this partial success.
  return { id: graphId(result.id), tagFailed: result.config_issue === 'USER_TAGGING_FAILURE' };
}
