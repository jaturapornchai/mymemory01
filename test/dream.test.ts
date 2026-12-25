// Dream end-to-end with a scripted fake LLM (no network): cards, facts, ADD/NOOP/SUPERSEDE/UPDATE, late-arriving facts,
// other AI apps (codex) + the per-run cap, review routing for ลุงจืด-owned notes, user edits win, tombstones, id validation, files runner, co-access edges.
// Needs the memhub-pg container; throwaway schema + temp vault.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'memhub-dream-'));
const SCHEMA = `memhub_dream_test_${process.pid}`; // per run: a concurrent run must never drop our schema (writes would fall through to public)
process.env.MEMHUB_PG_SCHEMA = SCHEMA;
process.env.MEMHUB_RERANK_URL = ''; // the ranking under test, not the live reranker from .env: its scores move a little between calls
process.env.MEMHUB_MEMORY_VAULT = join(tmp, 'vault');
process.env.MEMHUB_DREAM_RUNS = join(tmp, 'runs');
process.env.MEMHUB_VAULTS = '';
process.env.MEMHUB_NO_REINDEX = '1';
process.env.MEMORY_HUB_INTERNAL = '1';
process.env.MEMHUB_DREAM_LIMIT = '25';
const { connect, ROOT } = await import('../src/db.ts');
const { indexFile, indexToolFile } = await import('../src/importer.ts');
const { dream, consolidate, deepseekRunner, ollamaRunner, filesRunner, buildDigests, renderBatch, packBatches, deepseekPeak, repairSession, repairOp, SchemaA, SchemaB, SchemaC, contradicted, DREAM_LIMIT } = await import('../src/dream.ts');
const { rebuildSynapses } = await import('../src/synapse.ts');
const { EMBED_MODEL } = await import('../src/embed.ts');
const { parseNote, saveNote, writeNote, inheritKind, fileName, sha, MEMORY_VAULT, MEMORY_PROJECT } = await import('../src/notes.ts');
const { indexVault } = await import('../src/obsidian.ts');
const { backfill } = await import('../src/embed.ts');
const { search, hitLine } = await import('../src/search.ts');
const { searchText } = await import('../src/mcp.ts');
type LlmReq = { id: string; system: string; user: string; schema: object };

const db = connect('rw');
let n = 0;
function session(id: string, day: string, said: string[], append = false) {
  const path = join(tmp, 'proj', `${id}.jsonl`);
  mkdirSync(join(tmp, 'proj'), { recursive: true });
  let body = '';
  for (const s of said) {
    for (const [type, content] of [['user', s], ['assistant', [{ type: 'text', text: `รับทราบครับ: ${s}` }]]] as const) {
      body += JSON.stringify({ type, uuid: `${id}-u${++n}`, sessionId: id, timestamp: new Date(Date.parse(`${day}T00:00:00Z`) + n * 60_000).toISOString(), cwd: 'D:\\demo',
        message: { role: type, content } }) + '\n';
    }
  }
  (append ? appendFileSync : writeFileSync)(path, body);
  return path;
}

/** Fake Claude. Pass A: every user line "FACT: x" → a fact citing that turn (+ one bogus T id). Pass B: marker words pick the op.
 *  The contradiction pass (C-): an older fact that pairs LONG with SHORT is stale; it also names an id it was never shown.
 *  The second look (V-): marker words in the NEW fact pick the verdict, everything else may go. */
const calls: string[] = [];
async function fake(req: LlmReq): Promise<unknown> {
  calls.push(req.id);
  if (req.id.startsWith('V-')) return { checks: req.user.split(/\n\n/).map((blk) => { const next = blk.match(/^NEW .*$/m)![0];
    const text = next.match(/แก้บางส่วน «(.*?)»/)?.[1];
    return { v: blk.match(/^V\d+/)![0], why: 'checked', ...(text === undefined ? {} : { text }),
      verdict: text !== undefined ? 'fix' : /เฉพาะครั้งนี้/.test(next) ? 'keep' : /เข้าใจผิด/.test(next) ? 'misread' : 'replace' }; }) };
  if (req.id.startsWith('C-')) return { ops: req.user.split(/\n\n/).map((blk) => ({ n: blk.match(/^(N\d+)/)![1],
    stale: [...[...blk.matchAll(/^\s+(E\d+).*LONG คู่กับ/gm)].map((m) => m[1]), 'E99'], why: 'test' })) };
  if (req.id.startsWith('A-')) {
    const sessions = req.user.split(/^=== /m).slice(1).map((blk) => {
      const s = blk.match(/^(S\d+)/)![1];
      const facts = [...blk.matchAll(/^(T\d+) U: .*?FACT: (.+)$/gm)].map((m) => ({
        text: m[2].trim(), kind: /^กฎ/.test(m[2]) ? 'rule' : /ตัดสินใจ|decide/.test(m[2]) ? 'decision' : 'fact', scope: 'project', lang: 'th',
        importance: 6, confidence: 0.9, valid_at: /เก่า/.test(m[2]) ? '2026-01-01T00:00:00+07:00' : null, source_turns: [m[1]],
      }));
      facts.push({ ...(facts[0] ?? { text: 'x', kind: 'fact', scope: 'project', lang: 'th', importance: 5, confidence: 0.5, valid_at: null }), text: 'bogus', source_turns: ['T999'] });
      return { s, card: { title: `การ์ด ${s}`, summary: 'สรุปสั้น', outcome: 'done', decisions: [], open: [] }, facts };
    });
    return { sessions };
  }
  const ops = req.user.split(/\n\n/).map((blk) => {
    const nid = blk.match(/^(N\d+)/)![1];
    const words = (s: string) => new Set(s.toLowerCase().split(/\s+/));
    const mine = words(blk.split('\n')[0]);
    const overlap = (l: string) => [...words(l)].filter((w) => mine.has(w)).length;
    const e = [...blk.matchAll(/^\s+(E\d+)(.*)$/gm)].sort((a, b) => overlap(b[2]) - overlap(a[2]))[0]?.[1] ?? null; // closest existing fact
    const op = /แทน|SUPERSEDE/.test(blk.split('\n')[0]) ? 'SUPERSEDE' : /เพิ่มเติม/.test(blk.split('\n')[0]) ? 'UPDATE' : /ซ้ำ/.test(blk.split('\n')[0]) ? 'NOOP' : 'ADD';
    return { n: nid, op, target: op === 'ADD' ? null : e, text: op === 'UPDATE' ? 'memhub port 5441 bound to 127.0.0.1 only' : undefined, why: 'test' };
  });
  return { ops };
}
const NOW = new Date('2026-09-25T00:00:00Z');
const run = (name: string) => dream(db, { llm: fake, run: name, force: true, now: NOW, log: () => {} });
const notes = (dir: string) => (existsSync(join(MEMORY_VAULT, dir)) ? readdirSync(join(MEMORY_VAULT, dir), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.md')) : []);
const factRows = async () => (await db.query(`SELECT f.fid, f.kind, s.status, f.superseded_by, f.review_target, f.source_uuids, f.session_ids, f.user_owned
  FROM facts f JOIN sources s ON s.id = f.source_id WHERE f.kind <> 'card' ORDER BY f.created_at, f.fid`)).rows;

before(async () => {
  await db.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
  await db.query(readFileSync(join(ROOT, 'sql', 'schema.sql'), 'utf8'));
});
after(async () => {
  await db.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await db.end();
  rmSync(tmp, { recursive: true, force: true });
});

test('digest: user turns kept, tool lines + bracket turns dropped, files listed', () => {
  const [d, more] = buildDigests('s', 'd:/demo', [
    { uuid: 'a', role: 'user', ts: new Date(), text: 'ช่วยแก้ไฟล์ให้หน่อยครับ' },
    { uuid: 'b', role: 'assistant', ts: new Date(), text: '[Edit] D:/demo/x.ts' },
    { uuid: 'c', role: 'assistant', ts: new Date(), text: 'แก้แล้วครับ\n[Bash] run $ npm test' },
    { uuid: 'd', role: 'user', ts: new Date('2026-09-01T01:02:03.456Z'), text: '[Request interrupted by user]' },
  ]);
  assert.deepEqual(d.turns.map((t) => [t.uuid, t.text]), [['a', 'ช่วยแก้ไฟล์ให้หน่อยครับ'], ['c', 'แก้แล้วครับ']]);
  assert.deepEqual(d.files, ['D:/demo/x.ts']);
  assert.equal(more, undefined);
  assert.equal(d.upto, '2026-09-01T01:02:03.456Z'); // covers the trailing bracket turn too
  assert.equal(d.card, 'Ss');
  assert.deepEqual(buildDigests('s', 'p', [{ uuid: 'x', role: 'user', ts: new Date(), text: 'ok' }]), []); // nothing worth a card
});

test('digest: a side-session brief is the task, shown as an A line (never his words); a session with only app prompts has no card', () => {
  const brief = 'Task (from the session that started this one): แก้ไฟล์ demo ให้หน่อย';
  const [d] = buildDigests('s', 'd:/demo', [
    { uuid: 'a', role: 'notice', ts: new Date(), text: brief },
    { uuid: 'b', role: 'assistant', ts: new Date(), text: 'แก้แล้วครับ' },
  ]);
  assert.deepEqual(d.turns.map((t) => [t.uuid, t.role]), [['a', 'assistant'], ['b', 'assistant']]);
  assert.match(renderBatch([d]).text, /T1 A: Task \(from the session/);
  assert.deepEqual(buildDigests('s', 'p', [
    { uuid: 'x', role: 'notice', ts: new Date(), text: 'The app was quit while you were working. Please continue from where you left off.' },
    { uuid: 'y', role: 'assistant', ts: new Date(), text: 'ทำต่อแล้วครับ' },
  ]), []);
});

test('digest: his pick from an AI multiple-choice question is a user turn (Claude tool row, ZCode line); dismissed = nothing', () => {
  const ts = new Date();
  const [d] = buildDigests('s', 'd:/demo', [
    { uuid: 'a', role: 'user', ts, text: 'ช่วยวางแผนให้หน่อยครับ' },
    { uuid: 'b', role: 'assistant', ts, text: 'มี 2 ทาง\n[Ask] จะเอาแบบไหน?' },
    { uuid: 'c', role: 'tool', ts, text: '[AskUserQuestion result] Your questions have been answered: "จะเอาแบบไหน?"="B ช้าแต่ชัวร์". You can now continue with these answers in mind.' },
    { uuid: 'd', role: 'assistant', ts, text: 'ทำแบบ B แล้วครับ' },
    { uuid: 'e', role: 'tool', ts, text: '[AskUserQuestion result] [User dismissed — do not proceed]' },
    { uuid: 'f', role: 'tool', ts, text: '[Agent result] done' },
    { uuid: 'g', role: 'user', ts, text: 'ต่อเลย' },
    { uuid: 'h', role: 'assistant', ts, text: 'ถามก่อน\n[Ask result] User has answered your questions: "พอร์ต?"="5441 (แนะนำ)". You can now continue with the user\'s answers in mind.\nใช้ 5441 แล้ว' },
  ]);
  assert.deepEqual(d.turns.map((t) => [t.uuid, t.role, t.text]), [
    ['a', 'user', 'ช่วยวางแผนให้หน่อยครับ'],
    ['c', 'user', '[ตอบตัวเลือกของ AI] "จะเอาแบบไหน?"="B ช้าแต่ชัวร์"'],
    ['d', 'assistant', 'ทำแบบ B แล้วครับ'],
    ['g', 'user', 'ต่อเลย'],
    ['h', 'user', '[ตอบตัวเลือกของ AI] "พอร์ต?"="5441 (แนะนำ)"'],
    ['h', 'assistant', 'ใช้ 5441 แล้ว'],
  ]);
});

test('note file names never carry path or control characters (a JSON "D:\\books" decodes to a backspace)', () => {
  assert.equal(fileName('`D:\books-model` = เอกสาร\tmodel'), 'D ooks-model = เอกสาร model');
  assert.equal(fileName(String.raw`C:\Program Files\x`), 'C Program Files x');
});

test('machine notes mask what the vault secret-scan hook blocks: public IP, real email, URI password (name, frontmatter, body)', () => {
  // built at runtime: a literal public IP / email in this file would trip the same hook on the repo's own commit
  const ip = [8, 26, 41, 7].join('.'), mail = ['jead.t', 'gmail.com'].join('@'), uri = `postgres://app:${'[REDACTED:pw]'}@db.${'host'}.com:5432/x`;
  const rel = saveNote(`server ${ip} ผู้ดูแล ${mail} ฐาน ${uri} · ภายใน 10.0.0.5 · เวอร์ชัน v1.2.3.4 · ${['noreply', 'anthropic.com'].join('@')}`,
    { title: `deploy ${ip}`, project: 'd:/demo', kind: 'howto', now: NOW, reindex: false });
  assert.equal(rel.split('/').at(-1)!.replace(/^F\w+ /, ''), 'deploy x.x.x.x.md');
  const raw = readFileSync(join(MEMORY_VAULT, rel), 'utf8');
  assert.ok(!raw.includes(ip) && !raw.includes(mail) && !raw.includes(':[REDACTED'), raw);
  assert.match(raw, /server x\.x\.x\.x ผู้ดูแล \*\*\*@gmail\.com ฐาน postgres:\/\/\*\*\*@db\.host\.com:5432\/x · ภายใน 10\.0\.0\.5 · เวอร์ชัน v1\.2\.3\.4 · noreply@/);
  const n = parseNote(raw);
  assert.equal(n.fm.body_sha, sha(n.body), 'masked body still reads as machine-written');
  unlinkSync(join(MEMORY_VAULT, rel));
});

// a long session: 40 rounds × (1500-char question + 1200-char answer) ≈ 4 windows
const longRows = (sid: string, day = 11) => Array.from({ length: 40 }, (_, i) => [
  { uuid: `${sid}-q${i}`, role: 'user', ts: new Date(Date.UTC(2026, 6, day, 0, i * 2)), text: `คำถาม ${i} ` + 'ก'.repeat(1500) },
  { uuid: `${sid}-t${i}`, role: 'assistant', ts: new Date(Date.UTC(2026, 6, day, 0, i * 2, 30)), text: `[Edit] D:/x/f${i}.ts` },
  { uuid: `${sid}-a${i}`, role: 'assistant', ts: new Date(Date.UTC(2026, 6, day, 0, i * 2 + 1)), text: `คำตอบ ${i} ` + 'ข'.repeat(1200) },
]).flat();

test('long session → consecutive windows, nothing dropped from the middle, contiguous coverage', () => {
  const rows = longRows('abcd1234-0000');
  const ws = buildDigests('abcd1234-0000', 'd:/x', rows);
  assert.ok(ws.length >= 3, `windows: ${ws.length}`);
  const users = ws.flatMap((w) => w.turns.filter((t) => t.role === 'user').map((t) => t.uuid));
  assert.deepEqual(users, rows.filter((r) => r.role === 'user').map((r) => r.uuid)); // every question, once, in order
  assert.ok(ws.every((w) => w.turns.every((t) => t.uuid && !t.text.includes('omitted'))));
  assert.ok(ws.every((w) => w.turns.reduce((a, t) => a + t.text.length + 8, 0) <= 20_000 + 2_700));
  for (let k = 1; k < ws.length; k++) { // contiguous: each window ends right before the next one's first row
    assert.equal(ws[k - 1].upto, rows[rows.findIndex((r) => r.uuid === ws[k].turns[0].uuid) - 1].ts.toISOString());
  }
  assert.equal(ws.at(-1)!.upto, rows.at(-1)!.ts.toISOString());
  assert.equal(ws[0].card, 'Sabcd1234');
  assert.equal(new Set(ws.map((w) => w.card)).size, ws.length);
  assert.match(ws[1].note, /^part 2\/\d+ of a long session$/);
  assert.deepEqual(ws.flatMap((w) => w.files), rows.filter((r) => r.text.startsWith('[Edit]')).map((r) => r.text.slice(7))); // each file in its own window
  const cont = buildDigests('abcd1234-0000', 'd:/x', longRows('abcd1234-0000', 12).slice(0, 6), true);
  assert.notEqual(cont[0].card, 'Sabcd1234'); // a continuation gets its own card
  assert.match(cont[0].note, /continues a session already summarised/);
});

test('packing: oldest first; a later window of a session never shares or precedes the batch of an earlier one', () => {
  const ws = buildDigests('abcd1234-0000', 'd:/x', longRows('abcd1234-0000'));
  const small = buildDigests('ffff0000-1111', 'd:/y', [{ uuid: 'y1', role: 'user', ts: new Date(Date.UTC(2026, 6, 10)), text: 'คำถามสั้น ๆ ของอีกเซสชัน' }]);
  const bs = packBatches([...ws].reverse().concat(small));
  const at = (key: string) => bs.findIndex((b) => b.some((d) => d.key === key));
  for (let k = 1; k < ws.length; k++) assert.ok(at(ws[k].key) > at(ws[k - 1].key), `window ${k}`);
  assert.equal(at(small[0].key), 0); // the oldest digest goes first
  assert.ok(bs.every((b) => b.reduce((a, d) => a + d.turns.reduce((x, t) => x + t.text.length + 8, 0), 0) <= 60_000 || b.length === 1));
});

test('pass A → card + facts ADDed with real provenance; bogus turn ids rejected', async () => {
  await indexFile(db, session('s1', '2026-09-10', ['FACT: memhub ใช้ postgres port 5441 เท่านั้น', 'FACT: ตัดสินใจใช้ bge-m3 สำหรับ vector', 'ขอบคุณ']));
  const r = await run('t1');
  assert.equal(r.status, 'done');
  assert.equal(r.stats.ADD, 2);
  assert.ok(r.stats.rejected_ids >= 1, JSON.stringify(r.stats));
  assert.equal(notes('sessions').length, 1);
  const rows = await factRows();
  assert.equal(rows.length, 2);
  for (const f of rows) {
    assert.equal(f.status, 'active');
    assert.match(f.source_uuids[0], /^s1-u\d+$/);           // T id mapped back to the real turn uuid
    assert.deepEqual(f.session_ids, ['s1']);                // provenance → session (graph join)
  }
  const card = parseNote(readFileSync(join(MEMORY_VAULT, 'sessions', notes('sessions')[0]), 'utf8'));
  assert.equal(card.fm.memhub, 'card');
  assert.match(card.body, /\[\[F[0-9a-f]{8} /);           // card links its facts
});

test('priority order: a fact outranks its own source chat, which is folded under it (↳) instead of taking a slot', async () => {
  const q = 'memhub postgres port 5441';
  const { hits } = await search(db, q, { semantic: false, limit: 8, currentProject: 'd:/demo' });
  const [top] = hits;
  assert.equal(top.kind, 'fact', hitLine(top));
  const src = top.evidence?.find((e) => e.session_id === 's1');
  assert.ok(src && !src.fid, 'its source chat is attached');
  assert.ok(!hits.some((h) => h.id === src.id), 'and has no slot of its own');
  const [line, , source] = searchText(hits, q, true).split('\n'); // header, snippet, then the ↳ source line
  assert.ok(line.startsWith(`[${top.fid}] `) && line.includes('| ✓ใช้ได้ fact'), line);
  assert.ok(source.startsWith(`↳ source chat [${src.id}] `), source);
  assert.match(source, /\d{4}-\d\d-\d\d: .*5441/, 'the first ↳ carries text, not just an id');
});

test('rerun with unchanged sessions does no LLM work (idempotent)', async () => {
  const before = calls.length;
  const r = await run('t1b');
  assert.equal(r.stats.sessions, 0);
  assert.equal(calls.length, before);
});

test('SUPERSEDE: new value wins, old one is kept but marked OLD and ranks lower', async () => {
  await indexFile(db, session('s2', '2026-09-15', ['FACT: เปลี่ยนแทน memhub ใช้ postgres port 5442 แล้ว']));
  const r = await run('t2');
  assert.equal(r.stats.SUPERSEDE, 1, JSON.stringify(r.stats));
  const rows = await factRows();
  const old = rows.find((f) => f.status === 'superseded')!;
  const cur = rows.find((f) => f.fid === old.superseded_by)!;
  assert.ok(cur && cur.status === 'active');
  const { hits } = await search(db, 'memhub postgres port', { semantic: false, limit: 8, project: MEMORY_PROJECT });
  const iCur = hits.findIndex((h) => h.fid === cur.fid), iOld = hits.findIndex((h) => h.fid === old.fid);
  assert.ok(iCur >= 0 && iOld >= 0 && iCur < iOld, `current ${iCur} should rank above old ${iOld}`);
  assert.match(hitLine(hits[iOld]), new RegExp(`OLD -> \\[${cur.fid}\\]`));
  const vaultLog = execFileSync('git', ['log', '--format=%s'], { cwd: MEMORY_VAULT, encoding: 'utf8' }).split('\n');
  assert.equal(vaultLog[0], 'dream t2: +0 ADD, 0 UPDATE, 1 SUPERSEDE'); // the whole run (notes + hubs) = one vault commit
});

test('late-arriving older fact is born superseded (Zep rule)', async () => {
  await indexFile(db, session('s3', '2026-09-16', ['FACT: แทน memhub ใช้ postgres port 5440 สมัยเก่า']));
  await run('t3');
  const born = (await factRows()).find((f) => f.source_uuids.some((u: string) => u.startsWith('s3-')))!;
  assert.equal(born.status, 'superseded');
});

test('identical fact = NOOP: provenance merged, no new note, hub Knowledge Page shows full text + ×2 proof count + freshness', async () => {
  const before = notes('facts').length;
  await indexFile(db, session('s4', '2026-09-17', ['FACT: ตัดสินใจใช้ bge-m3 สำหรับ vector']));
  const r = await run('t4');
  assert.equal(r.stats.NOOP, 1);
  assert.equal(notes('facts').length, before);
  const f = (await factRows()).find((x) => x.source_uuids.some((u: string) => u.startsWith('s4-')))!;
  assert.ok(f.source_uuids.some((u: string) => u.startsWith('s1-')), 'kept the original provenance too');
  const hub = parseNote(readFileSync(join(MEMORY_VAULT, 'hubs', 'demo hub.md'), 'utf8'));
  assert.equal(hub.fm.freshness, 'up_to_date');
  assert.ok(Number(hub.fm.active_facts) >= 2);
  assert.match(hub.body, /ความจำ active \d+ รายการ · การ์ดเซสชัน \d+ ใบ · สถานะ: สด \(ฝันครบทุกแชต\)/);
  assert.match(hub.body, /## ความรู้และการตัดสินใจล่าสุด\n(?:- [^\n]*\n)*- \[F[0-9a-f]{8}\] \d{4}-\d{2}-\d{2} คำลุงจืด ×2 — ตัดสินใจใช้ bge-m3 สำหรับ vector\n/);
  assert.match(hub.body, /## งานล่าสุด[^\n]*\n(?:- [^\n]*\n)*- \[S\w+\] \d{4}-\d{2}-\d{2} การ์ดเซสชัน — การ์ด S\d+: สรุปสั้น/);
});

test('ลุงจืด-owned target → proposal goes to review (pending), target untouched', async () => {
  saveNote('ลุงจืดสั่ง: memhub backup ทุกคืนตอนตีสาม', { project: 'd:/demo', kind: 'rule', now: NOW });
  await indexVault(db, MEMORY_VAULT);
  await indexFile(db, session('s5', '2026-09-18', ['FACT: แทน memhub backup ทุกคืนตอนตีสาม เปลี่ยนเป็นตีสี่']));
  const r = await run('t5');
  assert.equal(r.stats.pending_review, 1, JSON.stringify(r.stats));
  const rows = await factRows();
  const p = rows.find((f) => f.status === 'pending')!;
  const target = rows.find((f) => f.fid === p.review_target)!;
  assert.equal(target.status, 'active');
  assert.ok(target.user_owned);
  assert.match(readFileSync(join(MEMORY_VAULT, 'hubs', '_review.md'), 'utf8'), new RegExp(p.fid));
});

test('a note ลุงจืด edited is never rewritten by the machine', async () => {
  const rel = notes('facts').find((f) => readFileSync(join(MEMORY_VAULT, 'facts', f), 'utf8').includes('5442'))!;
  const path = join(MEMORY_VAULT, 'facts', rel);
  writeFileSync(path, readFileSync(path, 'utf8').replace('5442 แล้ว', '5442 แล้ว (ยืนยันโดยลุงจืด)'));
  await indexVault(db, MEMORY_VAULT);
  const mine = readFileSync(path, 'utf8');
  await indexFile(db, session('s6', '2026-09-19', ['FACT: แทน memhub ใช้ postgres port 6000 ตอนทดสอบ']));
  await run('t6');
  assert.equal(readFileSync(path, 'utf8'), mine);
});

test('deleted fact file → tombstone → never re-created', async () => {
  const rel = notes('facts').find((f) => readFileSync(join(MEMORY_VAULT, 'facts', f), 'utf8').includes('6000'))!;
  unlinkSync(join(MEMORY_VAULT, 'facts', rel));
  await indexVault(db, MEMORY_VAULT);
  await indexFile(db, session('s7', '2026-09-20', ['FACT: แทน memhub ใช้ postgres port 6000 ตอนทดสอบ']));
  const r = await run('t7');
  assert.equal(r.stats.dropped, 1, JSON.stringify(r.stats));
  assert.ok(!notes('facts').some((f) => readFileSync(join(MEMORY_VAULT, 'facts', f), 'utf8').includes('6000')));
});

test('files runner: writes requests, stops, continues once results exist; done drops the plan of a run that died before it', async () => {
  await indexFile(db, session('s8', '2026-09-21', ['FACT: memhub web ใช้ Next.js 16 static export']));
  const dir = join(tmp, 'req');
  const runner = filesRunner(dir);
  const plans = async () => Object.fromEntries((await db.query(`SELECT k, v->>'at' began FROM state WHERE k LIKE 'dream:plan:%' AND v ? 'at'`)).rows.map((x) => [x.k.slice(11), x.began]));
  await db.query(`INSERT INTO state (k, v) VALUES ('dream:plan:died-files', '{"ranges": [], "batches": [], "at": "2026-09-24T18:05:00.000Z"}')`);
  const r1 = await dream(db, { llm: runner, run: 'f1', force: true, now: NOW, log: () => {} });
  assert.equal(r1.status, 'pending');
  // the start time is what SessionStart reads to say a run has been pending for hours; a pending run drops nothing
  assert.deepEqual(await plans(), { 'died-files': '2026-09-24T18:05:00.000Z', f1: NOW.toISOString() });
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.request.json'))) {
    const req = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    writeFileSync(join(dir, f.replace('.request.', '.result.')), JSON.stringify(await fake(req)));
  }
  let r2 = await dream(db, { llm: runner, run: 'f1', force: true, now: NOW, log: () => {} });
  for (let i = 0; r2.status === 'pending' && i < 3; i++) { // pass B may need its own round
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.request.json') && !existsSync(join(dir, x.replace('.request.', '.result.'))))) {
      writeFileSync(join(dir, f.replace('.request.', '.result.')), JSON.stringify(await fake(JSON.parse(readFileSync(join(dir, f), 'utf8')))));
    }
    r2 = await dream(db, { llm: runner, run: 'f1', force: true, now: NOW, log: () => {} });
  }
  assert.equal(r2.status, 'done');
  assert.deepEqual(await plans(), {}, 'a finished run took what was waiting: nothing is left for the run that died to resume');
  assert.ok(notes('facts').some((f) => readFileSync(join(MEMORY_VAULT, 'facts', f), 'utf8').includes('Next.js 16')));
});

test('files runner resumes a multi-batch run with a fixed plan (request ids never change)', async () => {
  for (let i = 0; i < 13; i++) await indexFile(db, session(`m${i}`, '2026-09-22', [`FACT: โมดูล mod${i} ใช้พอร์ต ${7000 + i}`]));
  const dir = join(tmp, 'req-multi');
  const runner = filesRunner(dir);
  const answer = async () => {
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.request.json') && !existsSync(join(dir, x.replace('.request.', '.result.'))))) {
      writeFileSync(join(dir, f.replace('.request.', '.result.')), JSON.stringify(await fake(JSON.parse(readFileSync(join(dir, f), 'utf8')))));
    }
  };
  let r = await dream(db, { llm: runner, run: 'multi', force: true, now: NOW, log: () => {} });
  assert.equal(r.stats.batches, 2);
  for (let i = 0; r.status === 'pending' && i < 8; i++) { await answer(); r = await dream(db, { llm: runner, run: 'multi', force: true, now: NOW, log: () => {} }); }
  assert.equal(r.status, 'done');
  // counters of the whole run, not of the last restart (each pass-B request stops a files runner once)
  assert.deepEqual([r.stats.sessions, r.stats.cards, r.stats.ADD], [13, 13, 13], JSON.stringify(r.stats));
  assert.equal(readdirSync(dir).filter((x) => x.startsWith('A-') && x.endsWith('.request.json')).length, 2); // no re-packing
  assert.ok(notes('sessions').length >= 13);
  const done = (await db.query(`SELECT count(*)::int n FROM state WHERE k LIKE 'dream:session:m%' AND v->>'run' = 'multi'`)).rows[0].n;
  assert.equal(done, 13);
});

test('co-access: sources opened together in one session get a Hebbian edge; search impressions do not', async () => {
  const ch = (await db.query(`SELECT DISTINCT ON (source_id) id, turn_uuid, source_id FROM chunks ORDER BY source_id, id LIMIT 3`)).rows;
  const ins = (kind: string, c: { id: string; turn_uuid: string }, session: string) =>
    db.query(`INSERT INTO access_log (kind, chunk_id, turn_uuid, session, ts) VALUES ($1, $2, $3, $4, now())`, [kind, c.id, c.turn_uuid, session]);
  await ins('get', ch[0], 'm1'); await ins('related', ch[1], 'm1');
  await ins('search', ch[0], 'm2'); await ins('search', ch[2], 'm2');
  await rebuildSynapses(db, { plastic: true });
  const e = (await db.query(`SELECT a, b, w FROM edges WHERE kind = 'coaccess'`)).rows;
  assert.equal(e.length, 1);
  assert.deepEqual([String(e[0].a), String(e[0].b)].sort(), [String(ch[0].source_id), String(ch[1].source_id)].sort());
  assert.ok(Math.abs(e[0].w - 0.1) < 0.01);
});

test('a dream-recorded rule yields to ลุงจืด\'s own newer words (no review needed)', async () => {
  await indexFile(db, session('s9', '2026-09-20', ['FACT: กฎ memhub dream รันตอนตีสามครึ่ง']));
  await run('t9');
  const rule = (await factRows()).find((f) => f.source_uuids.some((u: string) => u.startsWith('s9-')))!;
  assert.equal(rule.kind, 'rule');
  assert.ok(rule.user_owned, 'rules are owned (protected from assistant-sourced changes)');
  await indexFile(db, session('s10', '2026-09-21', ['FACT: กฎ แทน memhub dream รันตอนตีสามครึ่ง เปลี่ยนเป็นตีสี่ครึ่ง']));
  const r = await run('t10');
  assert.equal(r.stats.pending_review, 0, JSON.stringify(r.stats));
  const rows = await factRows();
  assert.equal(rows.find((f) => f.fid === rule.fid)!.status, 'superseded');
});

const sessionState = async (id: string) => (await db.query(`SELECT v FROM state WHERE k = $1`, [`dream:session:${id}`])).rows[0]?.v;
const maxTs = async (id: string) => (await db.query(`SELECT max(ts) m FROM turns WHERE session_id = $1`, [id])).rows[0].m.toISOString();

test('a session that grows is dreamed again for its new turns only, with its own card', async () => {
  const p = session('g1', '2026-09-23', ['FACT: บริการ alpha ใช้พอร์ต 8100']);
  await indexFile(db, p);
  const seen: string[] = [];
  const spy = (req: LlmReq) => { if (req.id.startsWith('A-')) seen.push(req.user); return fake(req); };
  const go = (r: string) => dream(db, { llm: spy, run: r, force: true, now: NOW, log: () => {} });
  await go('g-1');
  assert.ok(seen.join('\n').includes('alpha'));
  assert.equal((await sessionState('g1')).upto, await maxTs('g1'));
  session('g1', '2026-09-23', ['FACT: บริการ beta ใช้พอร์ต 8200 แทน alpha'], true);
  await indexFile(db, p);
  seen.length = 0;
  await go('g-2');
  const text = seen.join('\n');
  assert.ok(text.includes('beta') && !text.includes('alpha ใช้พอร์ต 8100'), 'only the new turns are sent');
  assert.match(text, /continues a session already summarised/);
  assert.equal((await sessionState('g1')).upto, await maxTs('g1'));
  const cards = notes('sessions').filter((f) => readFileSync(join(MEMORY_VAULT, 'sessions', f), 'utf8').includes('session `g1`'));
  assert.equal(cards.length, 2, cards.join()); // the first card is kept, the new part gets its own
  seen.length = 0;
  await go('g-3');
  assert.equal(seen.length, 0, 'nothing new → no LLM work');
});

test('a session resumed from another folder (two transcripts) is one session, merged in time order', async () => {
  await indexFile(db, session('r1', '2026-09-23', ['FACT: บริการ theta ใช้พอร์ต 8600']));
  const p2 = join(tmp, 'proj2', 'r1.jsonl');
  mkdirSync(join(tmp, 'proj2'), { recursive: true });
  writeFileSync(p2, (['user', 'assistant'] as const).map((type, i) => JSON.stringify({ type, uuid: `r1-x${i}`, sessionId: 'r1', timestamp: `2026-09-23T23:00:0${i}.000Z`, cwd: tmp,
    message: { role: type, content: type === 'user' ? 'FACT: บริการ iota ใช้พอร์ต 8700' : [{ type: 'text', text: 'รับทราบ' }] } })).join('\n') + '\n');
  await indexFile(db, p2);
  const seen: string[] = [];
  await dream(db, { llm: (req) => { if (req.id.startsWith('A-')) seen.push(req.user); return fake(req); }, run: 'r-1', force: true, now: NOW, log: () => {} });
  const blk = seen.join('\n').split(/^=== /m).find((b) => b.includes('theta'))!;
  assert.ok(blk.includes('iota') && blk.indexOf('theta') < blk.indexOf('iota'), 'one digest, in time order');
  assert.equal((await sessionState('r1')).upto, '2026-09-23T23:00:01.000Z');
});

test('legacy state without `upto` counts as covered up to its card write time', async () => {
  const p = session('h1', '2026-09-23', ['FACT: บริการ eta ใช้พอร์ต 8500']);
  await indexFile(db, p);
  await run('h-1');
  const st = await sessionState('h1');
  await db.query(`UPDATE state SET v = v - 'upto' WHERE k = 'dream:session:h1'`); // as written before windows existed
  await db.query(`UPDATE facts SET created_at = '2026-09-24T00:00:00Z' WHERE fid = $1`, [st.card]);
  const seen: string[] = [];
  await dream(db, { llm: (req) => { seen.push(req.user); return fake(req); }, run: 'h-2', force: true, now: NOW, log: () => {} });
  assert.ok(!seen.join().includes('eta'), 'old turns are not re-dreamed');
});

test('files runner: a session that grows while a run is pending keeps the frozen plan', async () => {
  const p = session('z1', '2026-09-23', ['FACT: บริการ gamma ใช้พอร์ต 8300']);
  await indexFile(db, p);
  const dir = join(tmp, 'req-frozen');
  const runner = filesRunner(dir);
  const answer = async () => {
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.request.json') && !existsSync(join(dir, x.replace('.request.', '.result.'))))) {
      writeFileSync(join(dir, f.replace('.request.', '.result.')), JSON.stringify(await fake(JSON.parse(readFileSync(join(dir, f), 'utf8')))));
    }
  };
  const go = () => dream(db, { llm: runner, run: 'frozen', force: true, now: NOW, log: () => {} });
  let r = await go();
  assert.equal(r.status, 'pending');
  const reqsA = () => readdirSync(dir).filter((x) => x.startsWith('A-') && x.endsWith('.request.json'));
  const first = reqsA();
  session('z1', '2026-09-23', ['FACT: บริการ delta ใช้พอร์ต 8400'], true); // ลุงจืด keeps talking meanwhile
  await indexFile(db, p);
  for (let i = 0; r.status === 'pending' && i < 6; i++) { await answer(); r = await go(); }
  assert.equal(r.status, 'done');
  assert.deepEqual(reqsA(), first); // same request ids
  assert.ok((await sessionState('z1')).upto < await maxTs('z1'), 'the new turns wait for the next run');
});

/** A session of another AI app, stored through the real indexToolFile with a stub ToolModule (uuids per the importer rule). */
async function appSession(tool: string, id: string, day: string, said: string[], reply = (s: string) => `รับทราบครับ: ${s}`) {
  const msgs = said.flatMap((s) => (['user', 'assistant'] as const).map((role) => {
    const k = ++n;
    return { uuid: `${tool}:${id}:${k}`, parentUuid: null, sessionId: id, ts: new Date(Date.parse(`${day}T00:00:00Z`) + k * 60_000).toISOString(),
      cwd: 'D:\\demo', role, text: role === 'user' ? s : reply(s) };
  }));
  const path = join(tmp, tool, `${id}.json`);
  mkdirSync(join(tmp, tool), { recursive: true });
  writeFileSync(path, JSON.stringify(msgs));
  return indexToolFile(db, { tool, sync: () => ({}), isTranscript: () => true, parse: async () => ({ sessionId: id, cwd: 'D:\\demo', msgs }) }, path);
}
const answerAll = async (dir: string) => {
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.request.json') && !existsSync(join(dir, x.replace('.request.', '.result.'))))) {
    writeFileSync(join(dir, f.replace('.request.', '.result.')), JSON.stringify(await fake(JSON.parse(readFileSync(join(dir, f), 'utf8')))));
  }
};

test('a Codex session is dreamed like a Claude one: header + card name the app, its tool lines are dropped', async () => {
  const id = '0199d3a4-7f00-7000-8000-00000000c0de';
  assert.equal(await appSession('codex', id, '2026-09-24', ['FACT: codex sandbox ของ memhub ตั้งเป็น workspace-write'],
    (s) => `[shell] git status\n[apply_patch] D:/demo/codex.ts\nตั้งค่าแล้วครับ: ${s}`), 'indexed');
  const seen: string[] = [];
  const r = await dream(db, { llm: (req) => { if (req.id.startsWith('A-')) seen.push(req.user); return fake(req); }, run: 'codex-1', force: true, now: NOW, log: () => {} });
  assert.equal(r.status, 'done');
  const blk = seen.join('\n').split(/^=== /m).find((b) => b.includes('workspace-write'))!;
  assert.match(blk, /^S\d+ \| demo \| codex \| 2026-09-24 /);
  assert.ok(!blk.includes('[shell]') && blk.includes('[files edited: D:/demo/codex.ts]'));
  const f = (await factRows()).find((x) => x.session_ids.includes(id))!;
  assert.ok(f?.source_uuids[0].startsWith(`codex:${id}:`), 'fact provenance → the codex turn');
  const card = notes('sessions').map((x) => parseNote(readFileSync(join(MEMORY_VAULT, 'sessions', x), 'utf8'))).find((c) => c.fm.session === id)!;
  assert.equal(card.fm.tool, 'codex');
  assert.ok(card.body.includes(`· codex · session \`${id}\``));
  assert.match(String(card.fm.id), /^S[0-9a-f]{8}$/); // memory_get-able
  // Codex ids are UUIDv7 (time-ordered): two sessions a minute apart share their first 8 hex chars, never a card id
  const cardOf = (sid: string) => buildDigests(sid, 'd:/demo', [{ uuid: `${sid}-q`, role: 'user', ts: new Date(), text: 'คำถามที่ยาวพอสำหรับการ์ด' }], false, 'codex')[0].card;
  assert.notEqual(cardOf('0199d3a4-1111'), cardOf('0199d3a4-2222'));
});

test('default cap: a backlog goes DREAM_LIMIT sessions per run, newest first; junk is marked done without counting; plan resumes', async () => {
  const ids = Array.from({ length: DREAM_LIMIT + 3 }, (_, i) => `0199e000-0000-7000-8000-${String(i).padStart(12, '0')}`);
  for (const id of ids) await appSession('codex', id, '2026-09-24', [`งานค้าง codex ลำดับที่ ${id.slice(-4)} ครับ`]);
  await appSession('codex', 'junk-0001', '2026-09-24', ['ok']); // newest of all, nothing worth a card
  const dir = join(tmp, 'req-cap');
  const go = () => dream(db, { llm: filesRunner(dir), run: 'cap', force: true, now: NOW, log: () => {} });
  let r = await go();
  assert.equal(r.status, 'pending');
  assert.equal(r.stats.sessions, DREAM_LIMIT);
  const junk = await sessionState('junk-0001');
  assert.ok(junk?.upto && !junk.run, 'junk marked done, not dreamed');
  for (let i = 0; r.status === 'pending' && i < 8; i++) { await answerAll(dir); r = await go(); }
  assert.equal(r.status, 'done');
  const done = (await db.query(`SELECT k FROM state WHERE v->>'run' = 'cap' ORDER BY k`)).rows.map((x) => x.k.slice(14));
  assert.deepEqual(done, ids.slice(3)); // the newest DREAM_LIMIT
  // the session dream starts the same run id again after `done` (prompts/session-dream.md step 4): a new plan with the remainder
  r = await go();
  assert.equal(r.status, 'pending');
  assert.equal(r.stats.sessions, 3);
  for (let i = 0; r.status === 'pending' && i < 8; i++) { await answerAll(dir); r = await go(); }
  assert.equal(r.status, 'done');
  const rest = await db.query(`SELECT count(*)::int n FROM state WHERE k = ANY($1) AND v->>'run' = 'cap'`, [ids.slice(0, 3).map((x) => `dream:session:${x}`)]);
  assert.equal(rest.rows[0].n, 3);
  assert.equal((await go()).status, 'done'); // nothing left: no new plan, no request
});

test('a session the model returns no card for is retried next run, and its later windows do not jump over it', async () => {
  await indexFile(db, session('nc1', '2026-09-24', ['FACT: งาน nc1 ใช้พอร์ต 9101']));
  // ~5 windows → one per batch; the model drops the first: the batches holding only later lw1 windows wait for the next run too
  await indexFile(db, session('lw1', '2026-09-24', Array.from({ length: 40 }, (_, i) => `${i ? `รอบ ${i}` : 'เริ่ม lw1'} ${'ก'.repeat(1500)}`)));
  const drop = async (req: LlmReq) => {
    const r: any = await fake(req);
    if (!req.id.startsWith('A-')) return r;
    const blk = new Map(req.user.split(/^=== /m).slice(1).map((b) => [b.match(/^(S\d+)/)![1], b]));
    return { sessions: r.sessions.filter((s: any) => !blk.get(s.s)!.includes('เริ่ม lw1')) };
  };
  const r = await dream(db, { llm: drop, run: 'nc-1', force: true, now: NOW, log: () => {} });
  assert.equal(r.stats.no_card, 1, JSON.stringify(r.stats));
  assert.deepEqual([r.stats.windows >= 3, r.stats.cards], [true, 1], JSON.stringify(r.stats)); // nc1 only
  assert.equal((await sessionState('nc1')).run, 'nc-1');
  assert.equal(await sessionState('lw1'), undefined, 'neither the skipped window nor the ones after it are marked done');
  await run('nc-2');
  assert.equal((await sessionState('lw1')).upto, await maxTs('lw1'));
});

test('deepseekPeak: weekday 01-04 and 06-10 UTC only', () => {
  const at = (iso: string) => deepseekPeak(new Date(iso));
  assert.deepEqual(['2026-10-12T01:00Z', '2026-10-12T03:59Z', '2026-10-12T06:00Z', '2026-10-16T09:59Z'].map(at), [true, true, true, true]);
  assert.deepEqual(['2026-10-12T00:59Z', '2026-10-12T04:00Z', '2026-10-12T10:00Z', '2026-10-12T20:30Z', '2026-10-10T02:00Z', '2026-10-11T07:00Z'].map(at),
    [false, false, false, false, false, false]); // 20:30Z = the 03:30 BKK nightly; 10-10/11 = Sat/Sun
});

test('repairSession: over-long card fields, null arrays, float importance, or one bad fact no longer drop the session', () => {
  const fact = { text: 'ok', kind: 'fact', scope: 'project', lang: 'en', importance: 5, confidence: 0.9, source_turns: ['T1'] };
  const floatFact = { ...fact, text: 'คำอธิบายภาษาไทย '.repeat(30), importance: 8.6, confidence: 9, valid_at: '' };
  const bad = { s: 'S1', card: { title: 'x'.repeat(95), summary: 's', outcome: 'done', decisions: Array(7).fill('d'.repeat(250)), open: null },
    facts: [floatFact, { ...fact, kind: 'gossip' }, ...Array(8).fill(fact)] };
  const El = SchemaA.shape.sessions.element;
  assert.equal(El.safeParse(bad).success, false);
  const r = El.safeParse(repairSession(bad));
  assert.ok(r.success);
  assert.equal(r.data!.card.title.length, 80);
  assert.equal(r.data!.card.decisions!.length, 5);
  assert.equal(r.data!.card.open, undefined);
  assert.equal(r.data!.facts.length, 8);
  assert.equal(r.data!.facts[0].importance, 9);
  assert.equal(r.data!.facts[0].confidence, 0.9);
  assert.ok(r.data!.facts[0].text.length <= 400 && r.data!.facts[0].text.endsWith('…'));
  assert.equal(El.safeParse(repairSession({ s: null, card: bad.card, facts: [] })).success, false); // unknown session: still dropped
  // live 2026-10-20: DeepSeek closed card after summary, so outcome/decisions/open landed on the session and 4 sessions lost their card
  const early = { s: 'S2', card: { title: 't', summary: 's' }, outcome: 'partial', decisions: ['d'], open: ['o'], facts: [fact] };
  const e = El.safeParse(repairSession(early));
  assert.ok(e.success);
  assert.deepEqual(e.data!.card, { title: 't', summary: 's', outcome: 'partial', decisions: ['d'], open: ['o'] });
  assert.equal(e.data!.facts.length, 1);
});

test('repairOp: an over-long UPDATE becomes ADD instead of losing the fact; other ops just drop the text; DeepSeek nulls/long why repaired at word boundary', () => {
  const El = SchemaB.shape.ops.element, long = 'x'.repeat(1500);
  const up = { n: 'N1', op: 'UPDATE', target: 'E2', text: long, links: [{ to: 'E3', rel: 'related' }], why: 'merge' };
  assert.equal(El.safeParse(up).success, false);
  const r = El.safeParse(repairOp(up));
  assert.ok(r.success);
  assert.deepEqual([r.data!.op, r.data!.target, r.data!.text, r.data!.links], ['ADD', null, undefined, [{ to: 'E3', rel: 'related' }]]);
  assert.deepEqual(El.safeParse(repairOp({ n: 'N2', op: 'NOOP', target: 'E1', text: long })).data, { n: 'N2', op: 'NOOP', target: 'E1', text: undefined });
  const ds = { n: 'N3', op: 'SUPERSEDE', target: 'E1', text: null, links: null, why: 'เหตุผลภาษาไทยยาว '.repeat(15) };
  assert.equal(El.safeParse(ds).success, false);
  const rDs = El.safeParse(repairOp(ds));
  assert.ok(rDs.success);
  assert.ok(rDs.data!.why!.length <= 160 && rDs.data!.why!.endsWith('ยาว…'), rDs.data!.why);
  assert.equal(rDs.data!.text, undefined);
  assert.equal(rDs.data!.links, undefined);
  assert.equal(El.safeParse(repairOp({ n: 'X', op: 'UPDATE', target: 'E1', text: long })).success, false); // a bad id is never repaired
});

test('intra-batch duplicate facts merge provenance; batch-wide E# targets resolve; Pass A cached on Pass B failure; stale dream:plan pruned', async () => {
  await db.query(`INSERT INTO state (k, v) VALUES ('dream:plan:2026-08-01-claude', '{}'), ('dream:plan:2026-09-25-deepseek', '{}')`);
  await indexFile(db, session('dup1', '2026-09-24', ['FACT: กฎช่อง Botstery ห้ามเดาข้อมูลเด็ดขาด']));
  await indexFile(db, session('dup2', '2026-09-24', ['FACT: กฎช่อง Botstery ห้ามเดาข้อมูลเด็ดขาด']));
  let callsA = 0, failB = true;
  const flakyLlm = async (req: Parameters<typeof fake>[0]) => {
    if (req.id.startsWith('A-')) callsA++;
    if (req.id.startsWith('B-') && failB) { failB = false; throw new Error('network drop in Pass B'); }
    return fake(req);
  };
  await assert.rejects(() => dream(db, { llm: flakyLlm, run: 'dup-run', force: true, now: NOW, log: () => {} }), /network drop in Pass B/);
  assert.equal(callsA, 1, 'Pass A called once before Pass B failed');
  const r = await dream(db, { llm: flakyLlm, run: 'dup-run', force: true, now: NOW, log: () => {} });
  assert.equal(callsA, 1, 'Pass A result reused from dream:plan:<run> on retry without re-billing');
  assert.equal(r.stats.ADD, 1, JSON.stringify(r.stats));
  assert.equal(r.stats.NOOP, 1, JSON.stringify(r.stats));
  const f = (await factRows()).find((x) => x.session_ids.includes('dup1') && x.session_ids.includes('dup2'));
  assert.ok(f, 'both sessions merged into the single note provenance');
  const stale = (await db.query(`SELECT k FROM state WHERE k LIKE 'dream:plan:%'`)).rows.map((x) => x.k);
  assert.deepEqual(stale, ['dream:plan:2026-09-25-deepseek']);
});

test('deepseek runner: no key-shaped token leaves, JSON mode with an example, retries empty/503, thinking + checklist on pass A only', async () => {
  const sent: { url: string; body: any }[] = [];
  const replies: { status?: number; content: string }[] = [{ status: 503, content: 'overloaded' }, { content: '' }, { content: '{"sessions":[]}' }, { content: '{"sessions":[]}' }];
  const realFetch = globalThis.fetch, realKey = process.env.MEMHUB_DEEPSEEK_KEY;
  process.env.MEMHUB_DEEPSEEK_KEY = 'test-key'; // fetch is stubbed: nothing reaches the API
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)) });
    const next = replies.shift()!;
    if (next.status) return new Response(next.content, { status: next.status });
    return new Response(JSON.stringify({ choices: [{ message: { content: next.content }, finish_reason: 'stop' }], usage: {} }));
  }) as typeof fetch;
  try {
    const leak = 'aB3dE5gH7jK9mN1pQ2rS4tU6v'; // 25-char key shape the import redaction keeps
    const out = await deepseekRunner('deepseek-flash', () => {}, 1)({ id: 'x', system: 'SYS', user: `KEY=${leak} ใช้ตัวนี้ cut \uD83D`,
      schema: { type: 'object', properties: { s: { type: 'string', pattern: '^S\\d+$' } } } });
    assert.deepEqual(out, { sessions: [] });
    assert.equal(sent.length, 3);
    const b = sent[0].body;
    assert.equal(sent[0].url, 'https://api.deepseek.com/chat/completions');
    assert.deepEqual(b.thinking, { type: 'disabled' });
    assert.equal(b.response_format.type, 'json_object');
    assert.ok(!JSON.stringify(b).includes(leak));
    assert.match(b.messages[0].content, /"s":"S1"/);
    assert.ok(b.messages[1].content.isWellFormed()); // a lone surrogate made DeepSeek answer 400
    assert.ok(!b.messages[0].content.includes('Final check'));
    await deepseekRunner('deepseek-flash', () => {}, 1)({ id: 'A-1', system: 'SYS', user: 'u', schema: { type: 'object' } }); // pass A: thinking + checklist
    assert.deepEqual(sent[3].body.thinking, { type: 'enabled' });
    assert.match(sent[3].body.messages[0].content, /^SYS\n\nFinal check before you answer/);
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.MEMHUB_DEEPSEEK_KEY; else process.env.MEMHUB_DEEPSEEK_KEY = realKey;
  }
});

test('ollamaRunner: Ollama Cloud /api/chat, same prompt + scrub as DeepSeek, retries 429, unwraps a ```json fence, thinks on pass A only', async () => {
  const sent: { url: string; auth: string; body: any }[] = [];
  const replies: { status?: number; content: string }[] = [{ status: 429, content: 'limit' }, { content: '```json\n{"sessions":[]}\n```' }, { content: '{"ops":[]}' }];
  const realFetch = globalThis.fetch, realKey = process.env.MEMHUB_OLLAMA_KEY, realOnly = process.env.MEMHUB_ANTHROPIC_ONLY;
  process.env.MEMHUB_OLLAMA_KEY = 'test-key'; // fetch is stubbed: nothing reaches the API
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, auth: (init.headers as Record<string, string>).authorization, body: JSON.parse(String(init.body)) });
    const next = replies.shift()!;
    if (next.status) return new Response(next.content, { status: next.status });
    return new Response(JSON.stringify({ message: { role: 'assistant', content: next.content }, done_reason: 'stop', prompt_eval_count: 9, eval_count: 3 }));
  }) as typeof fetch;
  try {
    const leak = 'aB3dE5gH7jK9mN1pQ2rS4tU6v';
    const out = await ollamaRunner('deepseek-v4.1-flash', () => {}, 1)({ id: 'A-1', system: 'SYS', user: `KEY=${leak} ใช้ตัวนี้ cut \uD83D`,
      schema: { type: 'object', properties: { s: { type: 'string', pattern: '^S\\d+$' } } } });
    assert.deepEqual(out, { sessions: [] });
    assert.equal(sent.length, 2);
    const b = sent[1].body;
    assert.equal(sent[1].url, 'https://ollama.com/api/chat');
    assert.equal(sent[1].auth, 'Bearer test-key'); // pragma: allowlist secret
    assert.deepEqual([b.model, b.stream, b.think, b.options.temperature], ['deepseek-v4.1-flash', false, true, 0]);
    assert.ok(!JSON.stringify(b).includes(leak));
    assert.ok(b.messages[1].content.isWellFormed());
    assert.match(b.messages[0].content, /^SYS\n\nFinal check before you answer[\s\S]*"s":"S1"/);
    assert.deepEqual(await ollamaRunner('deepseek-v4.1-flash', () => {}, 1)({ id: 'B-1', system: 'SYS', user: 'u', schema: { type: 'object' } }), { ops: [] });
    assert.equal(sent[2].body.think, false);
    assert.ok(!sent[2].body.messages[0].content.includes('Final check'));
    process.env.MEMHUB_ANTHROPIC_ONLY = '1';
    await assert.rejects(ollamaRunner('m', () => {}, 1)({ id: 'x', system: '', user: '', schema: {} }), /MEMHUB_ANTHROPIC_ONLY/);
  } finally {
    if (realOnly === undefined) delete process.env.MEMHUB_ANTHROPIC_ONLY; else process.env.MEMHUB_ANTHROPIC_ONLY = realOnly;
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.MEMHUB_OLLAMA_KEY; else process.env.MEMHUB_OLLAMA_KEY = realKey;
  }
});

test('ollamaRunner: at most 3 requests in flight (Ollama Cloud below Max), the rest wait here and all finish', async () => {
  const realFetch = globalThis.fetch, realKey = process.env.MEMHUB_OLLAMA_KEY;
  process.env.MEMHUB_OLLAMA_KEY = 'test-key';
  let now = 0, max = 0;
  globalThis.fetch = (async () => {
    max = Math.max(max, ++now);
    await new Promise((r) => setTimeout(r, 20));
    now--;
    return new Response(JSON.stringify({ message: { content: '{"ok":1}' }, done_reason: 'stop' }));
  }) as typeof fetch;
  try {
    const llm = ollamaRunner('m', () => {}, 1);
    const out = await Promise.all([1, 2, 3, 4, 5].map((i) => llm({ id: `A-${i}`, system: '', user: '', schema: {} })));
    assert.equal(out.length, 5);
    assert.ok(out.every((x) => (x as { ok: number }).ok === 1));
    assert.equal(max, 3);
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.MEMHUB_OLLAMA_KEY; else process.env.MEMHUB_OLLAMA_KEY = realKey;
  }
});

test('an UPDATE whose new text is the target itself is a NOOP: the fact is never superseded by itself', async () => {
  await indexFile(db, session('upd1', '2026-09-24', ['FACT: memhub port 5441 bound to 127.0.0.1 only']));
  await run('upd-a');
  await indexFile(db, session('upd2', '2026-09-24', ['FACT: เพิ่มเติม memhub port 5441 bound to 127.0.0.1 only นะ']));
  const r = await run('upd-b');
  const f = (await factRows()).find((x) => x.source_uuids.some((u: string) => u.startsWith('upd1-')))!;
  assert.equal(f.status, 'active', JSON.stringify(r.stats));
  assert.ok(!f.superseded_by, 'not superseded by itself');
  assert.ok(f.source_uuids.some((u: string) => u.startsWith('upd2-')), 'the new mention is merged into it');
  assert.equal(r.stats.UPDATE ?? 0, 0, JSON.stringify(r.stats));
});

test('a merged note stays readable where the note it replaces was: another project keeps it as related, a global one stays global', async () => {
  const put = (fid: string, text: string, fm: Record<string, string>) => writeNote(`facts/x/${fid} movetest.md`, { memhub: 'fact', id: fid, kind: 'fact', status: 'active',
    run: 'move-old', valid_at: '2026-09-01T00:00:00.000Z', created_at: '2026-09-01T00:00:00.000Z', source_uuids: [`${fid}-turn`], ...fm }, `${text}\n`);
  put('Fae7e8e01', 'movetest zebra clock stored in utc', { scope: 'project', project: 'd:/other' });
  put('Fae7e8e02', 'movetest walrus picture tool for every app', { scope: 'global', project: '' });
  await indexVault(db, MEMORY_VAULT);
  await backfill(db, 8, () => {}).catch(() => 0); // a note without a vector ranks below the neighbours the dream reads
  const merge = (word: string) => async (req: LlmReq) => {
    if (!req.id.startsWith('B-')) return fake(req);
    const e = req.user.match(new RegExp(`^\\s+(E\\d+) .*${word}`, 'm'))![1];
    return { ops: [...req.user.matchAll(/^(N\d+)/gm)].map((m) => ({ n: m[1], op: 'UPDATE', target: e, text: `movetest ${word} merged text`, why: 'test' })) };
  };
  for (const [id, word, line] of [['move1', 'zebra', 'zebra clock stored in utc'], ['move2', 'walrus', 'walrus picture tool for every app']]) {
    await indexFile(db, session(id, '2026-09-24', [`FACT: movetest ${line}, seen from demo`]));
    await dream(db, { llm: merge(word), run: `move-${word}`, force: true, now: NOW, log: () => {} });
  }
  const at = async (old: string) => (await db.query(`SELECT n.scope, n.project, n.related_projects FROM facts o JOIN facts n ON n.fid = o.superseded_by WHERE o.fid = $1`, [old])).rows[0];
  assert.deepEqual(await at('Fae7e8e01'), { scope: 'project', project: 'd:/demo', related_projects: ['d:/other'] });
  const g = await at('Fae7e8e02');
  assert.deepEqual([g.scope, g.project || ''], ['global', '']);
});

test('two chats in one run repeating an existing fact both count: the second NOOP keeps the first one\'s provenance', async () => {
  await indexFile(db, session('rep0', '2026-09-24', ['FACT: memhub ใช้ Caddy เป็น reverse proxy บน box77']));
  await run('rep-a');
  await indexFile(db, session('rep1', '2026-09-24', ['FACT: memhub ใช้ Caddy เป็น reverse proxy บน box77']));
  await indexFile(db, session('rep2', '2026-09-24', ['FACT: memhub ใช้ Caddy เป็น reverse proxy บน box77']));
  const r = await run('rep-b');
  const f = (await factRows()).find((x) => x.source_uuids.some((u: string) => u.startsWith('rep0-')))!;
  for (const s of ['rep1-', 'rep2-']) assert.ok(f.source_uuids.some((u: string) => u.startsWith(s)), `${s} merged: ${JSON.stringify(r.stats)}`);
});

test('a session with one hidden transcript (Google seen) dreams only its visible one: hidden turns never reach the model', async () => {
  await indexFile(db, session('hd1', '2026-09-24', ['FACT: บริการ kappa ใช้พอร์ต 8800']));
  const p2 = join(tmp, 'proj3', 'hd1.jsonl');
  mkdirSync(join(tmp, 'proj3'), { recursive: true });
  writeFileSync(p2, (['user', 'assistant'] as const).map((type, i) => JSON.stringify({ type, uuid: `hd1-x${i}`, sessionId: 'hd1', timestamp: `2026-09-24T00:00:0${i}.000Z`, cwd: tmp,
    message: { role: type, content: type === 'user' ? 'FACT: SECRET-GMAIL ใบแจ้งหนี้ lambda' : [{ type: 'text', text: 'รับทราบ' }] } })).join('\n') + '\n');
  await indexFile(db, p2);
  await db.query(`UPDATE sources SET hide_as = 'google' WHERE path = $1`, [p2]);
  const seen: string[] = [];
  await dream(db, { llm: (req) => { seen.push(req.user); return fake(req); }, run: 'hd-1', force: true, now: NOW, log: () => {} });
  assert.ok(seen.join('\n').includes('kappa'), 'the visible transcript is dreamed');
  assert.ok(!seen.join('\n').includes('SECRET-GMAIL'));
});

test('two chats in one run replacing the same fact chain onto each other: one stays active, none is orphaned', async () => {
  await indexFile(db, session('sup0', '2026-09-20', ['FACT: memhub เก็บ backup ไว้ที่ไดรฟ์ E ทุกคืน']));
  await run('sup-a');
  await indexFile(db, session('sup1', '2026-09-21', ['FACT: เปลี่ยนแทน memhub เก็บ backup ไว้ที่ไดรฟ์ F ทุกคืน']));
  await indexFile(db, session('sup2', '2026-09-22', ['FACT: เปลี่ยนแทน memhub เก็บ backup ไว้ที่ไดรฟ์ G ทุกคืน']));
  const r = await run('sup-b');
  assert.equal(r.stats.SUPERSEDE, 2, JSON.stringify(r.stats));
  const of = (s: string) => async () => (await factRows()).find((x) => x.source_uuids.some((u: string) => u.startsWith(`${s}-`)))!;
  const [e, f, g] = await Promise.all(['sup0', 'sup1', 'sup2'].map((s) => of(s)()));
  assert.deepEqual([e.status, f.status, g.status], ['superseded', 'superseded', 'active']);
  assert.equal(f.superseded_by, g.fid); // G replaced F, not the already-replaced E
});

test('a replacement of a rule stays a rule, whatever kind the model gave it (direct, review queue, approval of an older pending note)', async () => {
  const of = async (s: string) => (await factRows()).find((x) => x.source_uuids.some((u: string) => u.startsWith(`${s}-`)))!;
  const fmOf = (fid: string) => parseNote(readFileSync(join(MEMORY_VAULT, 'facts', notes('facts').find((f) => f.includes(fid))!), 'utf8')).fm;
  assert.deepEqual([inheritKind('decision', ['rule']), inheritKind('howto', ['rule']), inheritKind('fact', ['decision']), inheritKind('howto', ['decision']), inheritKind('decision', ['fact']), inheritKind('fact', [])],
    ['rule', 'rule', 'decision', 'howto', 'decision', 'fact']);

  // direct: a dream-recorded rule replaced by his newer words that pass A labelled "decision"
  await indexFile(db, session('k0', '2026-09-20', ['FACT: กฎ kindtest deploy ต้องรัน smoke ก่อนเสมอ']));
  await run('k-0');
  const rule = await of('k0');
  assert.equal(rule.kind, 'rule');
  await indexFile(db, session('k1', '2026-09-21', ['FACT: ตัดสินใจ แทน kindtest deploy ต้องรัน smoke ก่อนเสมอ เปลี่ยนเป็นรัน e2e']));
  const r = await run('k-a');
  assert.equal(r.stats.pending_review, 0, JSON.stringify(r.stats));
  const next = await of('k1');
  assert.equal((await of('k0')).superseded_by, next.fid);
  assert.equal(next.kind, 'rule', 'a "decision" that replaces a rule is the rule now');
  assert.ok((fmOf(next.fid).tags as string[]).includes('memhub/rule'));

  // review queue: his own rule; the proposal waits as a rule too
  saveNote('ลุงจืดสั่ง: kindtest snapshot เก็บ 14 วัน', { project: 'd:/demo', kind: 'rule', now: NOW });
  await indexVault(db, MEMORY_VAULT);
  await backfill(db, 8, () => {}).catch(() => 0); // as the dream does after each batch: a note without a vector ranks below the 12 neighbours it reads
  await indexFile(db, session('k2', '2026-09-22', ['FACT: ตัดสินใจ แทน kindtest snapshot เก็บ 14 วัน เปลี่ยนเป็น 30 วัน']));
  const rb = await run('k-b');
  assert.equal(rb.stats.pending_review, 1, JSON.stringify(rb.stats));
  const p = await of('k2');
  assert.deepEqual([p.status, p.kind], ['pending', 'rule']);

  // a pending note written before this rule existed still says "decision": he approves it → it becomes the rule
  const pRel = join('facts', notes('facts').find((f) => f.includes(p.fid))!);
  writeNote(pRel, { kind: 'decision', tags: (fmOf(p.fid).tags as string[]).map((t) => (t === 'memhub/rule' ? 'memhub/decision' : t)), status: 'active' });
  await indexVault(db, MEMORY_VAULT);
  await consolidate(db, NOW);
  const rows = await factRows();
  const done = rows.find((f) => f.fid === p.fid)!;
  assert.deepEqual([done.status, done.kind, done.review_target], ['active', 'rule', null]);
  assert.deepEqual((fmOf(p.fid).tags as string[]).filter((t) => t.startsWith('memhub/')), ['memhub/rule'], 'the kind tag follows the kind');
  assert.equal(rows.find((f) => f.fid === p.review_target)!.status, 'superseded');
});

test('the model\'s "project" scope is kept: a word like กฎกลาง inside a project fact does not make it global', async () => {
  await indexFile(db, session('sc1', '2026-09-23', ['FACT: demo backend: scopetest กฎกลางว่าแอปไหนรับเหตุการณ์ห้องอยู่ที่ไฟล์ client_app ยังไม่ได้ตั้งเป็นกฎกลางของทุกโปรเจกต์']));
  await run('sc-a');
  const f = (await factRows()).find((x) => x.source_uuids.some((u: string) => u.startsWith('sc1-')))!;
  const row = (await db.query(`SELECT scope, project FROM facts WHERE fid = $1`, [f.fid])).rows[0];
  assert.deepEqual([row.scope, row.project], ['project', 'd:/demo']);
  assert.ok(notes('facts').some((n) => n.includes(f.fid) && !n.startsWith('_global')));
});

// review queue answers on notes written straight to the vault (as the stale review queues them): a retire proposal and a
// proposal over a note he edited by hand
const putFact = (rel: string, fid: string, fm: Record<string, string>, text: string) =>
  writeNote(rel, { memhub: 'fact', id: fid, kind: 'rule', scope: 'project', project: 'd:/demo', owner: 'user', status: 'active',
    valid_at: '2026-09-01T00:00:00.000Z', created_at: '2026-09-01T00:00:00.000Z', ...fm }, text);
const statusOf = async (fid: string) => (await db.query(`SELECT s.status, f.superseded_by, f.review_target FROM facts f JOIN sources s ON s.id = f.source_id WHERE f.fid = $1`, [fid])).rows[0];

test('review queue: an accepted retire proposal retires his note and is used up (nothing new becomes current)', async () => {
  const old = 'facts/demo/Fae7e7e01 retiretest rule.md', prop = 'facts/demo/Fae7e7e02 retiretest proposal.md';
  putFact(old, 'Fae7e7e01', {}, 'retiretest: always run old_tool.py first\n');
  putFact(prop, 'Fae7e7e02', { status: 'pending', review_target: 'Fae7e7e01', review_op: 'retire' },
    'retiretest proposal: old_tool.py is gone\n\n- review:: RETIRE [[Fae7e7e01 retiretest rule]] — test\n');
  await indexVault(db, MEMORY_VAULT);
  await consolidate(db, NOW);
  assert.equal((await statusOf('Fae7e7e01')).status, 'active', 'a pending proposal changes nothing');
  writeNote(prop, { status: 'active' }); // he accepts it in Obsidian
  await indexVault(db, MEMORY_VAULT);
  await consolidate(db, NOW);
  assert.deepEqual(await statusOf('Fae7e7e01'), { status: 'superseded', superseded_by: null, review_target: null });
  assert.deepEqual(await statusOf('Fae7e7e02'), { status: 'superseded', superseded_by: null, review_target: null });
  assert.match(readFileSync(join(MEMORY_VAULT, old), 'utf8'), /always run old_tool\.py first/);
});

test('review queue: an accepted proposal over a note he edited by hand supersedes it; his text stays and it is still his edit', async () => {
  const old = 'facts/demo/Fae7e7e03 handtest rule.md', prop = 'facts/demo/Fae7e7e04 handtest proposal.md';
  putFact(old, 'Fae7e7e03', {}, 'handtest: deploy from d:/old/app\n');
  const path = join(MEMORY_VAULT, old);
  writeFileSync(path, readFileSync(path, 'utf8').replace('deploy from', 'deploy (his words) from'));
  putFact(prop, 'Fae7e7e04', { status: 'pending', review_target: 'Fae7e7e03' },
    'handtest: deploy (his words) from d:/new/app\n\n- review:: UPDATE [[Fae7e7e03 handtest rule]] — test\n');
  await indexVault(db, MEMORY_VAULT);
  writeNote(prop, { status: 'active' });
  await indexVault(db, MEMORY_VAULT);
  await consolidate(db, NOW);
  assert.deepEqual(await statusOf('Fae7e7e03'), { status: 'superseded', superseded_by: 'Fae7e7e04', review_target: null });
  assert.deepEqual(await statusOf('Fae7e7e04'), { status: 'active', superseded_by: null, review_target: null });
  const n = parseNote(readFileSync(path, 'utf8'));
  assert.match(n.body, /deploy \(his words\) from d:\/old\/app/);
  assert.notEqual(n.fm.body_sha, sha(n.body), 'still counts as his edit');
});

// ---- contradiction pass: his newer words against the older AI-only facts near them ----
// cos to vec(0): 0.5 → 0.89, 1.2 → 0.64; another `at` = another plane, cos 0 to the vectors of the test before
const vec = (x: number, at = 0) => `[${Array.from({ length: 1024 }, (_, i) => (i === at ? 1 : i === at + 1 ? x : 0)).join(',')}]`;
// model_ver = the embed model: the dream's own backfill then leaves these vectors alone, embedder reachable or not
const setVec = (fids: string[], x: number, at = 0) =>
  db.query(`UPDATE chunks c SET embedding = $2::halfvec, model_ver = $3 FROM facts f WHERE f.source_id = c.source_id AND f.fid = ANY($1)`, [fids, vec(x, at), EMBED_MODEL]);
/** A note the dream wrote from an assistant turn: AI-only (the turn it cites is no turn of his). */
const aiFact = (fid: string, name: string, text: string, fm: Record<string, string> = {}) =>
  writeNote(`facts/demo/${fid} ${name}.md`, { memhub: 'fact', id: fid, kind: 'fact', scope: 'project', project: 'd:/demo', status: 'active', run: 'contra-old',
    valid_at: '2026-09-01T00:00:00.000Z', created_at: '2026-09-01T00:00:00.000Z', source_uuids: [`${fid}-assistant-turn`], ...fm }, `${text}\n`);
const saved = (text: string, at: string, kind = 'decision') => {
  const rel = saveNote(text, { project: 'd:/demo', kind, now: new Date(at), reindex: false, commit: false });
  return String(parseNote(readFileSync(join(MEMORY_VAULT, rel), 'utf8')).fm.id);
};
const contraFrom = (iso: string) => db.query(`INSERT INTO state (k, v) VALUES ('dream:contra', jsonb_build_object('upto', $1::text))
  ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [iso]);

test('contradiction pass: his newer words retire the older AI-only facts they contradict; nothing else is asked or touched', async () => {
  await contraFrom('2026-09-25T06:00:00.000Z'); // the notes of the tests above are not this test's business
  const nFid = saved('contratest: บอทเล่น SHORT อย่างเดียว ไม่มีขา LONG', '2026-09-25T12:00:00Z');
  aiFact('Fc0a7a001', 'contratest pair', 'contratest: บอทเปิด LONG คู่กับ SHORT ทุกไม้');
  aiFact('Fc0a7a002', 'contratest record', 'contratest: backtest ขา LONG ขาดทุนช่วงทดสอบ'); // near, a record of what happened: asked, kept
  aiFact('Fc0a7a003', 'contratest far', 'contratest: บอทเปิด LONG คู่กับ SHORT ในบัญชีทดลอง'); // below the floor
  aiFact('Fc0a7a004', 'contratest newer', 'contratest: บอทเปิด LONG คู่กับ SHORT รอบใหม่', { valid_at: '2026-09-25T18:00:00.000Z' }); // newer than his words
  aiFact('Fc0a7a005', 'contratest other', 'contratest: บอทเปิด LONG คู่กับ SHORT อีกโปรเจกต์', { project: 'd:/other' });
  aiFact('Fc0a7a006', 'contratest pinned', 'contratest: บอทเปิด LONG คู่กับ SHORT ที่ปักหมุด', { pinned: 'true' });
  aiFact('Fc0a7a007', 'contratest edited', 'contratest: บอทเปิด LONG คู่กับ SHORT ที่เขาแก้');
  aiFact('Fc0a7a008', 'contratest rule', 'contratest: กฎยืน ห้ามพิมพ์รหัส, บอทเปิด LONG คู่กับ SHORT ตามกฎ', { kind: 'rule' }); // one clause changed: the rest still holds
  const edited = join(MEMORY_VAULT, 'facts/demo/Fc0a7a007 contratest edited.md');
  writeFileSync(edited, readFileSync(edited, 'utf8').replace('ที่เขาแก้', 'ที่เขาแก้เอง'));
  const hisOld = saved('contratest: บอทเปิด LONG คู่กับ SHORT ตามที่สั่งไว้เดิม', '2026-09-02T00:00:00Z'); // his own older words: not AI-only
  await indexVault(db, MEMORY_VAULT);
  await setVec([nFid], 0);
  await setVec(['Fc0a7a001', 'Fc0a7a002', 'Fc0a7a004', 'Fc0a7a005', 'Fc0a7a006', 'Fc0a7a007', 'Fc0a7a008', hisOld], 0.5);
  await setVec(['Fc0a7a003'], 1.2);

  const asked: LlmReq[] = [];
  const llm = async (req: LlmReq) => { if (!req.id.startsWith('V-')) asked.push(req); return fake(req); };
  const to = new Date('2026-09-26T00:00:00Z');
  const r = await contradicted(db, { llm, to, now: to });
  assert.deepEqual(r.pending, []);
  assert.equal(asked.length, 1);
  assert.match(asked[0].id, /^C-/);
  assert.match(asked[0].user, /^N1 \[decision, demo, valid 2026-09-25\]: contratest: บอทเล่น SHORT อย่างเดียว ไม่มีขา LONG\n  E\d \[fact, valid 2026-09-01\]: contratest: /);
  for (const w of ['ทุกไม้', 'ช่วงทดสอบ']) assert.ok(asked[0].user.includes(w), `asked about: ${w}`);
  for (const w of ['บัญชีทดลอง', 'รอบใหม่', 'อีกโปรเจกต์', 'ที่ปักหมุด', 'ที่เขาแก้', 'ตามกฎ', 'ตามที่สั่งไว้เดิม']) assert.ok(!asked[0].user.includes(w), `never asked about: ${w}`);
  assert.deepEqual(r.retired, [{ n: nFid, e: 'Fc0a7a001', why: 'test' }], 'the id it was never shown (E99) is ignored');
  const gone = (await db.query(`SELECT s.status, f.superseded_by, f.invalid_at FROM facts f JOIN sources s ON s.id = f.source_id WHERE f.fid = 'Fc0a7a001'`)).rows[0];
  assert.deepEqual([gone.status, gone.superseded_by, gone.invalid_at.toISOString()], ['superseded', nFid, '2026-09-25T12:00:00.000Z']);
  for (const fid of ['Fc0a7a002', 'Fc0a7a003', 'Fc0a7a004', 'Fc0a7a005', 'Fc0a7a006', 'Fc0a7a007', 'Fc0a7a008', hisOld, nFid])
    assert.equal((await statusOf(fid)).status, 'active', fid);
  assert.match(SchemaC.safeParse({ ops: [{ n: 'N1', stale: ['F1'] }] }).error!.issues[0].path.join('.'), /stale/);

  // a later run starts after the newest fact it judged: nothing new, no question
  const again = await contradicted(db, { llm, to: new Date('2026-09-26T01:00:00Z'), now: to });
  assert.deepEqual([asked.length, again.retired, again.pending], [1, [], []]);
});

test('contradiction pass: a files-runner dream asks it after the last batch; the rerun applies the answer and leaves later notes to the next run', async () => {
  await contraFrom('2026-09-26T06:00:00.000Z');
  const nFid = saved('contrarun: กฎใหม่ให้เล่น SHORT อย่างเดียว', '2026-09-26T12:00:00Z', 'rule');
  aiFact('Fc0a7b001', 'contrarun pair', 'contrarun: วิธีเล่นคือเปิด LONG คู่กับ SHORT', { kind: 'decision' }); // a decision the dream recorded yields to his newer words
  aiFact('Fc0a7b002', 'contrarun hedge', 'contrarun: ทุกไม้ต้องมี LONG คู่กับ SHORT เพื่อกันความเสี่ยง');
  await indexVault(db, MEMORY_VAULT);
  await setVec([nFid], 0, 2); // plane 2: the notes the test above left active are not near
  await setVec(['Fc0a7b001'], 0.5, 2);
  await setVec(['Fc0a7b002'], 1.2, 2); // far from the rule
  await indexFile(db, session('contrarun-1', '2026-09-26', ['FACT: contrarun ใช้พอร์ต 5999 สำหรับทดสอบ']));
  const dir = join(tmp, 'contrarun');
  const go = (now: string) => dream(db, { llm: filesRunner(dir), run: 'contrarun', force: true, now: new Date(now), log: () => {} });
  let r = await go('2026-09-27T00:00:00Z');
  for (let i = 0; i < 6 && r.status === 'pending' && !r.pending!.some((p) => p.startsWith('C-')); i++) { await answerAll(dir); r = await go('2026-09-27T00:00:00Z'); }
  assert.equal(r.status, 'pending');
  assert.equal(r.pending!.length, 1, 'every batch is promoted, then one question');
  assert.equal((await statusOf('Fc0a7b001')).status, 'active', 'asked, not answered yet');
  // he saves another note while the question waits: the pass is frozen with the plan, so the rerun asks nothing new
  const later = saved('contrarun: ไม่ต้องกันความเสี่ยงด้วยขา LONG แล้ว', '2026-09-27T00:30:00Z');
  await indexVault(db, MEMORY_VAULT);
  await setVec([later], 1.2, 2); // the same vector as Fc0a7b002
  await answerAll(dir);
  r = await go('2026-09-27T01:00:00Z');
  assert.match(r.pending!.join(), /^V-[^,]+$/, 'then one second look at what would go');
  assert.equal((await statusOf('Fc0a7b001')).status, 'active', 'nothing goes before the second look');
  await answerAll(dir);
  r = await go('2026-09-27T01:00:00Z');
  assert.equal(r.status, 'done');
  assert.equal(r.stats.RETIRE, 1, JSON.stringify(r.stats));
  assert.deepEqual(await statusOf('Fc0a7b001'), { status: 'superseded', superseded_by: nFid, review_target: null });
  assert.equal((await statusOf('Fc0a7b002')).status, 'active');
  const rec = readFileSync(join(process.env.MEMHUB_DREAM_RUNS!, 'contrarun.json'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  assert.deepEqual(rec.retired, [{ n: nFid, e: 'Fc0a7b001', why: 'test' }]);
  assert.deepEqual(rec.checks, [{ n: nFid, e: 'Fc0a7b001', verdict: 'replace', why: 'checked' }]);
  const next = await contradicted(db, { llm: fake, to: new Date('2026-09-27T02:00:00Z') });
  assert.deepEqual(next.retired, [{ n: later, e: 'Fc0a7b002', why: 'test' }], 'the note saved meanwhile is judged by the next run, not skipped');
});

// ---- second look: a stronger model compares a change with his own words before a note goes ----
const noteOf = (fid: string) => parseNote(readFileSync(join(MEMORY_VAULT, 'facts', notes('facts').find((f) => f.includes(fid))!), 'utf8'));
const bySession = async (s: string) => (await factRows()).find((x) => x.source_uuids.some((u: string) => u.startsWith(`${s}-`)));
/** Dream one more chat, keeping the requests of the second look. */
const lookAt = async (id: string, said: string[], llm = fake) => {
  const looks: LlmReq[] = [];
  await indexFile(db, session(id, '2026-09-24', said));
  const r = await dream(db, { llm: async (req) => { if (req.id.startsWith('V-')) looks.push(req); return llm(req); }, run: `look-${id}`, force: true, now: NOW, log: () => {} });
  return { looks, stats: r.stats };
};

test('second look: only a change that takes a note away is asked about, with his own lines; a confirmed one goes through', async () => {
  const first = await lookAt('look0', ['FACT: looktest ปลาวาฬ เก็บไฟล์ภาพที่ไดรฟ์ H']);
  assert.equal(first.looks.length, 0, 'an ADD takes nothing away');
  const old = (await bySession('look0'))!;
  const { looks, stats } = await lookAt('look1', ['ช่วยดูที่เก็บไฟล์ภาพของ looktest ให้หน่อย', 'FACT: เปลี่ยนแทน looktest ปลาวาฬ เก็บไฟล์ภาพที่ไดรฟ์ K']);
  assert.equal(looks.length, 1);
  assert.equal(looks[0].model, 'opus', 'a stronger model than the one that proposed it');
  assert.match(looks[0].user, /^V1 replace\nOLD \[fact, demo, valid 2026-09-2\d\]: looktest ปลาวาฬ เก็บไฟล์ภาพที่ไดรฟ์ H\n  U 2026-09-2\d: FACT: looktest ปลาวาฬ เก็บไฟล์ภาพที่ไดรฟ์ H\n  after: รับทราบครับ: FACT: looktest ปลาวาฬ เก็บไฟล์ภาพที่ไดรฟ์ H\nNEW \[fact, demo, /);
  assert.match(looks[0].user, /\n  before: …รับทราบครับ: ช่วยดูที่เก็บไฟล์ภาพของ looktest ให้หน่อย\n  U 2026-09-2\d: FACT: เปลี่ยนแทน looktest/, 'what the AI said before his line');
  assert.equal((await statusOf(old.fid)).status, 'superseded');
  assert.deepEqual([stats.SUPERSEDE, stats.kept_old, stats.misread], [1, 0, 0]);
  const rec = JSON.parse(readFileSync(join(process.env.MEMHUB_DREAM_RUNS!, 'look-look1.json'), 'utf8').trim());
  assert.deepEqual(rec.batches[0].checks, [{ n: 'N1', op: 'SUPERSEDE', e: old.fid, verdict: 'replace', why: 'checked' }]);

  // a proposal on a note he owns waits for his approval: nothing goes, nothing to check
  saveNote('ลุงจืดสั่ง: looktest นกฮูก สำรอง ข้อมูล ทุกคืน วันเสาร์', { project: 'd:/demo', kind: 'rule', now: NOW });
  await indexVault(db, MEMORY_VAULT);
  await backfill(db, 8, () => {}).catch(() => 0);
  const own = await lookAt('look2', ['FACT: เปลี่ยนแทน looktest นกฮูก สำรอง ข้อมูล ทุกคืน วันอาทิตย์']);
  assert.deepEqual([own.looks.length, own.stats.pending_review], [0, 1], JSON.stringify(own.stats));
});

test('second look: a one-time exception keeps the old note and stands beside it; a misread fact is not written; no verdict = the old note stays', async () => {
  await lookAt('keep0', ['FACT: looktest เต่าทอง ห้าม ส่งไฟล์ ออก นอกเครื่อง']);
  const rule = (await bySession('keep0'))!;
  const kept = await lookAt('keep1', ['FACT: เปลี่ยนแทน looktest เต่าทอง ส่งไฟล์ ออก นอกเครื่องได้ เฉพาะครั้งนี้']);
  assert.deepEqual([kept.stats.SUPERSEDE, kept.stats.ADD, kept.stats.kept_old], [0, 1, 1], JSON.stringify(kept.stats));
  assert.equal((await statusOf(rule.fid)).status, 'active');
  const beside = (await bySession('keep1'))!;
  assert.equal(beside.status, 'active');
  const { body } = noteOf(beside.fid);
  assert.match(body, new RegExp(`- related:: \\[\\[${rule.fid}`));
  assert.doesNotMatch(body, /supersedes::/);

  const wrong = await lookAt('miss1', ['FACT: เปลี่ยนแทน looktest เต่าทอง ส่งไฟล์ ออก นอกเครื่องได้เสมอ เข้าใจผิด']);
  assert.deepEqual([wrong.stats.SUPERSEDE, wrong.stats.ADD, wrong.stats.misread], [0, 0, 1], JSON.stringify(wrong.stats));
  assert.equal(await bySession('miss1'), undefined, 'he never said it: no note');
  assert.equal((await statusOf(rule.fid)).status, 'active');

  const silent = await lookAt('mute1', ['FACT: เปลี่ยนแทน looktest เต่าทอง ส่งไฟล์ ออก นอกเครื่องได้ทุกวันศุกร์'], (req) => (req.id.startsWith('V-') ? Promise.resolve({ checks: [] }) : fake(req)));
  assert.deepEqual([silent.stats.SUPERSEDE, silent.stats.kept_old], [0, 1], JSON.stringify(silent.stats));
  assert.equal((await statusOf(rule.fid)).status, 'active');
});

test('second look: a half outdated note is replaced by its corrected text; a correction without text, or one that changes nothing, keeps the note', async () => {
  await lookAt('fix0', ['FACT: looktest ปูเสฉวน เปิด พอร์ต 81 และ ห้าม ปิด ตัวเฝ้า']);
  const old = (await bySession('fix0'))!, text = 'looktest ปูเสฉวน เปิด พอร์ต 82 และ ห้าม ปิด ตัวเฝ้า';
  const { stats } = await lookAt('fix1', [`FACT: เปลี่ยนแทน looktest ปูเสฉวน เปิด พอร์ต 82 แก้บางส่วน «${text}»`]);
  assert.deepEqual([stats.SUPERSEDE, stats.UPDATE, stats.fixed, stats.kept_old], [0, 1, 1, 0], JSON.stringify(stats));
  const now = (await bySession('fix1'))!, was = await statusOf(old.fid);
  assert.deepEqual([was.status, was.superseded_by], ['superseded', now.fid]);
  const { fm, body } = noteOf(now.fid);
  assert.ok(body.startsWith(`${text}\n`), body);
  assert.match(body, new RegExp(`- supersedes:: \\[\\[${old.fid}`));
  assert.equal([fm.source_uuids].flat().length, 2, 'both chats stand behind the corrected text');

  for (const [i, t] of ['', text].entries()) {
    const r = await lookAt(`fix${i + 2}`, [`FACT: เปลี่ยนแทน looktest ปูเสฉวน เปิด พอร์ต 9${i} แก้บางส่วน «${t}»`]);
    assert.deepEqual([r.stats.SUPERSEDE, r.stats.UPDATE, r.stats.fixed, r.stats.kept_old], [0, 0, 0, 1], JSON.stringify(r.stats));
    assert.equal((await statusOf(now.fid)).status, 'active');
  }
});

test('second look: two chats changing the same note are told apart; the first one refused, the second still replaces the note itself', async () => {
  await lookAt('twice0', ['FACT: looktest หมึกยักษ์ ใช้ เครื่องพิมพ์ ชั้น 1']);
  const old = (await bySession('twice0'))!;
  await indexFile(db, session('twice1', '2026-09-24', ['FACT: เปลี่ยนแทน looktest หมึกยักษ์ ใช้ เครื่องพิมพ์ ชั้น 2 เฉพาะครั้งนี้']));
  const { looks } = await lookAt('twice2', ['FACT: เปลี่ยนแทน looktest หมึกยักษ์ ใช้ เครื่องพิมพ์ ชั้น 3']);
  assert.equal(looks.length, 1, 'one request for the batch');
  assert.match(looks[0].user, /\n\nV2 replace \(V1 changes the same OLD first: if it goes through, this one replaces its text too\)\n/);
  const [a, b] = [(await bySession('twice1'))!, (await bySession('twice2'))!];
  assert.deepEqual([a.status, b.status], ['active', 'active']);
  assert.equal((await statusOf(old.fid)).superseded_by, b.fid);
});

test('second look in the contradiction pass: a refused retirement stays, another of his facts may still retire the same note', async () => {
  await contraFrom('2026-09-28T06:00:00.000Z');
  const once = saved('lookcontra: เล่น SHORT ขาเดียว เฉพาะครั้งนี้', '2026-09-28T12:00:00Z');
  const now = saved('lookcontra: เล่น SHORT ขาเดียวตลอดไป', '2026-09-28T13:00:00Z');
  aiFact('Fc0a7c001', 'lookcontra pair', 'lookcontra: เปิด LONG คู่กับ SHORT ทุกไม้');
  aiFact('Fc0a7c002', 'lookcontra hedge', 'lookcontra: ต้องมี LONG คู่กับ SHORT เสมอ');
  await indexVault(db, MEMORY_VAULT);
  await setVec([once], 0, 4);
  await setVec(['Fc0a7c002'], -0.5, 4); // near the first fact only
  await setVec(['Fc0a7c001'], 0.5, 4);
  await setVec([now], 1, 4);
  const to = new Date('2026-09-29T00:00:00Z');
  const r = await contradicted(db, { llm: fake, to, now: to });
  assert.deepEqual(r.checks.map((c) => [c.n, c.e, c.verdict]).sort(), [[once, 'Fc0a7c001', 'keep'], [once, 'Fc0a7c002', 'keep'], [now, 'Fc0a7c001', 'replace']].sort());
  assert.deepEqual(r.retired, [{ n: now, e: 'Fc0a7c001', why: 'test' }]);
  assert.equal((await statusOf('Fc0a7c001')).superseded_by, now);
  assert.equal((await statusOf('Fc0a7c002')).status, 'active');
});

test('second look in the contradiction pass: a half outdated note is corrected in its own place and stays an AI note; the later correction wins', async () => {
  await contraFrom('2026-09-29T06:00:00.000Z');
  const text = 'lookfix: เปิด LONG คู่กับ SHORT ครั้งละ 3 ไม้ และหยุดเมื่อขาดทุน 5%';
  const first = saved('lookfix: ครั้งละ 2 ไม้ แก้บางส่วน «lookfix: เปิด LONG คู่กับ SHORT ครั้งละ 2 ไม้»', '2026-09-29T12:00:00Z');
  const last = saved(`lookfix: ครั้งละ 3 ไม้ แก้บางส่วน «${text}»`, '2026-09-29T13:00:00Z');
  aiFact('Fc0a7f001', 'lookfix pair', 'lookfix: เปิด LONG คู่กับ SHORT ครั้งละ 1 ไม้ และหยุดเมื่อขาดทุน 5%');
  await indexVault(db, MEMORY_VAULT);
  await setVec([first, last, 'Fc0a7f001'], 0, 5);
  aiFact('Fc0a7f002', 'lookfix gone', 'lookfix: เปิด LONG คู่กับ SHORT ทุกวันจันทร์');
  await indexVault(db, MEMORY_VAULT);
  await setVec(['Fc0a7f002'], 0, 5);
  rmSync(join(MEMORY_VAULT, 'facts/demo/Fc0a7f002 lookfix gone.md')); // he deletes the file before the round ends
  const to = new Date('2026-09-30T00:00:00Z'), users: string[] = [];
  const r = await contradicted(db, { llm: (req) => (req.id.startsWith('V-') && users.push(req.user), fake(req)), to, now: to, run: 'fix-run' });
  assert.match(users[0], /^V1 retire\n[\s\S]*\n\nV3 retire \(V1 changes the same OLD first/);
  const by = r.retired[0]?.by;
  assert.deepEqual(r.retired, [{ n: last, e: 'Fc0a7f001', why: 'test', by }]);
  assert.equal((await statusOf('Fc0a7f001')).superseded_by, by);
  const { fm, body } = noteOf(by!), old = noteOf('Fc0a7f001').fm;
  assert.ok(body.startsWith(`${text}\n`), body);
  assert.match(body, new RegExp(`- supersedes:: \\[\\[Fc0a7f001.*\\n- related:: \\[\\[${last}`));
  assert.deepEqual([fm.status, fm.kind, fm.project, fm.source_uuids, fm.run], ['active', old.kind, old.project, old.source_uuids, 'fix-run']);
  assert.equal((await statusOf(last)).status, 'active', 'his own note stays beside it');
  assert.equal(notes('facts').some((f) => f.includes('Fc0a7f002')), false, 'a deleted note is not written again');
});

test('dream-files answer: a second look must answer every change; the unpack line names the model it needs', () => {
  const base = join(tmp, 'V-1'), cli = (...a: string[]) => {
    try { return execFileSync(process.execPath, ['scripts/dream-files.ts', ...a], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' }); }
    catch (e) { return (e as { stderr: string }).stderr; }
  };
  writeFileSync(`${base}.request.json`, JSON.stringify({ id: 'V-1', system: 's', user: 'V1 merge\nOLD [fact]: a\n\nV2 replace (V1 changes the same OLD first)\nOLD [fact]: b', schema: {}, model: 'opus' }));
  assert.match(cli('unpack', `${base}.request.json`), /model: opus/);
  const answer = (checks: unknown[]) => { writeFileSync(`${base}.answer.json`, JSON.stringify({ checks })); return cli('answer', `${base}.request.json`, `${base}.answer.json`); };
  assert.match(answer([{ v: 'V1', why: 'w', verdict: 'replace' }]), /NO VERDICT for: V2/);
  assert.match(answer([{ v: 'V1', verdict: 'keep' }, { v: 'V9', verdict: 'keep' }]), /UNKNOWN IDS.*V9/);
  assert.match(answer([{ v: 'V1', verdict: 'keep' }, { v: 'V2', verdict: 'maybe' }]), /SCHEMA ERRORS/);
  assert.match(answer([{ v: 'V1', verdict: 'fix' }, { v: 'V2', verdict: 'fix', text: 'b2' }]), /FIX WITHOUT text: V1/);
  assert.match(answer([{ v: 'V1', why: 'w', verdict: 'replace' }, { v: 'V2', verdict: 'misread' }]), /^ok/);
});
