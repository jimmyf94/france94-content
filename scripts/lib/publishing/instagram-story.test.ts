import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  createTaggedStory,
  getStoryAccount,
  publishTaggedStory,
  StoryGraphError,
  storyContainerStatus,
} from './instagram-story.js';

const account = { id: '12345', username: 'test.runner_94' };
const media = 'https://storage.example.invalid/story?token=private-test-signature&x=3';

function mockGraph(t: TestContext, response: (url: string) => Response) {
  const env = {
    INSTAGRAM_GRAPH_ACCESS_TOKEN: ' "mock-\u200btoken" ',
    INSTAGRAM_BUSINESS_ACCOUNT_ID: account.id,
    INSTAGRAM_GRAPH_API_VERSION: 'v21.0',
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    requests.push(new Request(input, init));
    return response(input);
  });
  t.after(() => {
    for (const request of requests) {
      assert.equal(request.headers.get('authorization'), 'Bearer mock-token');
      assert.doesNotMatch(request.url, /access_token|mock-token|private-test-signature/);
      assert.equal(request.cache, 'no-store');
      assert.equal(request.redirect, 'error');
    }
  });
  return requests;
}

test('verifies the configured account and publishing access using only GET requests', async t => {
  const requests = mockGraph(t, url => Response.json(
    url.includes('content_publishing_limit') ? { data: [{ quota_usage: 1 }] } : account,
  ));
  process.env.INSTAGRAM_GRAPH_API_VERSION = 'v27.0';
  assert.deepEqual(await getStoryAccount(), account);
  assert.deepEqual(requests.map(r => [r.method, r.url]), [
    ['GET', 'https://graph.facebook.com/v27.0/12345?fields=id,username'],
    ['GET', 'https://graph.facebook.com/v27.0/12345/content_publishing_limit?fields=quota_usage'],
  ]);
});

test('a readable profile alone cannot pass the publishing permission check', async t => {
  mockGraph(t, url => url.includes('content_publishing_limit')
    ? Response.json({ error: { code: 10 } }, { status: 403 })
    : Response.json(account));
  await assert.rejects(getStoryAccount(), { name: 'StoryGraphError', code: 10 });
});

test('blocks unverified destinations and self-tagging', async t => {
  let profile = account;
  mockGraph(t, () => Response.json(profile));
  for (const username of ['', 'a b', '@example', 'a..b', '.test', 'test.', 'a'.repeat(31), 'FRANCE94tri']) {
    profile = { ...account, username };
    await assert.rejects(getStoryAccount(), StoryGraphError);
  }
  profile = { ...account, id: '22222' };
  await assert.rejects(getStoryAccount(), StoryGraphError);
});

for (const type of ['image', 'video'] as const) {
  test(`creates one tagged ${type} Story container without publishing`, async t => {
    const requests = mockGraph(t, () => Response.json({ id: '67890' }));
    assert.equal(await createTaggedStory(account.id, type, media), '67890');
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.method, 'POST');
    assert.equal(request.url, 'https://graph.facebook.com/v25.0/12345/media');
    assert.deepEqual(Object.fromEntries(await request.formData()), {
      media_type: 'STORIES',
      [`${type}_url`]: media,
      user_tags: '[{"username":"france94tri","x":0.5,"y":0.78}]',
    });
  });
}

test('reads each container state without publishing, rejects unknown states', async t => {
  let status = 'UNKNOWN';
  const requests = mockGraph(t, () => Response.json({ status_code: status }));
  await assert.rejects(storyContainerStatus('67890'), StoryGraphError);
  for (status of ['IN_PROGRESS', 'ERROR', 'EXPIRED', 'FINISHED', 'PUBLISHED']) {
    assert.equal(await storyContainerStatus('67890'), status);
  }
  assert.equal(requests.length, 6);
  for (const request of requests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.url, 'https://graph.facebook.com/v25.0/67890?fields=status_code');
  }
});

test('publishes the supplied container in a single explicit request', async t => {
  const requests = mockGraph(t, () => Response.json({ id: '99999' }));
  assert.deepEqual(await publishTaggedStory(account.id, '67890'), { id: '99999', tagFailed: false });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://graph.facebook.com/v25.0/12345/media_publish');
  assert.deepEqual(Object.fromEntries(await request.formData()), { creation_id: '67890' });
});

test('reports a dropped mention as a published Story without retrying', async t => {
  const requests = mockGraph(t, () => Response.json({ id: '99999', config_issue: 'USER_TAGGING_FAILURE' }));
  assert.deepEqual(await publishTaggedStory(account.id, '67890'), { id: '99999', tagFailed: true });
  assert.equal(requests.length, 1);
});

test('rejects changed accounts, missing credentials and malformed IDs before fetch', async t => {
  const requests = mockGraph(t, () => Response.json({}));
  await assert.rejects(createTaggedStory('777', 'image', media), StoryGraphError);
  await assert.rejects(publishTaggedStory('777', '67890'), StoryGraphError);
  await assert.rejects(storyContainerStatus('67890?secret'), StoryGraphError);
  await assert.rejects(publishTaggedStory(account.id, ''), StoryGraphError);
  delete process.env.INSTAGRAM_GRAPH_ACCESS_TOKEN;
  await assert.rejects(getStoryAccount(), StoryGraphError);
  assert.equal(requests.length, 0);
});

test('exposes an auth error code without reflecting Graph messages or media URLs', async t => {
  mockGraph(t, () => Response.json({ error: { code: 190, message: `mock-token ${media}` } }, { status: 400 }));
  await assert.rejects(getStoryAccount(), (error: unknown) => {
    assert.ok(error instanceof StoryGraphError);
    assert.equal(error.code, 190);
    assert.match(error.message, /Reconnect/);
    assert.doesNotMatch(String(error), /mock-token|private-test-signature/);
    return true;
  });
});

test('limits request time and never replays an ambiguous publish or leaks error details', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const requests = mockGraph(t, () => { throw new Error(`mock-token ${media}`); });
  await assert.rejects(publishTaggedStory(account.id, '67890'), (error: unknown) => {
    assert.ok(error instanceof StoryGraphError);
    assert.doesNotMatch(String(error), /mock-token|private-test-signature/);
    return true;
  });
  assert.equal(requests.length, 1);
  assert.equal(timeout.mock.calls.length, 1);
  assert.ok(timeout.mock.calls[0].arguments[0] < 9_000);
});
