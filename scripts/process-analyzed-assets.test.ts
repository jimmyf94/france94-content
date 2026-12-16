import assert from 'node:assert/strict';
import test from 'node:test';

import { isMoveRetryAsset, type ProcessableAsset } from './process-analyzed-assets.js';

function makeAsset(overrides: Partial<ProcessableAsset> = {}): ProcessableAsset {
  return {
    id: 'asset-1',
    drive_file_id: 'drive-1',
    media_type: 'video',
    file_size: 10000,
    duration_seconds: 10,
    drive_parent_folder_id: 'inbox',
    original_filename: 'clip.mov',
    current_filename: 'clip.mov',
    file_extension: 'mov',
    capture_time: null,
    drive_created_time: null,
    imported_at: null,
    suggested_filename_core: null,
    semantic_summary: null,
    suggested_title: null,
    activity: null,
    content_lane: null,
    quality_score: null,
    geo_locality: null,
    geo_admin_region: null,
    geo_label: null,
    geo_raw: null,
    metadata_raw: null,
    postal_code: null,
    final_filename: 'final.mov',
    rename_status: 'success',
    move_status: 'failed',
    status: 'error',
    ...overrides,
  };
}

test('isMoveRetryAsset accepts the narrow move-only retry state', () => {
  assert.equal(isMoveRetryAsset(makeAsset()), true);
});

test('isMoveRetryAsset rejects error rows without a final filename', () => {
  assert.equal(isMoveRetryAsset(makeAsset({ final_filename: null })), false);
});

test('isMoveRetryAsset rejects analyzed rows', () => {
  assert.equal(isMoveRetryAsset(makeAsset({ status: 'analyzed' })), false);
});
