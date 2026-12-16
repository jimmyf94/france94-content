import test from 'node:test';
import assert from 'node:assert/strict';
import { isIngestOverdue } from './pipeline-run-client';

test('overdue checks follow idle activity even if the last worker ran many hours ago', () => {
  const pipeline = {
    auto_ingest_enabled: true, auto_ingest_interval_minutes: 720, last_run_status: 'ok',
    last_run_finished_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  };
  const later = Date.parse('2026-12-01T15:00:00Z');
  assert.equal(isIngestOverdue(pipeline, Date.parse('2026-12-01T01:30:00Z')), false);
  assert.equal(isIngestOverdue(pipeline, Date.parse('2026-12-01T01:31:00Z')), true);
  assert.equal(isIngestOverdue(pipeline, later), true);
  assert.equal(isIngestOverdue({...pipeline, updated_at:'2026-12-01T14:35:00Z'}, later), false);
  assert.equal(isIngestOverdue({...pipeline, last_run_status:'running'}, later), false);
  assert.equal(isIngestOverdue({...pipeline, auto_ingest_enabled:false}, later), false);
});
