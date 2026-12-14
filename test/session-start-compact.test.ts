// Exercise the actual hook against its own schema. No facts, prompts or injections are written to public.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const schema = `memhub_brief_test_${process.pid}`;
process.env.MEMHUB_PG_SCHEMA = schema;
delete process.env.MEMORY_HUB_INTERNAL;
delete process.env.MEMHUB_ANTHROPIC_ONLY;
const { connect, ROOT } = await import('../src/db.ts');
const { normProject, store } = await import('../src/importer.ts');
const db = connect('rw'), project = normProject(ROOT);

before(async () => {
  await db.query(`CREATE SCHEMA ${schema}`);
  assert.equal((await db.query('SELECT current_schema() s')).rows[0].s, schema);
  await db.query(readFileSync(join(ROOT, 'sql/schema.sql'), 'utf8'));
  await db.query(`GRANT USAGE ON SCHEMA ${schema} TO memhub_ro; GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO memhub_ro`);
  const ro = connect('ro');
  try {
    assert.equal((await ro.query('SELECT current_schema() s')).rows[0].s, schema);
    assert.equal((await ro.query('SELECT count(*)::int n FROM injections')).rows[0].n, 0);
  } finally { await ro.end(); }
});

after(async () => {
  await db.query(`DROP SCHEMA ${schema} CASCADE`);
  await db.end();
});

function start(session_id: string) {
  const result = spawnSync(process.execPath, [join(ROOT, 'src/session-start.ts')], {
    encoding: 'utf8', input: JSON.stringify({ session_id, cwd: ROOT, source: 'startup' }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout, 'hook returned no context');
  return JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string;
}

test('an imported prompt without a timestamp cannot drop the whole brief or invent a date', async () => {
  await store(db, { tool: 'codex', path: 'undated.jsonl', kind: 'main', sessionId: 'undated', project, size: 1, mtimeMs: 1,
    sha256: 'undated', label: 'brief', replace: true }, [{ uuid: 'undated', parentUuid: null, seq: 0, role: 'user', ts: '', text: 'ข้อความไม่มีวัน' }]);
  assert.equal((await db.query("SELECT ts FROM turns WHERE uuid = 'undated'")).rows[0].ts, null);
  const ctx = start('no-date');
  assert.deepEqual((await db.query("SELECT ids FROM injections WHERE session = 'no-date'")).rows[0].ids, ['session:undated']);
  assert.match(ctx, /^- ข้อความไม่มีวัน$/m);
  await db.query("INSERT INTO state (k,v) VALUES ('dream:session:undated','true')");
});

test('busy project keeps the top rule, warnings, preference, decision, handoff and latest work in one compact brief', async () => {
  const notes = [
    ...Array.from({ length: 37 }, (_, i) => [`F${String(i).padStart(8, '0')}`, 'rule', `ข้อ ${i} ${'อ่านเงื่อนไขให้ครบ '.repeat(12)}ห้ามเปลี่ยนระบบจริง`]),
    ['Fa0000001', 'preference', 'ชอบคำตอบตรงประเด็น '.repeat(20)],
    ['Fb0000001', 'decision', 'เก็บข้อมูลใน PostgreSQL '.repeat(20)],
    ['Sc0000001', 'card', '# ตรวจการค้นข้ามเครื่อง\n\n' + 'สรุปงานล่าสุด '.repeat(20)],
  ];
  await db.query(`WITH input AS (
      SELECT x->>0 fid, x->>1 kind, x->>2 body FROM jsonb_array_elements($1) x
    ), src AS (
      INSERT INTO sources (tool, path, kind, session_id, project, size, mtime_ms, sha256, hide_as)
      SELECT 'obsidian', fid, 'note', fid, $2, 1, 1, fid, CASE WHEN fid = 'F00000000' THEN 'google' END FROM input
      RETURNING id, session_id
    ), turns_in AS (
      INSERT INTO turns (uuid, source_id, seq, session_id, role, text_redacted)
      SELECT fid, id, 0, fid, 'note', '# ' || fid || chr(10) || body FROM src JOIN input ON fid = session_id
    )
    INSERT INTO facts (source_id, fid, kind, project, valid_at, created_at, source_uuids, md5, pinned)
    SELECT id, fid, kind, $2, now(), now(), ARRAY[fid], fid, fid = 'F00000002' FROM src JOIN input ON fid = session_id`,
    [JSON.stringify(notes), project]);
  await db.query(`INSERT INTO state (k, v) VALUES ('mute:F00000001', 'true'), ('stale:F00000002', '{"paths":["missing.ts"]}')`);
  const ts = new Date(Date.now() - 3600e3).toISOString();
  await store(db, { tool: 'codex', path: 'brief.jsonl', kind: 'main', sessionId: 'recent', project, size: 1, mtimeMs: 1,
    sha256: 'recent', label: 'brief', replace: true }, [{ uuid: 'recent', parentUuid: null, seq: 0, role: 'user', ts, text: 'ตรวจตัวกรองล่าสุด' }]);
  assert.equal((await db.query('SELECT count(*)::int n FROM facts')).rows[0].n, notes.length);
  const ctx = start('busy');
  const { ids, chars } = (await db.query("SELECT ids, chars FROM injections WHERE session = 'busy'")).rows[0];
  assert.equal(chars, ctx.length);
  assert.ok(chars <= 1450, `${chars} chars`);
  assert.match(ctx, /memory_get\(id\)/);
  assert.match(ctx, /\[F00000002\].*ห้ามเปลี่ยนระบบจริง.*STALE/);
  assert.doesNotMatch(ctx, /F0000000[01]/);
  assert.match(ctx, /ล่าสุด codex ทำงานนี้/);
  assert.match(ctx, /ตรวจตัวกรองล่าสุด/);
  assert.equal(ids[0], 'F00000002');
  assert.deepEqual(ids.slice(-4), ['Fa0000001', 'Fb0000001', 'Sc0000001', 'session:recent']);
  assert.match(ctx, new RegExp(`อีก ${35 - (ids.length - 4)} ข้อ \\(memory_search\\)`));
});
