// accuracy.ts end to end (ลุงจืด 2026-10-18): conflict / stale / identity / alias flags, memory_save near-duplicate gate,
// user_quote, conflict at save, the "X อยู่ไหน" locations line, Claude's per-project memory import. Scratch schema + temp vault.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const tmp = mkdtempSync(join(tmpdir(), 'memhub-acc-'));
// TEMP may be inside a checkout. Model each fixture as its own repo, not the parent checkout.
const roots = ['', 'relmain', 'relother', 'proj-alpha', 'proj-kms', 'googleads', 'bcaiwebsite'].map(d => join(tmp, d));
for (const root of roots) mkdirSync(join(root, '.git'), { recursive: true });
process.env.MEMHUB_PROJECT_ROOTS = roots.join(',');
const SCHEMA = `memhub_acc_test_${process.pid}`;
const ENV: Record<string, string> = { ...(process.env as Record<string, string>), MEMHUB_PG_SCHEMA: SCHEMA, MEMHUB_RERANK_URL: '', MEMHUB_MEMORY_VAULT: join(tmp, 'vault'),
  MEMHUB_VAULTS: '', MEMHUB_NO_REINDEX: '1', MEMHUB_LIVE_DIR: join(tmp, 'live') };
for (const k of ['MEMORY_HUB_INTERNAL', 'MEMHUB_ANTHROPIC_ONLY', 'MEMHUB_PRIVATE_SOURCES', 'ANTHROPIC_BASE_URL']) delete ENV[k];
Object.assign(process.env, ENV);
const { connect, ROOT } = await import('../src/db.ts');
const { normProject } = await import('../src/importer.ts');
const { md5, noteFid, parseNote, renderNote, saveNote, sha, writeNote, MEMORY_VAULT } = await import('../src/notes.ts');
const { indexVault } = await import('../src/obsidian.ts');
const { accuracyFlags, conflictPairs, missingPaths, polarity, saveFlags, userSaid } = await import('../src/accuracy.ts');
const { importClaudeMemory, parseMemory } = await import('../src/claude-memory.ts');

const db = connect('rw');
const PROJECT = normProject(ROOT);
const guard = async () => assert.equal((await db.query('SELECT current_schema() s')).rows[0].s, SCHEMA, 'scratch schema missing: refusing to write to public');
const index = async () => { await guard(); await indexVault(db, MEMORY_VAULT); };
const status = async (fid: string) => (await db.query(`SELECT s.status, f.superseded_by FROM facts f JOIN sources s ON s.id = f.source_id WHERE f.fid = $1`, [fid])).rows[0];

async function mcp() {
  const client = new Client({ name: 'claude-code', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, 'src', 'mcp.ts')], env: ENV, cwd: ROOT, stderr: 'ignore' }));
  const call = async (tool: string, args: Record<string, unknown>) =>
    ((await client.callTool({ name: tool, arguments: args })) as { content: { text: string }[] }).content[0].text;
  return { call, close: () => client.close() };
}
function sessionStart(): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [join(ROOT, 'src', 'session-start.ts')], { env: ENV, cwd: ROOT });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', () => resolve(out ? JSON.parse(out).hookSpecificOutput.additionalContext : ''));
    p.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's-acc', cwd: ROOT }));
  });
}
/** A dream-written rule (AI-owned, kind rule = his for the review path). */
function dreamRule(fid: string, body: string) {
  const at = new Date(Date.now() - 86400e3).toISOString();
  writeNote(`facts/demo/${fid} rule.md`, { memhub: 'fact', id: fid, kind: 'rule', scope: 'project', project: PROJECT, status: 'active', valid_at: at, created_at: at,
    source_uuids: ['u-' + fid], run: 'r1', md5: md5(body) }, body);
}

const ID_TEXT = 'acctest: โปรเจกต์ D:\\memoryhub (ระบบทดสอบ acctestsys) ไม่เกี่ยวข้องกับ BC Account โดยสิ้นเชิง อ้างอิง D:\\sml เท่านั้น';
const WRONG = 'Fd0d0d0d0';
let ID = '';
let c: Awaited<ReturnType<typeof mcp>>;
before(async () => {
  await db.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
  await guard();
  await db.query(readFileSync(join(ROOT, 'sql', 'schema.sql'), 'utf8'));
  await db.query(`GRANT USAGE ON SCHEMA ${SCHEMA} TO memhub_ro; GRANT SELECT ON ALL TABLES IN SCHEMA ${SCHEMA} TO memhub_ro`);
  ID = noteFid(ID_TEXT);
  saveNote(ID_TEXT, { global: true, kind: 'rule' });
  dreamRule(WRONG, 'POS acctestpos ต้อง sync ข้อมูลกับ BC AI Account ทุกคืน\n');
  saveNote('acctestloc: ต้นแบบ POS อยู่ที่ C:\\temp\\acctestcashier (clone จาก GitHub)', { project: PROJECT });
  await index();
  const tomorrow = new Date(Date.now() + 86400e3).toISOString().slice(0, 10); // every fixture is "before the rename"
  await db.query(`INSERT INTO state (k, v) VALUES ($1, $2)`, [`identity:${PROJECT}`,
    { fid: ID, aliases: [{ old: 'BC AI Account', new: 'SML AI Account', since: tomorrow, match: 'bc\\s*ai' }] }]);
  await saveFlags(db, await accuracyFlags(db, [])); // the nightly lint --fix
  mkdirSync(join(tmp, 'live', 'p'), { recursive: true });
  writeFileSync(join(tmp, 'live', 'p', 's.jsonl'), JSON.stringify({ type: 'user', message: { role: 'user', content: 'acctest: PROJECT นี้ไม่เกี่ยวกับ BC นะ' } }) + '\n');
  c = await mcp();
});
after(async () => {
  await c?.close();
  await db.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await db.end();
  rmSync(tmp, { recursive: true, force: true });
});

test('polarity: negation cues, "ทุกอย่าง" is not one, history clauses are skipped; conflictPairs needs a rule side', () => {
  assert.equal(polarity('POS sync ข้อมูลกับ BC AI Account').get('bc'), 'pos');
  assert.equal(polarity('โปรเจกต์นี้ไม่เกี่ยวข้องกับ BC Account').get('bc'), 'neg');
  assert.equal(polarity('ทุกอย่าง ใช้ Docker').get('docker'), 'pos');
  assert.equal(polarity('เปลี่ยนชื่อจาก BC AI เป็น SML AI').has('bc'), false);
  assert.equal(polarity("แม้ลุงจืดพูดว่า 'BC Ai Account/POS' ใน session นี้ ก็หมายถึงระบบใน repo นี้").has('bc'), false, 'what he calls it, not a claim');
  const a = { fid: 'Fa', project: 'd:/x1x1', kind: 'rule', text: 'x1x1 ไม่ใช้ Redis' }, b = { fid: 'Fb', project: 'd:/x1x1', kind: 'fact', text: 'cache ใช้ Redis' };
  assert.deepEqual(conflictPairs([a, b]).map((p) => p.name), ['redis']);
  assert.deepEqual(conflictPairs([{ ...a, kind: 'fact' }, b]), [], 'two plain facts: no flag');
  assert.deepEqual(conflictPairs([a, { ...b, project: 'd:/other' }]), [], 'another project');
});

test('conflicts require the same service, version and actual assertion', () => {
  const conflicts = (a: string, b: string) => conflictPairs([
    { fid: 'Fa', project: 'd:/probe', kind: 'rule', text: a },
    { fid: 'Fb', project: 'd:/probe', kind: 'decision', text: b },
  ]).length;
  assert.equal(conflicts('ไม่ใช้ Ollama แล้ว', 'Ollama Cloud และ DeepSeek ยังเลือกได้'), 0);
  assert.equal(conflicts('ไม่ใช้ Ollama แล้ว', 'PC has no Ollama (never reinstall)'), 0);
  assert.equal(conflicts('ไม่ได้ใช้ Ollama แล้ว', 'Ollama app now autostarts'), 1);
  assert.equal(conflicts('ไม่เกี่ยวกับ BC 5.5', 'เอกสาร BC Ai Account'), 0);
  assert.equal(conflicts('ไม่เกี่ยวกับ BC 5.5', 'ตรวจตาม BC 5.5'), 1);
  assert.equal(conflicts('ห้าม deploy Production', 'Production ไม่ได้แตะ'), 0);
  assert.equal(conflicts('ห้าม deploy Production', 'ให้ Deploy ขึ้นเว็บ Production'), 1);
  assert.equal(conflicts('ไม่พึ่ง Spot', 'สถิติ Spot 15m'), 0);
  assert.equal(conflicts('ไม่ใช้ Redis', 'cache ใช้ Redis 7.2'), 1);
  assert.equal(conflicts('เลิกใช้ EngineX', 'ใช้ได้จริงคือ EngineX 2.0 และ EngineX 2.0 Fast'), 0);
  assert.equal(conflicts('ห้าม deploy ขึ้น DataHost', 'DataHost (prod) — ต้องรอคำสั่ง explicit'), 0);
  assert.equal(conflicts('ห้าม deploy ขึ้น DataHost', 'deploy ขึ้น DataHost ได้ทันที'), 1);
  assert.equal(conflicts('ไม่ใช้ Redis Cloud', 'cache ใช้ Redis Cloud'), 1);
  assert.equal(conflicts('ใช้ Claude แทน Ollama Cloud', 'ตอนนี้ใช้ Ollama Cloud'), 1);
  const hourly = 'ทำทุก 1 ชม. (นาทีที่ :10) auto deploy';
  assert.equal(conflicts(hourly, 'รอบ :10 ทุกชั่วโมง ห้ามรัน `./deploy.sh`'), 1);
  assert.equal(conflicts(hourly, 'รายชั่วโมง นาที :12 ห้ามรัน `./deploy.sh`'), 0);
  assert.equal(conflicts(hourly, 'รอบ :10 ทุกชั่วโมง ห้ามแก้ deploy.sh'), 0);
  assert.equal(conflicts(hourly, 'เคยห้ามรัน deploy.sh ทุกชั่วโมง'), 0);
  const ended = 'ส่วนที่ให้ปรับและ deploy อัตโนมัติทุก 1 ชม. ยกเลิกแล้ว';
  assert.equal(conflicts(ended, 'รอบ :10 ทุกชั่วโมง ห้ามรัน `./deploy.sh`'), 0); // both say no
  assert.equal(conflicts(ended, hourly), 1);
  assert.equal(conflicts('deploy อัตโนมัติทุก 1 ชม. ห้ามยกเลิกแล้วลืม', 'รอบ :10 ทุกชั่วโมง ห้ามรัน `./deploy.sh`'), 1);
  const runner = 'dream กำหนด MEMHUB_DREAM_RUNNER=claude เปลี่ยนจาก ollama เป็น claude แล้ว';
  assert.equal(conflicts(runner, 'nightly (Ollama cloud since 2026-11-24)'), 1);
  assert.equal(conflicts(runner, 'dream (ตอนนี้ใช้ Ollama Cloud)'), 1);
  assert.equal(conflicts(runner, 'ไม่ใช้ Ollama แล้ว'), 0);
});

test('missingPaths: an absolute path gone, a relative one under the project root gone; existing ones and URLs pass', () => {
  mkdirSync(join(tmp, 'docs'), { recursive: true });
  writeFileSync(join(tmp, 'docs', 'a.md'), '');
  const got = missingPaths(`see docs/a.md, docs/gone.md, ${tmp}\\docs, C:\\acctest-nope\\x.txt and https://x.io/docs/b.md`, normProject(tmp));
  assert.ok(got.some((p) => p.includes('gone.md')), String(got));
  assert.ok(got.some((p) => p.includes('acctest-nope')), String(got));
  assert.ok(!got.some((p) => /a\.md|x\.io|docs$/.test(p)), String(got));
  writeFileSync(join(tmp, 'docs', 'x.spec.ts'), ''); // a dotted name was cut to docs/x.spec and flagged STALE
  assert.deepEqual(missingPaths('docs/x.spec.ts and docs/gone.spec.ts', normProject(tmp)), ['docs/gone.spec.ts']);
  writeFileSync(join(tmp, 'docs', 'x.exe.bak-1-r2'), ''); // was cut at '-' to docs/x.exe.bak and flagged
  assert.deepEqual(missingPaths('backup docs/x.exe.bak-1-r2', normProject(tmp)), []);
});

test('missingPaths: a relative path that lives in a related project (cross-project fact) is not STALE', () => {
  const main = join(tmp, 'relmain'), other = join(tmp, 'relother');
  mkdirSync(join(main, 'src'), { recursive: true });
  mkdirSync(join(other, 'src'), { recursive: true });
  mkdirSync(join(other, 'backend'), { recursive: true });
  writeFileSync(join(other, 'src', 'mcp.ts'), '');
  const text = 'see src/mcp.ts and src/gone.ts, the `backend/` folder';
  assert.deepEqual(missingPaths(text, normProject(main)).sort(), ['backend/', 'src/gone.ts', 'src/mcp.ts']);
  assert.deepEqual(missingPaths(text, normProject(main), [normProject(other)]), ['src/gone.ts']);
});

test('missingPaths: ~/ is checked only when its first folder exists in this home (a WSL/server home like ~/wslonly is not ours)', () => {
  const home = join(tmp, 'home'), saved = { s: process.env.MEMHUB_PG_SCHEMA, u: process.env.USERPROFILE, h: process.env.HOME };
  mkdirSync(join(home, '.cfg'), { recursive: true });
  writeFileSync(join(home, '.cfg', 'a.json'), '');
  delete process.env.MEMHUB_PG_SCHEMA; // the hermetic test schema turns ~ expansion off
  process.env.USERPROFILE = process.env.HOME = home;
  try {
    const got = missingPaths('see ~/.cfg/a.json, ~/.cfg/gone.json and the WSL file ~/wslonly/hotfix/x.ts', normProject(tmp));
    assert.equal(got.length, 1, String(got));
    assert.ok(got[0].endsWith('gone.json'), String(got));
  } finally {
    process.env.MEMHUB_PG_SCHEMA = saved.s;
    if (saved.u === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.u;
    if (saved.h === undefined) delete process.env.HOME; else process.env.HOME = saved.h;
  }
});

test('missingPaths: an exe at the end of an existing absolute path with spaces is not STALE; a lone gone exe is', () => {
  const proj = join(tmp, 'exeproj'), bin = join(tmp, 'Prog Files', 'App 4', 'bin');
  mkdirSync(proj, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'MyApp4.exe'), '');
  assert.deepEqual(missingPaths(`run ${join(bin, 'MyApp4.exe')} --x, not GoneApp.exe`, normProject(proj)), ['GoneApp.exe']);
});

test('SessionStart shows references, not actionable instructions, for a disputed identity and rule', async () => {
  const lines = (await sessionStart()).split('\n');
  assert.match(lines[0], new RegExp('ตัวตนโปรเจกต์นี้ .*⚠CONFLICT.*' + WRONG));
  assert.doesNotMatch(lines[0], /acctest: โปรเจกต์/);
  assert.doesNotMatch(lines.join('\n'), /กฎกลางส่วน BC\/CHAMP/);
  const wrong = lines.find((l) => l.startsWith(`- [${WRONG}]`)) ?? '';
  assert.doesNotMatch(wrong, /acctestpos/, 'do not inject disputed instructions as rules');
  assert.match(wrong, new RegExp(`⚠CONFLICT ↔ \\[${ID}\\] \\(bc\\)`), wrong);
  assert.equal(lines.filter((l) => l.includes(ID)).length, 2, 'not repeated among the rules (line 1 + the conflict tag)');
});

test('SessionStart restores the identity and its boundary when the conflicting rule is retired', async () => {
  await guard();
  const setStatus = (s: string) => db.query('UPDATE sources SET status = $1 WHERE id = (SELECT source_id FROM facts WHERE fid = $2)', [s, WRONG]);
  await setStatus('superseded');
  try {
    const lines = (await sessionStart()).split('\n');
    assert.match(lines[0], /ตัวตนโปรเจกต์นี้ .*acctest: โปรเจกต์/);
    assert.match(lines[1], /^⚠ กฎกลางส่วน BC\/CHAMP .* ไม่ใช้กับ project นี้ — อ้างอิง D:\\sml แทน$/);
  } finally { await setStatus('active'); }
});

test('memory_search: an old name in the query puts the identity fact first; old hits get the alias note and the conflict pair', async () => {
  // his annotate already says what the alias note would: shown once, with his addition
  const tomorrow = new Date(Date.now() + 86400e3).toISOString().slice(0, 10);
  const turn = (await db.query(`SELECT c.turn_uuid FROM facts f JOIN chunks c ON c.source_id = f.source_id WHERE f.fid = $1 LIMIT 1`, [WRONG])).rows[0].turn_uuid;
  await db.query(`INSERT INTO state (k, v) VALUES ($1, $2)`, [`note:${turn}`, { text: `BC AI Account ในข้อความนี้ = SML AI Account (ชื่อเก่า ก่อนเปลี่ยนชื่อทั้ง repo ${tomorrow}); acctestnote` }]);
  const r = await c.call('memory_search', { query: 'acctestpos BC AI POS sync' });
  assert.equal(r.match(/หมายเหตุ: BC AI Account/g)?.length, 1, r);
  assert.match(r, /acctestnote/);
  assert.match(r, /^ตอนนี้ \d{4}-\d\d-\d\d \d\d:\d\d \(เวลาไทย\)\n\n/, 'line 1 = now, Thai time');
  assert.match(r.split('\n').find((l) => l.startsWith('[')) ?? '', new RegExp(`^\\[${ID}\\] `), r); // the first hit (after "embedder busy" if so)
  assert.match(r, new RegExp(`\\[${WRONG}\\][^\\n]*⚠CONFLICT ↔ \\[${ID}\\]`));
  assert.match(r, new RegExp(`⚠ ขัดกับ \\[${ID}\\] เรื่อง bc: acctest: โปรเจกต์`));
  assert.match(r, /หมายเหตุ: BC AI Account ในข้อความนี้ = SML AI Account \(ชื่อเก่า/);
});

test('memory_search "X อยู่ที่ไหน": the path tool calls / notes named comes first, not "ไม่รู้"', async () => {
  const r = await c.call('memory_search', { query: 'acctestcashier อยู่ที่ไหน' });
  assert.match(r.split('\n')[2], /^ตำแหน่ง "acctestcashier" .*: C:\\temp\\acctestcashier \(ไม่พบในเครื่องนี้แล้ว/, r);
  assert.doesNotMatch(r, /^ไม่รู้/m);
});

test('memory_save: wrong parameter name → the real names; a near-duplicate waits for confirm_new', async () => {
  assert.match(await c.call('memory_save', { text: 'x' }), /memory_save takes content \(the text to remember — not text/);
  const again = 'acctest: โปรเจกต์ D:\\memoryhub (ระบบทดสอบ acctestsys) ไม่เกี่ยวข้องกับ BC Account โดยสิ้นเชิง อ้างอิง D:\\sml เท่านั้นนะ';
  const r = await c.call('memory_save', { content: again, global: true });
  assert.match(r, new RegExp(`^ยังไม่บันทึก[^]*คล้าย \\[${ID}\\]`), r);
  await index();
  assert.equal(await status(noteFid(again)), undefined, 'not saved');
});

test('memory_save: a new fact that contradicts a current one is flagged CONFLICT at once, both ways', async () => {
  const t = 'acctestsync: POS ของ memoryhub ส่งยอดเข้า BC Account ทุกชั่วโมง';
  const r = await c.call('memory_save', { content: t, confirm_new: true });
  assert.match(r, new RegExp(`⚠ CONFLICT: ขัดกับ \\[${ID}\\] เรื่อง bc`), r);
  const st = (await db.query(`SELECT k, v FROM state WHERE k = ANY($1)`, [[`conflict:${noteFid(t)}`, `conflict:${ID}`]])).rows;
  assert.equal(st.length, 2);
  assert.ok(st.every((x) => x.v.with.includes(x.k === `conflict:${ID}` ? noteFid(t) : ID)));
  await index();
  await (await import('../src/dream.ts')).consolidate(db); // the nightly hubs: _review.md lists both pairs
  const review = readFileSync(join(MEMORY_VAULT, 'hubs', '_review.md'), 'utf8');
  assert.match(review, /## CONFLICT: ขัดกันเอง/);
  for (const o of [noteFid(t), WRONG]) assert.match(review, new RegExp(`- \\[\\[[^\\]]*(${ID}|${o})[^\\]]*\\]\\] ↔ \\[\\[[^\\]]*(${ID}|${o})[^\\]]*\\]\\] · bc`), review);
});

test('memory_save user_quote: his words not in his chat → review as before; found → his rule superseded now', async () => {
  const fixed = 'POS acctestpos ต้อง sync ข้อมูลกับ backend ของ repo นี้ทุกคืน';
  const no = await c.call('memory_save', { content: fixed, replaces: [WRONG], user_quote: 'ข้อความที่ลุงจืดไม่ได้พิมพ์ acctest' });
  assert.match(no, /user_quote: ไม่พบข้อความนี้/);
  assert.match(no, /pending/);
  const yes = await c.call('memory_save', { content: fixed, replaces: [WRONG], user_quote: 'PROJECT นี้ไม่เกี่ยวกับ BC นะ' });
  assert.match(yes, /user_quote ตรงกับที่ลุงจืดพิมพ์: มีผลทันที/, yes);
  assert.match(yes, new RegExp(`replaced \\(now OLD\\): \\[${WRONG}\\]`));
  await index();
  assert.deepEqual(await status(WRONG), { status: 'superseded', superseded_by: noteFid(fixed) });
  assert.equal((await status(noteFid(fixed))).status, 'active', 'its own pending copy activated');
  const dir = join(MEMORY_VAULT, 'facts', 'memoryhub'), file = readdirSync(dir).find((f) => f.startsWith(noteFid(fixed)))!;
  const fm = parseNote(readFileSync(join(dir, file), 'utf8')).fm;
  assert.equal(fm.user_quote, 'PROJECT นี้ไม่เกี่ยวกับ BC นะ');
});

test('user_quote: a URL the app turned into a markdown link still matches what the AI saw ("ให้ขึ้น www.x.com เลย")', async () => {
  const live = join(tmp, 'live-md'), dir = join(live, 'p');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 's.jsonl'), JSON.stringify({ type: 'user', message: { role: 'user', content: 'ตั้งกฏ ไม่ต้องขึ้น acctestfb ให้ขึ้น [www.acctest.com](https://www.acctest.com) เลย' } }) + '\n'
    + JSON.stringify({ type: 'user', message: { role: 'user', content: 'acctestplain ขึ้น www.acctest2.com เลย' } }) + '\n');
  assert.equal(await userSaid(db, 'ตั้งกฏ ไม่ต้องขึ้น acctestfb ให้ขึ้น www.acctest.com เลย', live), true, 'link in the chat, plain in the quote');
  assert.equal(await userSaid(db, 'acctestplain ขึ้น [www.acctest2.com](https://www.acctest2.com) เลย', live), true, 'plain in the chat, link in the quote');
  assert.equal(await userSaid(db, 'ไม่ต้องขึ้น acctestfb ให้ขึ้น www.other.com เลย', live), false);
  const src = (await db.query(`INSERT INTO sources (tool, path, kind, size, mtime_ms, sha256) VALUES ('claude', 'acctest-md.jsonl', 'main', 0, 0, '') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO turns (uuid, source_id, seq, session_id, role, text_redacted, ts) VALUES ('acctest-md', $1, 0, 's', 'user', $2, now())`,
    [src, 'ตั้งกฏ acctestdb ให้ขึ้น [www.acctest3.com](https://www.acctest3.com) เลย']);
  assert.equal(await userSaid(db, 'ตั้งกฏ acctestdb ให้ขึ้น www.acctest3.com เลย', join(tmp, 'none')), true, 'indexed turn with a link');
});

test('Claude memory import: new → fact of its project, unchanged → skipped, changed → supersedes, near-duplicate → skipped, deleted → superseded', async () => {
  const live = join(tmp, 'cm'), slug = tmp.replace(/[:\\/]/g, '-'), dir = join(live, slug, 'memory');
  mkdirSync(dir, { recursive: true });
  const proj = normProject(tmp);
  const mem = (body: string, type = 'feedback') => `---\nname: acctest-rule\ndescription: d\nmetadata:\n  node_type: memory\n  type: ${type}\n---\n\n${body}\n`;
  assert.deepEqual(parseMemory(mem('acctestmem body', 'user')), { title: 'acctest-rule', kind: 'preference', global: true, text: 'acctestmem body', modified: '' });
  writeFileSync(join(dir, 'a.md'), mem('acctestmem: ใช้ tab สองช่อง ในไฟล์ yaml ทุกไฟล์ของ repo'));
  writeFileSync(join(dir, 'MEMORY.md'), '- [a](a.md)\n');
  let r = await importClaudeMemory(db, { dir });
  assert.equal(r.saved.length, 0, 'dir = the memory folder itself: no slug folders under it');
  r = await importClaudeMemory(db, { dir: live });
  assert.deepEqual([r.saved.length, r.dup.length], [1, 0], JSON.stringify(r));
  const first = noteFid('acctestmem: ใช้ tab สองช่อง ในไฟล์ yaml ทุกไฟล์ของ repo');
  await index();
  assert.equal((await db.query(`SELECT kind, project FROM facts WHERE fid = $1`, [first])).rows[0]?.kind, 'feedback');
  assert.equal((await db.query(`SELECT project FROM facts WHERE fid = $1`, [first])).rows[0].project, proj);
  assert.equal((await importClaudeMemory(db, { dir: live })).saved.length, 0, 'unchanged');
  writeFileSync(join(dir, 'b.md'), mem('acctestmem: ใช้ tab สองช่อง ในไฟล์ yaml ทุกไฟล์ของ repo นะ'));
  writeFileSync(join(dir, 'a.md'), mem('acctestmem: ใช้ space สี่ช่อง ในไฟล์ yaml ทุกไฟล์ของ repo'));
  r = await importClaudeMemory(db, { dir: live });
  assert.equal(r.saved.length, 1, JSON.stringify(r));
  assert.match(r.dup.join(), new RegExp(`b\\.md ≈ \\[${first}\\]`), 'b repeats a (still current while this run reads it)');
  await index();
  const second = noteFid('acctestmem: ใช้ space สี่ช่อง ในไฟล์ yaml ทุกไฟล์ของ repo');
  assert.deepEqual(await status(first), { status: 'superseded', superseded_by: second });
  unlinkSync(join(dir, 'a.md'));
  assert.equal((await importClaudeMemory(db, { dir: live })).gone, 1);
  await index();
  assert.equal((await status(second)).status, 'superseded');
});

test('Claude memory import dates a fact by when Claude wrote it (metadata modified, else file mtime), not the import run', async () => {
  const live = join(tmp, 'cm2'), dir = join(live, tmp.replace(/[:\\/]/g, '-'), 'memory');
  mkdirSync(dir, { recursive: true });
  const mem = (body: string, extra = '') => `---\nname: acctest-dated\ndescription: d\nmetadata:\n  type: project\n${extra}---\n\n${body}\n`;
  writeFileSync(join(dir, 'm.md'), mem('acctestdated: zorbleq ย้ายไปเครื่อง qyxnode แล้ว', '  modified: 2026-10-09T05:00:00.000Z\n'));
  writeFileSync(join(dir, 't.md'), mem('acctestdated: flimbar ใช้คิว pruxq สำหรับงานกลางคืน'));
  utimesSync(join(dir, 't.md'), new Date('2026-10-03T05:00:00Z'), new Date('2026-10-03T05:00:00Z'));
  assert.equal((await importClaudeMemory(db, { dir: live })).saved.length, 2);
  await index();
  const at = async (text: string) => (await db.query(`SELECT valid_at::date::text d FROM facts WHERE fid = $1`, [noteFid(text)])).rows[0]?.d;
  assert.equal(await at('acctestdated: zorbleq ย้ายไปเครื่อง qyxnode แล้ว'), '2026-10-09');
  assert.equal(await at('acctestdated: flimbar ใช้คิว pruxq สำหรับงานกลางคืน'), '2026-10-03');
});

test('a CRLF text saves as a machine note (body_sha of the body parseNote returns), not as his edit', () => {
  const rel = saveNote('acctestcrlf: qorvane ใช้ cron\r\nบรรทัดสอง vexlo', { project: PROJECT, reindex: false });
  const raw = readFileSync(join(MEMORY_VAULT, rel), 'utf8'), { fm, body } = parseNote(raw);
  assert.ok(!raw.includes('\r'), 'no CR written');
  assert.equal(writeNote(rel, { importance: '7' }), 'written', 'still machine-owned');
  assert.equal(parseNote(readFileSync(join(MEMORY_VAULT, rel), 'utf8')).body, body);
  assert.ok(fm.body_sha);
});

test('backfill re-dates Claude memory facts imported with the run day, only valid_at/created_at, skipping gone/superseded/newer', async () => {
  const { backfillClaudeMemoryDates } = await import('../scripts/backfill-cmem-dates.ts');
  const live = join(tmp, 'cm3'), slug = tmp.replace(/[:\\/]/g, '-'), dir = join(live, slug, 'memory');
  mkdirSync(dir, { recursive: true });
  const mem = (body: string, extra = '') => `---\nname: acctest-bf\ndescription: d\nmetadata:\n  type: project\n${extra}---\n\n${body}\n`;
  const T = { mod: 'acctestbf: vonkle ใช้พอร์ต 7311', mtime: 'acctestbf: graspel รันบน qelbox', gone: 'acctestbf: trinmo เลิกใช้แล้ว',
    sup: 'acctestbf: plordex ย้ายไป zentra', newer: 'acctestbf: wubrik ใช้คิว moxa', crlf: 'acctestbf: snorvik ใช้ cron\r\nทุกคืน' };
  const day = (d: string) => new Date(`${d}T05:00:00Z`);
  writeFileSync(join(dir, 'bf-mod.md'), mem(T.mod, '  modified: 2026-10-09T05:00:00.000Z\n'));
  for (const [f, d] of [['mtime', '2026-10-03'], ['gone', '2026-10-04'], ['sup', '2026-10-05'], ['newer', '2026-10-25'], ['crlf', '2026-10-06']]) {
    writeFileSync(join(dir, `bf-${f}.md`), mem(T[f as keyof typeof T]));
    utimesSync(join(dir, `bf-${f}.md`), day(d), day(d));
  }
  assert.equal((await importClaudeMemory(db, { dir: live })).saved.length, 6);
  const rel = async (f: string) => (await db.query(`SELECT v->>'rel' r FROM state WHERE k = $1`, [`cmem:${slug}/bf-${f}.md`])).rows[0].r as string;
  const run = '2026-10-18T12:00:00.000Z'; // the pre-fix import stamped every note with its run time
  for (const f of Object.keys(T)) writeNote(await rel(f), { valid_at: run, created_at: run });
  writeNote(await rel('sup'), { status: 'superseded', superseded_by: 'Facctestbf0', expired_at: run, invalid_at: run });
  unlinkSync(join(dir, 'bf-gone.md'));
  // the old writeNote hashed a CRLF body as is → parseNote's body never matched body_sha → the note looked like his edit
  const crPath = join(MEMORY_VAULT, await rel('crlf')), crNote = parseNote(readFileSync(crPath, 'utf8')), cr = crNote.body.replace(/\n/g, '\r\n');
  writeFileSync(crPath, renderNote({ ...crNote.fm, body_sha: sha(cr) }, cr));
  await index();
  const at = async (f: keyof typeof T) => (await db.query(`SELECT valid_at::date::text v, created_at::date::text c FROM facts WHERE fid = $1`, [noteFid(T[f])])).rows[0];
  const before = readFileSync(join(MEMORY_VAULT, await rel('mod')), 'utf8');

  const dry = await backfillClaudeMemoryDates(db, { dir: live, dry: true });
  assert.deepEqual(dry.fixed.map((x) => x.key).filter((k) => k.includes('/bf-')).sort(), [`${slug}/bf-crlf.md`, `${slug}/bf-mod.md`, `${slug}/bf-mtime.md`]);
  assert.ok(dry.gone >= 1 && dry.superseded >= 1 && dry.notOlder >= 1, JSON.stringify(dry));
  assert.equal(readFileSync(join(MEMORY_VAULT, await rel('mod')), 'utf8'), before, 'dry run writes nothing');
  assert.deepEqual(await at('mod'), { v: '2026-10-18', c: '2026-10-18' });

  await backfillClaudeMemoryDates(db, { dir: live }); // writes the notes and indexes the vault itself
  assert.deepEqual(await at('mod'), { v: '2026-10-09', c: '2026-10-09' });
  assert.deepEqual(await at('mtime'), { v: '2026-10-03', c: '2026-10-03' });
  assert.deepEqual(await at('crlf'), { v: '2026-10-06', c: '2026-10-06' });
  assert.equal((await db.query(`SELECT edited FROM facts WHERE fid = $1`, [noteFid(T.crlf)])).rows[0].edited, false, 'CRLF note: machine-owned again');
  for (const f of ['gone', 'sup', 'newer'] as const) assert.deepEqual(await at(f), { v: '2026-10-18', c: '2026-10-18' }, f);
  const after = readFileSync(join(MEMORY_VAULT, await rel('mod')), 'utf8');
  const diff = (a: string, b: string) => a.split('\n').filter((l) => !b.split('\n').includes(l));
  assert.deepEqual(diff(after, before), ['valid_at: 2026-10-09T05:00:00.000Z', 'created_at: 2026-10-09T05:00:00.000Z']);
  assert.deepEqual(diff(before, after), [`valid_at: ${run}`, `created_at: ${run}`]);
  assert.equal((await backfillClaudeMemoryDates(db, { dir: live, dry: true })).fixed.filter((x) => x.key.includes('/bf-')).length, 0, 'second run: nothing left');
});

test('CONFLICT spans the project tree like search: parent ↔ sub-folder facts are compared, siblings and catch-alls are not', async () => {
  const r = (fid: string, project: string, text: string) => ({ fid, project, kind: 'rule', text });
  const neg = r('Fa', 'd:/x2x2', 'x2x2 ไม่ใช้ Redis'), pos = { fid: 'Fb', project: 'd:/x2x2/api', kind: 'fact', text: 'cache ใช้ Redis' };
  assert.deepEqual(conflictPairs([neg, pos]).map((p) => p.name), ['redis'], 'parent rule ↔ sub-folder fact');
  assert.deepEqual(conflictPairs([neg, { ...pos, project: 'd:/x2x2b' }]), [], 'a sibling sharing a prefix is another project');
  assert.deepEqual(conflictPairs([{ ...neg, project: 'c:/tmp' }, { ...pos, project: 'c:/tmp/api' }]), [], 'c:/tmp is a catch-all');
  assert.deepEqual(conflictPairs([{ ...neg, project: '', text: 'd:\\x2x2 ไม่ใช้ Redis' }, pos]).map((p) => p.name), ['redis'], 'a global fact about the parent');
  // memory_save from the parent project sees a current rule filed under its sub-folder
  saveNote('acctestsub ไม่ใช้ Kafka เด็ดขาด', { project: `${PROJECT}/acctestsub`, kind: 'rule' });
  await index();
  const saved = await c.call('memory_save', { content: 'acctestq: ส่ง event ผ่าน Kafka ทุกนาที', confirm_new: true });
  assert.match(saved, new RegExp(`⚠ CONFLICT: ขัดกับ \\[${noteFid('acctestsub ไม่ใช้ Kafka เด็ดขาด')}\\] เรื่อง kafka`), saved);
});

test('Antigravity live transcript userSaid, EOF line bounds, project resolver, and MCP synapse path', async () => {
  const { clearResolverCache, inferFactProject, resolveProjectInput } = await import('../src/projects.ts');
  const { extractTargets, hasOverrideProof } = await import('../src/accuracy.ts');
  const { hitProject } = await import('../src/search.ts');

  // 1) Global label never misattributed to memoryhub
  assert.equal(hitProject({ fid: 'F12345678', kind: 'rule', fact_project: null, project: 'obsidian/memory-hub', tool: 'obsidian' }), '');

  // 2) EOF line bounds check in missingPaths
  mkdirSync(join(tmp, 'src'), { recursive: true });
  writeFileSync(join(tmp, 'src', 'tiny.py'), 'a = 1\nb = 2\nc = 3\n');
  assert.deepEqual(missingPaths('see src/tiny.py:1-3', normProject(tmp)), []);
  const eofMiss = missingPaths('see src/tiny.py:10-25', normProject(tmp));
  assert.equal(eofMiss.length, 1);
  assert.match(eofMiss[0], /src\/tiny\.py:10-25 \(EOF=3\)/);

  // 3) Parameter / proof override extraction
  const tgs = extractTargets('ปรับ SHORT_MIN_VOL = 5_000_000 ใน market.py แทนที่ค่าเดิมหลัง backtest ไม่ผ่าน 0/16');
  assert.ok(tgs.consts.has('SHORT_MIN_VOL'));
  assert.ok(tgs.files.has('market.py'));
  assert.equal(hasOverrideProof('หลังรัน OOS backtest ไม่ผ่าน 0/16 จึงถอดออก'), true);

  // 4) Canonical project resolver + contrast reference handling
  const projA = join(tmp, 'proj-alpha').replace(/\\/g, '/').toLowerCase();
  const projKms = join(tmp, 'proj-kms').replace(/\\/g, '/').toLowerCase();
  mkdirSync(projA, { recursive: true });
  mkdirSync(projKms, { recursive: true });
  await db.query(`INSERT INTO state (k, v) VALUES ('project:aliases', $1::jsonb) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [
    { 'alpha-alias': projA },
  ]);
  clearResolverCache();
  const resolved = await resolveProjectInput(db, 'alpha-alias');
  assert.equal(resolved.canonical, projA);
  const inferred = await inferFactProject(
    db,
    `โปรเจกต์ alpha-alias พัฒนาต่อยอดโดยใช้ ${projKms} เป็น KMS เท่านั้น`,
    { cwdProject: PROJECT },
  );
  assert.equal(inferred.project, projA);
  assert.ok(!inferred.relatedProjects.includes(projKms), 'contrast/KMS path is not added as target or related project');

  // 5) Live Antigravity transcript.jsonl userSaid verification
  const agHome = join(tmp, 'ag-home');
  const agLogs = join(agHome, 'antigravity', 'brain', 'conv-test-1', '.system_generated', 'logs');
  mkdirSync(agLogs, { recursive: true });
  writeFileSync(
    join(agLogs, 'transcript.jsonl'),
    JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      status: 'DONE',
      content: '<USER_REQUEST>จำไว้ใน acctestag: ใช้พอร์ต 9123 เท่านั้น</USER_REQUEST><SYSTEM_MESSAGE>secret-system-only-text</SYSTEM_MESSAGE>',
    }) + '\n',
  );
  process.env.MEMHUB_ANTIGRAVITY_HOME = agHome;
  try {
    assert.equal(await userSaid(db, 'จำไว้ใน acctestag: ใช้พอร์ต 9123 เท่านั้น', join(tmp, 'empty-live')), true);
    assert.equal(await userSaid(db, 'secret-system-only-text', join(tmp, 'empty-live')), false, 'SYSTEM_MESSAGE stripped');
  } finally {
    delete process.env.MEMHUB_ANTIGRAVITY_HOME;
  }

  // 6) MCP memory_get to_id shortest synapse path
  const n1 = saveNote('acctestpath1: ตารางสินค้าใช้ [[uses_table::acctest_tbl_stock]]', { project: PROJECT, reindex: false });
  const n2 = saveNote('acctestpath2: โครงสร้างตารางหลัก', { title: 'acctest_tbl_stock', project: PROJECT, reindex: false });
  await index();
  await (await import('../src/obsidian.ts')).resolveLinks(db);
  const fid1 = noteFid('acctestpath1: ตารางสินค้าใช้ [[uses_table::acctest_tbl_stock]]');
  const fid2 = noteFid('acctestpath2: โครงสร้างตารางหลัก');
  const pathOut = await c.call('memory_get', { id: fid1, to_id: fid2 });
  assert.match(pathOut, /synapse path \(1 hop\):/);
  assert.match(pathOut, /──\[uses_table\]──▶/);
  assert.match(pathOut, /uses_table/, 'letter s in title must not be stripped as whitespace');
  assert.doesNotMatch(pathOut, /D:\s*#\s*F[0-9a-f]{8}/i, 'fact heading prefix stripped cleanly');

  // 7) polarity: conjunction glue ("ยกเลิกใช้ A และ B") + task/assistant-scoped clauses
  const pNegBoth = polarity('ยกเลิกใช้ MongoDB และ Kafka ทั้งหมด');
  assert.equal(pNegBoth.get('mongodb'), 'neg');
  assert.equal(pNegBoth.get('kafka'), 'neg');
  assert.equal(polarity('สำหรับงานสร้างตัวละคร และบอกว่าไม่เกี่ยวกับ Gemma').size, 0);
  assert.equal(polarity('ห้ามใช้ Claude เป็นผู้ช่วยใน Antigravity').size, 0);
  assert.equal(polarity('ห้าม Claude เปิด futures position ซ้ำ').size, 0);
  assert.equal(polarity('กฎ bccode: ห้าม rename field shopid (ฝังใน API path /shop/..., index, Kafka/PG/ClickHouse)').size, 0);
});

test('memory_save(replaces) & consolidate inherit rule/decision kind, close valid_until immediately, and clear review vs', async () => {
  const { consolidate } = await import('../src/dream.ts');
  const { clearResolverCache } = await import('../src/projects.ts');
  const projAds = join(tmp, 'googleads').replace(/\\/g, '/').toLowerCase();
  const projWeb = join(tmp, 'bcaiwebsite').replace(/\\/g, '/').toLowerCase();
  mkdirSync(projAds, { recursive: true });
  mkdirSync(projWeb, { recursive: true });
  await db.query(`INSERT INTO state (k, v) VALUES ('project:aliases', $1::jsonb) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [
    { 'alpha-alias': join(tmp, 'proj-alpha').replace(/\\/g, '/').toLowerCase(), 'bcaiwebsite-live': projWeb, [`${projWeb}-live`]: projWeb },
  ]);
  clearResolverCache();

  // Seed initial active rule in googleads (dated 2 days ago)
  const oldAt = '2026-10-25T01:00:00.000Z';
  const oldRuleBody = 'กฎงบโฆษณา Google Ads บัญชี SMLSoft (123-456-7890) งบรายวันไม่เกิน 100 บาท/วัน สำหรับแคมเปญ bcaccount โปรแกรมบัญชี POS';
  const oldFid = noteFid(oldRuleBody);
  writeNote(`facts/googleads/${oldFid} old-budget.md`, {
    memhub: 'fact', id: oldFid, kind: 'rule', scope: 'project', project: projAds, status: 'active',
    owner: 'user', importance: '8', valid_at: oldAt, created_at: oldAt, source_uuids: ['obs:' + oldFid], md5: md5(oldRuleBody),
  }, `# ${oldFid} กฎงบโฆษณา SMLSoft 100\n\n${oldRuleBody}\n`);
  // Seed a fact in bcaiwebsite referencing the same Google Ads account 123-456-7890 and analytics ID G-9A8B7C6D5E
  saveNote('เว็บ bcaccount.com เชื่อมบัญชี Google Ads 123-456-7890 และ GA4 G-9A8B7C6D5E', { project: projWeb, reindex: false });
  await index();
  clearResolverCache();

  // First save without matching user_quote -> pending (has review vs), omitting `kind`
  const newRuleBody = 'บัญชี Google Ads SMLSoft (123-456-7890) ปรับกฎเพิ่มงบเป็น 500 บาท/วัน (อนุมัติจากเพดานเดิม 100 บาท/วัน แยกแคมเปญ bcaccount โปรแกรมบัญชี และ POS)';
  const newFid = noteFid(newRuleBody);
  const pendReply = await c.call('memory_save', {
    content: newRuleBody, project: projAds, replaces: [oldFid], confirm_new: true, user_quote: 'คำที่ยังไม่ได้พิมพ์จริง',
  });
  assert.match(pendReply, /pending/);

  // User confirms in live chat -> memory_save(replaces:[oldFid]) WITHOUT specifying `kind`
  writeFileSync(join(tmp, 'live', 'p', 's.jsonl'),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'acctest: PROJECT นี้ไม่เกี่ยวกับ BC นะ' } }) + '\n'
    + JSON.stringify({ type: 'user', message: { role: 'user', content: 'อนุมัติปรับกฎเพิ่มงบเป็น 500 บาท/วัน บัญชี 123-456-7890' } }) + '\n');
  const okReply = await c.call('memory_save', {
    content: newRuleBody, project: projAds, replaces: [oldFid], confirm_new: true, user_quote: 'อนุมัติปรับกฎเพิ่มงบเป็น 500 บาท/วัน บัญชี 123-456-7890',
  });
  assert.match(okReply, new RegExp(`saved: facts/googleads/${newFid}`));
  assert.match(okReply, new RegExp(`replaced \\(now OLD\\): \\[${oldFid}\\]`));
  await index();

  const oldDb = (await db.query(`SELECT s.status, f.kind, f.invalid_at, f.review_target, f.superseded_by FROM facts f JOIN sources s ON s.id = f.source_id WHERE f.fid = $1`, [oldFid])).rows[0];
  const newDb = (await db.query(`SELECT s.status, f.kind, f.invalid_at, f.review_target, f.related_projects FROM facts f JOIN sources s ON s.id = f.source_id WHERE f.fid = $1`, [newFid])).rows[0];
  assert.equal(oldDb.status, 'superseded');
  assert.equal(oldDb.superseded_by, newFid);
  assert.ok(oldDb.invalid_at instanceof Date, 'superseded rule must close invalid_at immediately');
  assert.equal(oldDb.review_target, null);

  assert.equal(newDb.status, 'active');
  assert.equal(newDb.kind, 'rule', 'replacement without explicit kind must inherit kind="rule"');
  assert.equal(newDb.review_target, null, 'verified replacement must clear review_target');
  assert.ok(Array.isArray(newDb.related_projects) && newDb.related_projects.includes(projWeb), 'shared account 123-456-7890 links peer project');

  const oldGet = await c.call('memory_get', { id: oldFid });
  assert.doesNotMatch(oldGet, /→ present/, `superseded rule must not show "→ present":\n${oldGet}`);
  assert.match(oldGet, new RegExp(`valid: 2026-10-25 → \\d{4}-\\d\\d-\\d\\d · superseded by \\[${newFid}\\]`));
  const newGet = await c.call('memory_get', { id: newFid });
  assert.match(newGet, new RegExp(`^${newFid} rule active · valid:`, 'm'));
  assert.doesNotMatch(newGet, /review vs/, `active replacement must not show "review vs":\n${newGet}`);

  // Also test applyApprovals (consolidate) when a pending note (saved as fact) is approved in Obsidian against a decision
  const decOld = 'ตัดสินใจโครงสร้างแคมเปญ SMLSoft แยก 2 แคมเปญ';
  const decOldFid = noteFid(decOld);
  writeNote(`facts/googleads/${decOldFid} dec-old.md`, {
    memhub: 'fact', id: decOldFid, kind: 'decision', scope: 'project', project: projAds, status: 'active',
    owner: 'user', valid_at: oldAt, created_at: oldAt, source_uuids: ['obs:' + decOldFid], md5: md5(decOld),
  }, `# ${decOldFid} dec-old\n\n${decOld}\n`);
  const decNew = 'อัปเดตโครงสร้างแคมเปญ SMLSoft แยก 3 แคมเปญชัดเจน';
  const decNewFid = noteFid(decNew);
  const pendRel = `facts/googleads/${decNewFid} dec-new.md`;
  writeNote(pendRel, {
    memhub: 'fact', id: decNewFid, kind: 'fact', scope: 'project', project: projAds, status: 'pending',
    review_target: decOldFid, valid_at: '2026-10-26T02:00:00.000Z', created_at: '2026-10-26T02:00:00.000Z',
    source_uuids: ['obs:' + decNewFid], md5: md5(decNew),
  }, `# ${decNewFid} dec-new\n\n${decNew}\n`);
  await index();
  // Simulate user changing status: pending -> active in Obsidian while leaving review_target & kind: fact
  writeNote(pendRel, { status: 'active' });
  await index();
  await consolidate(db);
  await index();
  const decOldRow = (await db.query(`SELECT s.status, f.invalid_at, f.superseded_by FROM facts f JOIN sources s ON s.id = f.source_id WHERE f.fid = $1`, [decOldFid])).rows[0];
  const decNewRow = (await db.query(`SELECT s.status, f.kind, f.review_target FROM facts f JOIN sources s ON s.id = f.source_id WHERE f.fid = $1`, [decNewFid])).rows[0];
  assert.equal(decOldRow.status, 'superseded');
  assert.ok(decOldRow.invalid_at instanceof Date, 'applyApprovals must close invalid_at on superseded target');
  assert.equal(decNewRow.kind, 'decision', 'applyApprovals must inherit decision kind');
  assert.equal(decNewRow.review_target, null, 'applyApprovals must clear review_target on approved note');
});

test('memory_search ranks active Google Ads budget rule #1 over minor facts with wikilinks and links across bcaiwebsite-live via 123-456-7890', async () => {
  const { search, refreshTermDf } = await import('../src/search.ts');
  const { clearResolverCache } = await import('../src/projects.ts');
  const projAds = join(tmp, 'googleads').replace(/\\/g, '/').toLowerCase();
  const projWeb = join(tmp, 'bcaiwebsite').replace(/\\/g, '/').toLowerCase();
  const ruleText = 'บัญชี Google Ads SMLSoft (123-456-7890) ปรับกฎเพิ่มงบเป็น 500 บาท/วัน (อนุมัติจากเพดานเดิม 100 บาท/วัน แยกแคมเปญ bcaccount โปรแกรมบัญชี และ POS)';
  const ruleFid = noteFid(ruleText);
  const oldRuleText = 'กฎงบโฆษณา Google Ads บัญชี SMLSoft (123-456-7890) งบรายวันไม่เกิน 100 บาท/วัน สำหรับแคมเปญ bcaccount โปรแกรมบัญชี POS';
  const oldFid = noteFid(oldRuleText);

  // Seed 5 minor facts with ALL query keywords PLUS trailing `- supports:: [[oldFid กฎงบโฆษณา...]]` wikilinks + 1 unrelated rule with `- related::`
  const minors = [
    'แคมเปญ Google Ads โฆษณา SMLSoft bcaccount โปรแกรมบัญชี POS เพิ่ม Sitelink 4 รายการครบถ้วน',
    'โฆษณา RSA ของ Google Ads SMLSoft bcaccount โปรแกรมบัญชี POS ได้คะแนน Ad Strength ระดับ Good',
    'สถิติคลิก Google Ads โฆษณา SMLSoft bcaccount โปรแกรมบัญชี POS เฉลี่ย CPC 8.40 บาท',
    'ตั้งค่า Conversion Tracking โฆษณา Google Ads SMLSoft bcaccount โปรแกรมบัญชี POS บนหน้าดาวน์โหลด',
    'รายการคีย์เวิร์ด Negative ของ Google Ads โฆษณา SMLSoft bcaccount โปรแกรมบัญชี POS ตัดคำฟรีออก',
  ];
  minors.forEach((m, i) => {
    const fid = noteFid(m);
    writeNote(`facts/googleads/${fid} minor-${i}.md`, {
      memhub: 'fact', id: fid, kind: 'fact', scope: 'project', project: projAds, status: 'active',
      importance: '7', valid_at: '2026-10-26T03:00:00.000Z', created_at: '2026-10-26T03:00:00.000Z',
      source_uuids: ['obs:' + fid], run: 'r-ads', md5: md5(m),
    }, `# ${fid} minor-${i}\n\n${m}\n\n- supports:: [[${oldFid} กฎงบโฆษณา Google Ads SMLSoft ไม่เกิน 100]]\n`);
  });
  const otherRule = 'ห้ามทำหน้า Landing Page ส่งทราฟฟิกออกนอกโดเมนสำหรับโฆษณา Google Ads SMLSoft bcaccount โปรแกรมบัญชี POS';
  const otherRuleFid = noteFid(otherRule);
  writeNote(`facts/googleads/${otherRuleFid} lp-rule.md`, {
    memhub: 'fact', id: otherRuleFid, kind: 'rule', scope: 'project', project: projAds, status: 'active',
    owner: 'user', importance: '8', valid_at: '2026-10-26T04:00:00.000Z', created_at: '2026-10-26T04:00:00.000Z',
    source_uuids: ['obs:' + otherRuleFid], md5: md5(otherRule),
  }, `# ${otherRuleFid} lp-rule\n\n${otherRule}\n\n- related:: [[${oldFid} กฎงบโฆษณา Google Ads SMLSoft ไม่เกิน 100]]\n`);

  await index();
  await refreshTermDf(db);
  clearResolverCache();

  const q = 'Google Ads โฆษณา งบโฆษณา SMLSoft bcaccount โปรแกรมบัญชี POS';

  // 1) Direct MCP memory_search(limit: 6)
  const mcpOut = await c.call('memory_search', { query: q, limit: 6 });
  const firstHitLine = mcpOut.split('\n').find((l) => l.startsWith('[')) ?? '';
  assert.match(firstHitLine, new RegExp(`^\\[${ruleFid}\\].*✓ใช้ได้ rule`), `expected active budget rule [${ruleFid}] first:\n${mcpOut}`);

  // 2) Cross-project search from bcaiwebsite-live (shares external account 123-456-7890 with googleads)
  const fromWeb = await search(db, q, { limit: 6, currentProject: `${projWeb}-live`, semantic: false });
  assert.equal(fromWeb.hits[0]?.fid, ruleFid, `expected [${ruleFid}] #1 from bcaiwebsite-live, got ${fromWeb.hits.map((h) => h.fid).join(',')}`);
  assert.equal(fromWeb.hits[0]?.layer, 'use', 'shared external account rule must be layer="use" (✓ใช้ได้) in peer project');

  // 3) Explicit project filter project="bcaiwebsite-live" also surfaces peer account rule via PF(factProjPaths)
  const filteredWeb = await search(db, q, { limit: 6, project: 'bcaiwebsite-live', semantic: false });
  assert.equal(filteredWeb.hits[0]?.fid, ruleFid, `expected [${ruleFid}] #1 with project="bcaiwebsite-live", got ${filteredWeb.hits.map((h) => h.fid).join(',')}`);
});

test('snippet/passage ignore stopwords, locations handles hyphenated & 3-char names, memory_get shows CONFLICT/STALE flags', async () => {
  const { snippet } = await import('../src/search.ts');
  const { locations } = await import('../src/accuracy.ts');

  // 1) Stopword "อะไร" (4 chars) must not beat keyword "pos" (3 chars) in snippet anchoring
  const longText = `อธิบายว่าอะไรคือระบบพื้นฐาน ${'ข้อมูลทั่วไป '.repeat(45)} ตั้งค่าเครื่อง pos พอร์ต 8089 สำหรับแคชเชียร์`;
  const sn = snippet(longText, 'อะไร pos', 120);
  assert.match(sn, /pos พอร์ต 8089/, `expected snippet centered on "pos", got: ${sn}`);

  // 2) locations() finds hyphenated names ("acctest-hub") and 3-char names ("pos")
  saveNote('acctestloc2: โค้ดอยู่ที่ C:\\temp\\acctest-hub และระบบย่อย C:\\temp\\sml', { project: PROJECT, reindex: false });
  await index();
  const locHyphen = await locations(db, 'acctest-hub อยู่ที่ไหน', []);
  assert.match(locHyphen, /ตำแหน่ง "acctest-hub"/);
  assert.match(locHyphen, /C:\\temp\\acctest-hub/);
  const locShort = await locations(db, 'sml อยู่ที่ไหน', []);
  assert.match(locShort, /ตำแหน่ง "sml"/);
  assert.match(locShort, /C:\\temp\\sml/);

  // 3) memory_get(fid) surfaces active CONFLICT flags directly on the fact note
  const getId = await c.call('memory_get', { id: ID });
  assert.match(getId, /⚠CONFLICT/, `memory_get must display active CONFLICT flag:\n${getId}`);
});
