import test from 'node:test';
import assert from 'node:assert/strict';
import { usageSnapshot } from './gemini-client.js';
import { estimateLlmCostUsd } from './model-routes.js';

test('Gemini counts generated and thinking tokens once', () => {
  assert.equal(usageSnapshot({ candidatesTokenCount: 1167, thoughtsTokenCount: 323 }).outputTokenCount, 1490);
  assert.equal(usageSnapshot({ candidatesTokenCount: 238 }).outputTokenCount, 238);
  assert.equal(usageSnapshot(undefined).outputTokenCount, null);
});

test('Gemini price estimates use the day of the API call', () => {
  const tokens = 1_000_000;
  assert.equal(estimateLlmCostUsd('gemini-3.8-flash', tokens, tokens, Date.parse('2026-12-31')), 4.5);
  assert.equal(estimateLlmCostUsd('gemini-3.8-flash', tokens, tokens, Date.parse('2027-01-01')), 9);
  assert.equal(estimateLlmCostUsd('gemini-3.5-flash-lite', tokens, tokens), 2.8);
  assert.equal(estimateLlmCostUsd('unsupported', tokens, tokens), null);
});
