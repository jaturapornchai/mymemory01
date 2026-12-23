import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ARCHIVE_ROOT, enabledTools, toolFor, TOOLS } from '../src/importer.ts';
import { privateOk } from '../src/guard.ts';

process.env.MEMHUB_PRIVATE_SOURCES = '0';

test('disabled Google sources stay out of sync and index without falling back to Claude', () => {
  const names = enabledTools().map(t => t.tool);
  assert.deepEqual(names, TOOLS.map(t => t.tool).filter(t => !['google', 'google-timeline'].includes(t)));
  assert.equal(toolFor(join(ARCHIVE_ROOT, 'google', 'docs', 'id.json'))?.tool, 'google');
  assert.equal(toolFor(join(ARCHIVE_ROOT, 'google-timeline', 'timeline.json'))?.tool, 'google-timeline');
  assert.equal(privateOk('claude-code'), false);
});

test('disabled Google status and worker return before accessing credentials', () => {
  const status = spawnSync(process.execPath, ['src/cli.ts', 'google', 'status', '--dry'], { encoding: 'utf8' });
  assert.equal(status.status, 0);
  assert.match(status.stdout, /^ปิด Google Sync/);
  assert.doesNotMatch(status.stdout, /credentials|client_secret|token/);
  const worker = spawnSync(process.execPath, ['src/tools/google.ts', 'sync'], { encoding: 'utf8' });
  assert.equal(worker.status, 0);
  assert.deepEqual(JSON.parse(worker.stdout), { skipped: 'Google Sync disabled' });
});
