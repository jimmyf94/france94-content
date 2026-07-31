import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveAssetDrainStopReason } from './run-auto-ingest-tick.js';

const remainingWork = {
  new: 1,
  analyzed: 0,
  move_retry: 0,
  geocode: 0,
};

test('resolveAssetDrainStopReason stops when all asset work is drained', () => {
  assert.equal(
    resolveAssetDrainStopReason({
      remaining: { new: 0, analyzed: 0, move_retry: 0, geocode: 0 },
      madeProgress: false,
      passes: 0,
      maxPasses: 20,
      elapsedMs: 0,
      maxRuntimeMs: 1000,
    }),
    'drained',
  );
});

test('resolveAssetDrainStopReason stops at runtime cap before pass cap', () => {
  assert.equal(
    resolveAssetDrainStopReason({
      remaining: remainingWork,
      madeProgress: true,
      passes: 20,
      maxPasses: 20,
      elapsedMs: 1000,
      maxRuntimeMs: 1000,
    }),
    'max_runtime',
  );
});

test('resolveAssetDrainStopReason stops when no pass made progress', () => {
  assert.equal(
    resolveAssetDrainStopReason({
      remaining: remainingWork,
      madeProgress: false,
      passes: 1,
      maxPasses: 20,
      elapsedMs: 100,
      maxRuntimeMs: 1000,
    }),
    'no_progress',
  );
});

test('resolveAssetDrainStopReason continues when work remains and progress was made', () => {
  assert.equal(
    resolveAssetDrainStopReason({
      remaining: remainingWork,
      madeProgress: true,
      passes: 1,
      maxPasses: 20,
      elapsedMs: 100,
      maxRuntimeMs: 1000,
    }),
    null,
  );
});
