import assert from 'node:assert/strict';
import test from 'node:test';

import { isAutomaticGithubEvent, resolveAssetDrainStopReason, shouldSkipIntervalGate } from './run-auto-ingest-tick.js';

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

test('new media bypasses the retry interval on automatic triggers', () => {
  const settings = {
    auto_ingest_enabled: true, auto_pause_threshold: 10, auto_ingest_interval_minutes: 720,
    last_run_finished_at: new Date().toISOString(), last_run_summary: null,
  };
  for (const event of ['push', 'schedule']) {
    const automatic = isAutomaticGithubEvent(event);
    assert.equal(automatic, true);
    assert.equal(shouldSkipIntervalGate(settings, automatic, 'new_media'), false);
    assert.equal(shouldSkipIntervalGate(settings, automatic, 'retry'), true);
  }
  for (const trigger of ['new_media', 'resume', 'retry']) {
    assert.equal(isAutomaticGithubEvent('workflow_dispatch', trigger), true);
  }
  assert.equal(isAutomaticGithubEvent('workflow_dispatch', ''), false);
});

test('a capped run can continue on the next tick without waiting a whole interval', () => {
  const settings = {
    auto_ingest_enabled: true, auto_pause_threshold: 10, auto_ingest_interval_minutes: 720,
    last_run_finished_at: new Date().toISOString(), last_run_summary: null,
  };
  assert.equal(shouldSkipIntervalGate(settings, true), true);
  assert.equal(shouldSkipIntervalGate(settings, false), false);
  for (const reason of ['max_runtime', 'max_passes'] as const) {
    assert.equal(shouldSkipIntervalGate({ ...settings, last_run_summary: {asset_stop_reason: reason} }, true), false);
  }
  assert.equal(shouldSkipIntervalGate({ ...settings, last_run_summary: {asset_stop_reason: 'drained'} }, true), true);
});
