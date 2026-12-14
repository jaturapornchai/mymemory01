import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('audit leaves pending proposals and their targets alone unless individually resolved', async () => {
  const schema = `memhub_audit_test_${process.pid}`;
  const tmp = mkdtempSync(join(tmpdir(), 'memhub-audit-'));
  Object.assign(process.env, { MEMHUB_PG_SCHEMA: schema, MEMHUB_MEMORY_VAULT: join(tmp, 'vault'),
    MEMHUB_VAULTS: '', MEMHUB_NO_REINDEX: '1', MEMORY_HUB_INTERNAL: '1' });
  const { connect, ROOT } = await import('../src/db.ts');
  const { writeNote } = await import('../src/notes.ts');
  const db = connect('rw');
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    assert.equal((await db.query('SELECT current_schema() s')).rows[0].s, schema);
    await db.query(readFileSync(join(ROOT, 'sql', 'schema.sql'), 'utf8'));
    const dryRun = () => execFileSync(process.execPath, [join(ROOT, 'scripts', 'audit-all-projects.ts'), '--dry-run'], { encoding: 'utf8' });
    const target = 'F00000001', pending = 'F00000002', retire = 'F00000003';
    const put = (id: string, text: string, extra: Record<string, string>) => writeNote(`facts/demo/${id}.md`, {
      memhub: 'fact', id, kind: 'fact', project: 'd:/demo', status: 'pending', review_target: target,
      valid_at: '2026-10-02T00:00:00Z', ...extra,
    }, text + '\n');
    put(target, 'ใช้ระบบเดิม', { status: 'active', review_target: '', kind: 'rule', run: 'r1' });
    put(pending, 'ใช้ระบบใหม่', {});
    put(retire, 'เสนอเลิกใช้ระบบเดิม', { review_op: 'retire' });
    const report = dryRun();
    assert.match(report, /3 fact notes, 0 notes to update/);
    assert.match(report, /Pending kept for review: 2/);
    // A generic replacement cannot use a pending proposal, even when its review target is listed.
    await db.query('INSERT INTO state (k, v) VALUES ($1, $2)', ['audit:config', {
      explicitSupersedes: { [target]: pending, [pending]: target }, supersedePendingTo: { [pending]: 'F00000099' },
    }]);
    assert.match(dryRun(), /3 fact notes, 0 notes to update/);
    await db.query('UPDATE state SET v = $1 WHERE k = $2', [{
      activateKeepTarget: [pending], supersedePendingTo: { [retire]: target },
    }, 'audit:config']);
    const resolved = dryRun();
    assert.match(resolved, /Pending kept for review: 0/);
    assert.match(resolved, /3 fact notes, 2 notes to update/);
    assert.match(resolved, /pending->active\(keep F00000001\)/);
    assert.match(resolved, /pending->superseded_by:F00000001/);
  } finally {
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.end();
    rmSync(tmp, { recursive: true, force: true });
  }
});
