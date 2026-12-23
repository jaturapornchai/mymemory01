// 1) sync: copy live ~/.claude/projects into the append-only archive (never deletes, never overwrites history)
// 2) index: archive JSONL → redact → turns + chunks (idempotent: unchanged files skipped, rows keyed by uuid / content hash)
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type pg from 'pg';
import { GOOGLE_HIT, isHeadless, mayHub, parseClaude, parseSubagent, type Msg } from './claude.ts';
import { chunkTurns, CHUNKER_VER, type Turn } from './chunk.ts';
import { PRIVATE_TOOLS } from './guard.ts';
import { redact, REDACT_VER, redactPersonal, stripPrivate } from './redact.ts';
import { bigramRuns, bigramTsvector, toTsvector, words } from './thai.ts';
import * as antigravity from './tools/antigravity.ts';
import * as codex from './tools/codex.ts';
import * as gemini from './tools/gemini.ts';
import * as github from './tools/github.ts';
import * as google from './tools/google.ts';
import * as googleTimeline from './tools/google-timeline.ts';
import * as lmstudio from './tools/lmstudio.ts';
import * as zcode from './tools/zcode.ts';
import * as kimi from './tools/kimi.ts';

const HOME = homedir();
export const LIVE_DIR = process.env.MEMHUB_LIVE_DIR ?? join(HOME, '.claude', 'projects');
export const ARCHIVE_DIR = process.env.MEMHUB_ARCHIVE_DIR ?? join(HOME, 'ai-archive', 'raw', 'claude', 'projects');
// Other AI apps (src/tools/*.ts) archive into <root>/<tool>; tests that move the Claude archive move this too.
export const ARCHIVE_ROOT = process.env.MEMHUB_ARCHIVE_ROOT ??
  (process.env.MEMHUB_ARCHIVE_DIR ? dirname(process.env.MEMHUB_ARCHIVE_DIR) : join(HOME, 'ai-archive', 'raw'));
export const SNAPSHOT_DIRS = [join(HOME, 'ai-archive', 'raw', 'claude-projects-2026-10-01')];
// Comma-separated project prefixes that must never be indexed, e.g. "d:/secret-client,c:/x".
const EXCLUDE = (process.env.MEMHUB_EXCLUDE_PROJECTS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export function* walk(dir: string): Generator<string> {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

/** Lines split on \n only: readline also breaks on U+2028/U+2029, which serde_json leaves raw inside strings. */
export async function* readLines(path: string) {
  const input = createReadStream(path, { encoding: 'utf8', highWaterMark: 1 << 22 });
  let rest = '';
  try {
    for await (const chunk of input as AsyncIterable<string>) {
      if (!chunk.includes('\n')) { rest += chunk; continue; } // 30 MB lines: only the new chunk is scanned
      const parts = chunk.split('\n');
      parts[0] = rest + parts[0];
      rest = parts.pop()!;
      yield* parts;
    }
    if (rest) yield rest;
  } finally { input.destroy(); }
}

// ---------------- archive sync ----------------

function copy(file: string, dst: string, s: ReturnType<typeof statSync>) {
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(file, dst);
  utimesSync(dst, s.atime, s.mtime);
}

export const archivePath = (liveFile: string) => join(ARCHIVE_DIR, relative(LIVE_DIR, liveFile));

const BLOCK = 1 << 24; // 16 MB: Codex rollouts reach 1 GB, never load a whole file to compare/copy it
/** Does file `a` start with the first `n` bytes of file `b`? */
function hasPrefix(a: string, b: string, n: number) {
  const fa = openSync(a, 'r'), fb = openSync(b, 'r');
  try {
    const x = Buffer.allocUnsafe(Math.min(BLOCK, n)), y = Buffer.allocUnsafe(Math.min(BLOCK, n));
    for (let pos = 0; pos < n;) {
      const k = readSync(fb, y, 0, Math.min(BLOCK, n - pos), pos);
      if (k <= 0 || readSync(fa, x, 0, k, pos) !== k || !x.subarray(0, k).equals(y.subarray(0, k))) return false;
      pos += k;
    }
    return true;
  } finally { closeSync(fa); closeSync(fb); }
}
/** Append bytes [from, to) of `src` to `dst`. */
function appendRange(src: string, dst: string, from: number, to: number) {
  const fs = openSync(src, 'r'), fd = openSync(dst, 'a');
  try {
    const buf = Buffer.allocUnsafe(Math.min(BLOCK, to - from));
    for (let pos = from; pos < to;) {
      const k = readSync(fs, buf, 0, Math.min(BLOCK, to - pos), pos);
      if (k <= 0) break;
      writeSync(fd, buf, 0, k);
      pos += k;
    }
  } finally { closeSync(fs); closeSync(fd); }
}

export type SyncResult = 'copied' | 'appended' | 'replaced' | 'conflicts' | 'unchanged';
/**
 * Copy one live file to its archive path: new → copy, grown with the old bytes as prefix → append the tail,
 * rewritten → keep the old copy as <dst>.<mtime>.bak (keepOld) or overwrite it (metadata: latest wins).
 */
export function syncFile(file: string, dst: string, keepOld = true): SyncResult {
  const s = statSync(file);
  if (!existsSync(dst)) return copy(file, dst, s), 'copied';
  const d = statSync(dst);
  if (s.size === d.size && Math.abs(s.mtimeMs - d.mtimeMs) < 2) return 'unchanged';
  if (s.size >= d.size && hasPrefix(file, dst, d.size)) {
    if (s.size > d.size) appendRange(file, dst, d.size, s.size);
    utimesSync(dst, s.atime, s.mtime);
    return s.size > d.size ? 'appended' : 'unchanged';
  }
  if (keepOld) renameSync(dst, `${dst}.${Math.round(d.mtimeMs)}.bak`);
  copy(file, dst, s);
  return keepOld ? 'conflicts' : 'replaced';
}

/** Copy one live Claude file into the archive: transcripts keep rewritten versions, metadata: latest wins. */
export const syncOne = (file: string) => syncFile(file, archivePath(file), file.endsWith('.jsonl'));

export function syncArchive() {
  const stats = { copied: 0, appended: 0, replaced: 0, conflicts: 0, unchanged: 0 };
  // Snapshots only seed files the archive doesn't have yet (live copies are newer).
  for (const src of SNAPSHOT_DIRS) {
    for (const file of walk(src)) {
      const dst = join(ARCHIVE_DIR, relative(src, file));
      if (!existsSync(dst)) { copy(file, dst, statSync(file)); stats.copied++; }
    }
  }
  for (const file of walk(LIVE_DIR)) stats[syncOne(file)]++;
  const tools: Record<string, Record<string, number | string> | string> = {};
  for (const t of enabledTools()) { // one broken app never stops the others
    try { tools[t.tool] = t.sync(join(ARCHIVE_ROOT, t.tool)); } catch (e) { tools[t.tool] = `failed: ${(e as Error).message}`; }
  }
  return { ...stats, tools };
}
/** A source's sync threw or stopped early (Google token refresh, rate limit): health:sync records a failure (cli.ts). */
export const syncFailed = (tools: ReturnType<typeof syncArchive>['tools']) =>
  Object.values(tools).some((v) => (typeof v === 'string' ? v.startsWith('failed') : 'stopped' in v));

// ---------------- other AI apps ----------------

/** One archived session of another AI app. msgs[].uuid must be globally unique and stable across re-parses. */
export type Parsed = { sessionId: string; cwd?: string; kind?: 'main' | 'subagent' | 'headless' | 'doc'; msgs: Msg[] }; // headless = run by a script/another AI, doc = not a chat (GitHub): searchable, never dreamed
/** src/tools/<tool>.ts: live history → ARCHIVE_ROOT/<tool> (append-only, never deletes) → sessions. */
export type ToolModule = {
  tool: string;                                      // sources.tool
  sync(archiveDir: string): Record<string, number | string>;  // copy/export new live data (syncFile); counts (+ skipped/stopped reason) for the log
  isTranscript(path: string): boolean;               // which archived files to index
  parse(path: string): Promise<Parsed | null>;       // null = junk / nothing worth remembering
};
export const TOOLS: ToolModule[] = [codex, gemini, antigravity, zcode, lmstudio, kimi, github, google, googleTimeline];
// Keep disabled parsers registered for toolFor so an explicit import never falls back to Claude.
const enabled = (t: ToolModule) => process.env.MEMHUB_PRIVATE_SOURCES !== '0' || !PRIVATE_TOOLS.has(t.tool);
export const enabledTools = () => TOOLS.filter(enabled);

/** sha256 of a file in blocks (archived sessions can be 1 GB). */
function fileSha(path: string) {
  const h = createHash('sha256'), fd = openSync(path, 'r'), buf = Buffer.allocUnsafe(BLOCK);
  try { for (let k; (k = readSync(fd, buf, 0, BLOCK, null)) > 0;) h.update(buf.subarray(0, k)); } finally { closeSync(fd); }
  return h.digest('hex');
}

/** A command an AI ran: a compact tool-call line of a shell tool (claude.ts [Bash], codex/gemini/antigravity [shell]). */
export const CMD_LINE = /^(?:[A-Z]: )?\[(?:Bash|shell|PowerShell)\] /m;
// ลุงจืด 2026-10-18: "deploy" must find the chat that ran scp + systemctl restart though none of its lines says deploy
const OPS_RUN = /\b(?:scp|rsync|pm2|systemctl\s+restart|docker[ -]compose\s+up|nginx\s+-s\s+reload)\b/i;
/** A chunk's words (tsvector text); a chunk that ran a deploy/service command also holds `deploy` and `service`, first:
 *  toTsvector keeps only the first MAX_POS positions. */
export const chunkWords = (header: string, text: string) =>
  toTsvector([...(CMD_LINE.test(text) && OPS_RUN.test(text) ? ['deploy', 'service'] : []), ...words(`${header}\n${text}`)]);

/** import <file>: the app whose parser owns an archived file (undefined = a Claude transcript). parseClaude on another app's
 *  log finds no turns, and store() then drops that source's chunks. */
export const toolFor = (path: string) => TOOLS.find((t) => {
  const r = relative(join(ARCHIVE_ROOT, t.tool), resolve(path));
  return !!r && !r.startsWith('..') && !isAbsolute(r) && t.isTranscript(path);
});

export async function indexToolFile(db: pg.Pool, t: ToolModule, path: string, force = false): Promise<'skip' | 'excluded' | 'indexed' | 'empty'> {
  if (!enabled(t)) return 'excluded';
  const st = statSync(path);
  const old = (await db.query('SELECT id, size, mtime_ms, sha256 FROM sources WHERE path = $1', [path])).rows[0];
  if (!force && old && Number(old.size) === st.size && Number(old.mtime_ms) === Math.round(st.mtimeMs)) return 'skip';
  const hash = fileSha(path);
  if (!force && old && old.sha256 === hash) {
    await db.query('UPDATE sources SET mtime_ms = $2 WHERE id = $1', [old.id, Math.round(st.mtimeMs)]);
    return 'skip';
  }
  const p = await t.parse(path);
  const project = p?.cwd ? await canonicalProject(db, p.cwd) : '';
  if (!p?.msgs.length || EXCLUDE.some((x) => project.startsWith(x)) || await isForgotten(db, p.sessionId, project)) {
    if (old) await db.query('DELETE FROM sources WHERE id = $1', [old.id]);
    return p?.msgs.length ? 'excluded' : 'empty';
  }
  const turns = p.msgs.map((m, i) => ({ uuid: m.uuid, parentUuid: m.parentUuid, seq: i, role: m.role, ts: m.ts, text: clean(m.text, PRIVATE_TOOLS.has(t.tool)) }));
  await store(db, {
    tool: t.tool, path, kind: p.kind ?? 'main', sessionId: p.sessionId, project, size: st.size, mtimeMs: st.mtimeMs, sha256: hash,
    label: `${projectName(project) || '(no project)'} · ${t.tool}`, isSub: p.kind === 'subagent',
    replace: !!old, // exports/JSON docs are rewritten, not appended: re-insert (uuids are stable, so facts still resolve)
  }, turns);
  return 'indexed';
}

// ---------------- index ----------------

const roots = new Map<string, string>();
let projMapCache: Record<string, string> | null = null;
const SCRATCH_NAMES = new Set(['tmp', 'temp', 'test', 'test01', 'test02', 'new folder', 'verify', 'worktrees', 'src', 'app', 'ui', 'web', 'docs', 'scripts', 'dist', 'build', 'out']);

/** owner/repo (lowercase) of a github.com remote origin in dir/.git/config. */
export function gitOrigin(dir: string): string | null {
  try {
    const remote = /\[remote "origin"\]([^[]*)/.exec(readFileSync(join(dir, '.git', 'config'), 'utf8'))?.[1];
    const url = remote && /^\s*url\s*=\s*(.+)$/m.exec(remote)?.[1];
    return url ? github.remoteRepo(url) : null;
  } catch { return null; }
}

export function clearProjectCache() { roots.clear(); projMapCache = null; chainCache.clear(); }

export function projectMap(): Record<string, string> {
  if (projMapCache && process.env.MEMHUB_PROJECT_MAP === undefined) return projMapCache;
  const m: Record<string, string> = {};
  // 1) Auto-discovered GitHub repo -> canonical local clone (skip default ~/ai-archive in hermetic test schemas)
  if (!process.env.MEMHUB_PG_SCHEMA || process.env.MEMHUB_ARCHIVE_ROOT || process.env.MEMHUB_ARCHIVE_DIR) {
    try { Object.assign(m, JSON.parse(readFileSync(join(ARCHIVE_ROOT, 'github', '_local.json'), 'utf8'))); } catch {}
    try { Object.assign(m, JSON.parse(readFileSync(join(ARCHIVE_ROOT, '_projects.json'), 'utf8'))); } catch {}
  }
  for (const pair of (process.env.MEMHUB_PROJECT_MAP ?? '').split(',')) {
    const eq = pair.indexOf('=');
    if (eq > 0) m[pair.slice(0, eq).trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()] =
      pair.slice(eq + 1).trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  return (projMapCache = m);
}

/** Project = the repo a cwd belongs to: Claude/git worktrees → their main repo, subdirs → nearest git root, git remote/alias → canonical project. */
export function normProject(cwd: string): string {
  const p = cwd.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase().replace(/\/\.claude\/worktrees\/[^/]+(?:\/.*)?$/, '');
  let root = roots.get(p);
  if (root === undefined || process.env.MEMHUB_PROJECT_MAP !== undefined) {
    root = p;
    for (let d = p; d.includes('/'); d = d.slice(0, d.lastIndexOf('/'))) {
      if (existsSync(`${d}/.git`)) {
        root = d;
        try {
          if (statSync(`${d}/.git`).isFile()) { // git worktree (.ao, git worktree add, etc.): gitdir: <main>/.git/worktrees/<name>
            const gd = /^gitdir:\s*(.+)$/im.exec(readFileSync(`${d}/.git`, 'utf8'))?.[1]?.trim();
            const full = gd ? resolve(d, gd).replace(/\\/g, '/').toLowerCase() : '';
            const wt = full.indexOf('/.git/worktrees/');
            if (wt > 0) root = full.slice(0, wt);
          }
        } catch {}
        break;
      }
    }
    const map = projectMap();
    if (map[root]) root = map[root];
    else {
      const repo = gitOrigin(root);
      if (repo && map[repo]) root = map[repo];
    }
    roots.set(p, root);
  }
  return root;
}
/** A normProject() result and the folders above it, nearest first, on whole path segments (d:/app is not above d:/apple/x).
 *  Stops below a drive root and c:/tmp: catch-alls (d: has its own facts) whose facts are not about the folders under them. */
export function projectChain(project: string): string[] {
  const chain = [project];
  for (let d = project; d.lastIndexOf('/') > 0;) {
    d = d.slice(0, d.lastIndexOf('/'));
    if (/^[a-z]:$/.test(d) || d === 'c:/tmp') break;
    chain.push(d);
  }
  return chain;
}
export const projectName = (p: string) => p.split(/[/\\]/).filter(Boolean).at(-1) ?? p;
const HOME_PROJECT = HOME.replace(/\\/g, '/').toLowerCase();
/** A catch-all folder (drive root, c:/tmp, home and above): chats there are about anything, not about the folders under it. */
export const catchAll = (p: string) => !p || /^[a-z]:\/?$/.test(p) || p === 'c:/tmp' || p === HOME_PROJECT || HOME_PROJECT.startsWith(p + '/');
/** p and the folders above it that are one project with it (sameTree), nearest first. */
export const projectTree = (p: string) => [p, ...projectChain(p).slice(1).filter((d) => !catchAll(d))];
const normTree = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
/** One project tree: a is b, a folder above it or one below it, on whole segments (catch-alls never span). Search ranking,
 *  CONFLICT and lint all use it. ลุงจืด 2026-10-18: a session in D:\botstery\stories\x works on botstery. */
export const sameTree = (a: string, b: string) => {
  const x = normTree(a), y = normTree(b);
  return x === y || (!!x && y.startsWith(x + '/') && !catchAll(x)) || (!!y && x.startsWith(y + '/') && !catchAll(y));
};

const chainCache = new Map<string, { at: number; out: string[] }>(), knownProjects = new Set<string>();
/**
 * Expand projectChain(normProject(cwd)) with cross-machine / moved-folder equivalents from the DB:
 *  1) state 'project:aliases' (explicit path or git remote alias shared across machines via Postgres),
 *  2) sources where tool = 'github' and session_id = 'github:<owner>/<repo>' (links a clone on another machine, even under a different folder name),
 *  3) existing root projects in sources/facts with the same projectName(p) (when p is not a subfolder of another known project and not a scratch dir).
 */
export async function resolveProjectChain(db: pg.Pool, cwdOrProject: string, onlyCanonical = false): Promise<string[]> {
  const p = normProject(cwdOrProject);
  const chain = projectChain(p);
  if (!p || p.startsWith('obsidian/') || p.startsWith('github/') || p.startsWith('google/') || /^[a-z]:$/.test(p) || p === 'c:/tmp') return chain;
  const repo = gitOrigin(p);
  const ck = `${process.env.MEMHUB_PG_SCHEMA ?? ''}|${onlyCanonical ? 1 : 0}|${p}|${repo ?? ''}`;
  const hit = chainCache.get(ck);
  if (hit && Date.now() - hit.at < 15_000) return hit.out;
  const name = projectName(p);
  const parents = chain.slice(1);
  try {
    const r = await db.query(
      `WITH known AS (
         SELECT project, count(*)::int n FROM sources WHERE project <> '' AND project !~ '^[a-z]:$' AND project <> 'c:/tmp' AND project NOT LIKE 'obsidian/%' AND project NOT LIKE 'github/%' AND project NOT LIKE 'google/%' GROUP BY 1
         UNION ALL
         SELECT project, 1 FROM facts WHERE coalesce(project, '') <> '' AND project !~ '^[a-z]:$' AND project <> 'c:/tmp' AND project NOT LIKE 'obsidian/%' AND project NOT LIKE 'github/%' GROUP BY 1
       ),
       agg AS (SELECT project, sum(n)::int n FROM known GROUP BY 1),
       cur AS (SELECT coalesce((SELECT n FROM agg WHERE project = $1), 0) n),
       al AS (SELECT coalesce(v->>$1, CASE WHEN $2::text IS NOT NULL THEN v->>$2 END, v->>$3) target FROM state WHERE k = 'project:aliases'),
       rev_al AS (
         SELECT lower(key) AS project FROM state, jsonb_each_text(v)
         WHERE k = 'project:aliases' AND lower(key) LIKE '%/%'
           AND (lower(value) = $1 OR lower(value) = (SELECT lower(target) FROM al WHERE target IS NOT NULL LIMIT 1))
       ),
       gh AS (SELECT project FROM sources WHERE $2::text IS NOT NULL AND tool = 'github' AND lower(session_id) = 'github:' || $2 AND project NOT LIKE 'github/%' LIMIT 1),
       same AS (
         SELECT a.project, (a.n > (SELECT n FROM cur) OR (a.n = (SELECT n FROM cur) AND length(a.project) < length($1))) canon FROM agg a
         WHERE $4::bool AND a.project <> $1
           AND (a.project = $3 OR right(a.project, length($3) + 1) = '/' || $3
                OR (length($3) >= 4 AND regexp_replace(proj_basename(a.project), '[-_]', '', 'g') = regexp_replace($3, '[-_]', '', 'g')))
           AND NOT EXISTS (SELECT 1 FROM agg par WHERE par.project = ANY($5::text[]))
           AND NOT EXISTS (SELECT 1 FROM agg par WHERE par.project <> a.project AND starts_with(a.project, par.project || '/'))
         ORDER BY a.n DESC, length(a.project) ASC
       )
       SELECT target AS p, true canon FROM al WHERE target IS NOT NULL
       UNION ALL SELECT project, true FROM gh
       UNION ALL SELECT project, canon FROM same
       UNION ALL SELECT project, false FROM rev_al`,
      [p, repo, name, !SCRATCH_NAMES.has(name), parents],
    );
    const out = [p];
    for (const row of r.rows) if (row.p && (!onlyCanonical || row.canon) && !out.includes(row.p)) out.push(row.p);
    for (const par of parents) if (!out.includes(par)) out.push(par);
    chainCache.set(ck, { at: Date.now(), out });
    return out;
  } catch { return chain; }
}

/** Canonical project path for cwdOrProject: resolves worktrees, git remote origin, state 'project:aliases', or established root project with the same name. */
export async function canonicalProject(db: pg.Pool, cwdOrProject: string): Promise<string> {
  const p = normProject(cwdOrProject);
  const chain = await resolveProjectChain(db, p, true);
  const parents = new Set(projectChain(p).slice(1));
  return chain.find((x) => x !== p && !parents.has(x)) ?? p;
}
/** Text as the index may hold it: no <private>, no secrets; personal = redactPersonal first (Claude-only Google sources). */
export const clean = (t: string, personal = false) => { // PG text can't hold NUL
  const s = stripPrivate(t.replaceAll('\u0000', ''));
  return redact(personal ? redactPersonal(s).text : s).text;
};

/** A new redact rule never cleans rows indexed before it (memory_search returns stored text as is). redact.ts changed →
 *  every source whose stored text the current rules would still change gets size -1, so this sync's index pass re-imports it
 *  from the raw archive. Code chunks and the search log have no raw file: recleanInPlace. ponytail: file hash (a comment edit rescans too), known list included; a relaxed rule's old markers stay: import --force. */
export async function requeueUnredacted(db: pg.Pool): Promise<number | 'unchanged'> {
  const ver = REDACT_VER;
  if ((await db.query(`SELECT v->>'ver' v FROM state WHERE k = 'redact'`)).rows[0]?.v === ver) return 'unchanged';
  const dirty = new Set<string>(), PAGE = 5000;
  for (const [table, key, col] of [['turns', 'uuid', 'text_redacted'], ['chunks', 'id', 'text']]) {
    for (let after = ''; ;) { // keyset pages: never a whole table in memory
      const { rows } = await db.query(`SELECT ${key} k, source_id s, ${col} x FROM ${table} WHERE ${key} > $1 ORDER BY ${key} LIMIT ${PAGE}`, [after]);
      for (const r of rows) if (redact(r.x).text !== r.x) dirty.add(r.s);
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1].k;
    }
  }
  if (dirty.size) await db.query(`UPDATE sources SET size = -1, sha256 = '' WHERE id = ANY($1::bigint[])`, [[...dirty]]);
  const rewritten = await recleanInPlace(db);
  await db.query(`INSERT INTO state (k, v) VALUES ('redact', jsonb_build_object('ver', $1::text, 'requeued', $2::int, 'rewritten', $3::int, 'at', now()))
    ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [ver, dirty.size, rewritten]);
  return dirty.size;
}

/** Stored text with no raw file to re-import from (a code chunk hangs on a git blob, the search log on nothing): the current
 *  rules rewrite the rows they would still change, in place. */
async function recleanInPlace(db: pg.Pool): Promise<number> {
  const PAGE = 5000;
  let n = 0;
  for (let blob = '', line0 = -1; ;) {
    const { rows } = await db.query('SELECT blob, line0, text FROM code_chunks WHERE (blob, line0) > ($1, $2) ORDER BY blob, line0 LIMIT $3', [blob, line0, PAGE]);
    const d = rows.map((r) => ({ ...r, next: redact(r.text).text })).filter((r) => r.next !== r.text);
    if (d.length) await db.query(`UPDATE code_chunks c SET text = v.t, words = v.w::tsvector
      FROM unnest($1::text[], $2::int[], $3::text[], $4::text[]) v(b, l, t, w) WHERE c.blob = v.b AND c.line0 = v.l`,
      [d.map((r) => r.blob), d.map((r) => r.line0), d.map((r) => r.next), d.map((r) => toTsvector(words(r.next)))]);
    n += d.length;
    if (rows.length < PAGE) break;
    ({ blob, line0 } = rows.at(-1));
  }
  for (let after = '0'; ;) {
    const { rows } = await db.query('SELECT id, query FROM access_log WHERE id > $1 AND query IS NOT NULL ORDER BY id LIMIT $2', [after, PAGE]);
    const d = rows.map((r) => ({ id: r.id, next: redact(r.query).text, was: r.query })).filter((r) => r.next !== r.was);
    if (d.length) await db.query('UPDATE access_log a SET query = v.q FROM unnest($1::bigint[], $2::text[]) v(id, q) WHERE a.id = v.id', [d.map((r) => r.id), d.map((r) => r.next)]);
    n += d.length;
    if (rows.length < PAGE) break;
    after = rows.at(-1).id;
  }
  return n;
}

export type SourceMeta = {
  tool: string; path: string; kind: string; sessionId: string; project: string;
  size: number; mtimeMs: number; sha256: string;
  label: string;      // shown in chunk headers (project name / vault+note)
  replace: boolean;   // delete this source's old turns first (rewritten file, edited note)
  isSub?: boolean;
  hideAs?: string | null; // a chat that quoted a Claude-only hit: that private tool (sticky, never cleared by a re-index)
};
export type StoredTurn = Turn & { parentUuid: string | null };

/** Upsert one source with its (already redacted) turns + chunks in one transaction. Returns source id. */
export async function store(db: pg.Pool, m: SourceMeta, turns: StoredTurn[], inTx?: (c: pg.PoolClient, sourceId: string) => Promise<void>) {
  const seen = new Set<string>(); // same text twice in one source = one chunk (its first place), as ON CONFLICT DO NOTHING kept it
  const chunks = chunkTurns(turns, m.label).filter((k) => !seen.has(k.id) && !!seen.add(k.id));
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [m.path]); // concurrent hooks on one file
    const src = await c.query(
      `INSERT INTO sources (tool, path, kind, session_id, project, size, mtime_ms, sha256, hide_as)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (path) DO UPDATE SET size = EXCLUDED.size, mtime_ms = EXCLUDED.mtime_ms, sha256 = EXCLUDED.sha256,
         kind = EXCLUDED.kind, session_id = EXCLUDED.session_id, project = EXCLUDED.project, imported_at = now(), hide_as = coalesce(sources.hide_as, EXCLUDED.hide_as)
       RETURNING id`,
      [m.tool, m.path, m.kind, m.sessionId, m.project, m.size, Math.round(m.mtimeMs), m.sha256, m.hideAs ?? null],
    );
    const sourceId = src.rows[0].id;
    if (m.replace) await c.query('DELETE FROM turns WHERE source_id = $1', [sourceId]);
    // appended file re-parsed by a changed parser (a turn dropped or added mid-file): rows whose seq moved are re-inserted,
    // so turns keep the numbering the chunks use
    else await c.query(`DELETE FROM turns t WHERE t.source_id = $1
      AND NOT EXISTS (SELECT 1 FROM unnest($2::text[], $3::int[]) v(u, s) WHERE v.u = t.uuid AND v.s = t.seq)`,
      [sourceId, turns.map((t) => t.uuid), turns.map((t) => t.seq)]);

    for (let i = 0; i < turns.length; i += 1000) {
      const b = turns.slice(i, i + 1000);
      await c.query(
        `INSERT INTO turns (uuid, source_id, seq, session_id, parent_uuid, role, ts, project, text_redacted, is_subagent)
         SELECT DISTINCT ON (u) u, $1, s, $2, p, r, NULLIF(t, '')::timestamptz, $3, x, $4
         FROM unnest($5::text[], $6::int[], $7::text[], $8::text[], $9::text[], $10::text[]) AS v(u, s, p, r, t, x)
         ORDER BY u, s -- a transcript can repeat a line: one command may not upsert a uuid twice, the first copy wins
         ON CONFLICT (uuid) DO UPDATE SET text_redacted = EXCLUDED.text_redacted, project = EXCLUDED.project, session_id = EXCLUDED.session_id, role = EXCLUDED.role
           WHERE turns.source_id = EXCLUDED.source_id AND (turns.text_redacted, turns.project, turns.session_id, turns.role)
             IS DISTINCT FROM (EXCLUDED.text_redacted, EXCLUDED.project, EXCLUDED.session_id, EXCLUDED.role)`, // import --force re-applies redaction/project/role rules
        [sourceId, m.sessionId, m.project, !!m.isSub, b.map((t) => t.uuid), b.map((t) => t.seq),
          b.map((t) => t.parentUuid), b.map((t) => t.role), b.map((t) => t.ts), b.map((t) => t.text)],
      );
    }

    const ids = chunks.map((k) => k.id);
    await c.query('DELETE FROM chunks WHERE source_id = $1 AND NOT (id = ANY($2::text[]))', [sourceId, ids]);
    for (let i = 0; i < chunks.length; i += 500) {
      const b = chunks.slice(i, i + 500);
      await c.query(
        `INSERT INTO chunks (id, source_id, turn_uuid, seq_from, seq_to, session_id, project, ts, ctx_header, text, words, bigrams, chunker_ver)
         SELECT id, $1, tu, sf, st, $2, $3, NULLIF(t, '')::timestamptz, h, x, w::tsvector, bg::tsvector, $4
         FROM unnest($5::text[], $6::text[], $7::int[], $8::int[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[])
           AS v(id, tu, sf, st, t, h, x, w, bg)
         ON CONFLICT (id) DO UPDATE SET turn_uuid = EXCLUDED.turn_uuid, seq_from = EXCLUDED.seq_from, seq_to = EXCLUDED.seq_to, ts = EXCLUDED.ts,
           ctx_header = EXCLUDED.ctx_header, words = EXCLUDED.words,
           -- the vector embeds the header too (embed.ts): a changed one (the id hashes only its base) is re-embedded by backfill
           embedding = CASE WHEN chunks.ctx_header = EXCLUDED.ctx_header THEN chunks.embedding END,
           model_ver = CASE WHEN chunks.ctx_header = EXCLUDED.ctx_header THEN chunks.model_ver END
           WHERE chunks.source_id = EXCLUDED.source_id AND (chunks.turn_uuid, chunks.seq_from, chunks.seq_to, chunks.ts, chunks.ctx_header)
             IS DISTINCT FROM (EXCLUDED.turn_uuid, EXCLUDED.seq_from, EXCLUDED.seq_to, EXCLUDED.ts, EXCLUDED.ctx_header)`, // a rewritten source (replace) renumbers its turns; a re-dated note (obsidian.ts) moves its ts
        [sourceId, m.sessionId, m.project, CHUNKER_VER, b.map((k) => k.id), b.map((k) => k.turnUuid), b.map((k) => k.seqFrom),
          b.map((k) => k.seqTo), b.map((k) => k.ts), b.map((k) => k.ctxHeader), b.map((k) => k.text),
          b.map((k) => chunkWords(k.ctxHeader, k.text)), b.map((k) => bigramTsvector(bigramRuns(k.text)))],
      );
    }
    if (inTx) await inTx(c, sourceId);
    await c.query('COMMIT');
    const pk = `${process.env.MEMHUB_PG_SCHEMA ?? ''}|${m.project}`;
    if (m.project && !knownProjects.has(pk)) { knownProjects.add(pk); chainCache.clear(); }
    return sourceId as string;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

/** Claude-only tool one of these memory-hub inputs/replies (parseClaude hub) showed a hit of, else null. */
async function hideAsOf(db: pg.Pool, hub: string[]): Promise<string | null> {
  // ids and the 8+ hex prefixes memory_get/timeline/related accept. ponytail: a hit re-chunked before this transcript is
  // indexed no longer resolves; match its labels too if that shows up
  // A chat already hidden like them (hide_as: shown Claude-only data, or a fact dreamed from one) counts too, by chunk id or
  // fact id: Claude sees it, and its quote of that text would otherwise reach every app.
  if (hub.includes(GOOGLE_HIT)) return 'google';
  const text = hub.join('\n');
  const ids = [...new Set(text.match(/\b[0-9a-f]{8,16}\b/g) ?? [])].map((id) => `${id}%`);
  const fids = [...new Set(text.match(/\b[FSI][0-9a-f]{8}\b/g) ?? [])];
  return ids.length || fids.length ? (await db.query(`SELECT coalesce(s.hide_as, s.tool) h FROM sources s
    WHERE coalesce(s.hide_as, s.tool) = ANY($2::text[]) AND (s.id IN (SELECT source_id FROM chunks WHERE id LIKE ANY($1))
      OR s.id IN (SELECT source_id FROM facts WHERE fid = ANY($3))) LIMIT 1`, [ids, [...PRIVATE_TOOLS], fids])).rows[0]?.h ?? null : null;
}

/** <dir>/<sid>.jsonl and every journal under <dir>/<sid>/subagents are one session: its key <dir>/<sid>. */
const sessionDir = (path: string) => { const p = path.split(sep), i = p.indexOf('subagents'); return i > 0 ? p.slice(0, i).join(sep) : path.replace(/\.jsonl$/, ''); };

/** hide_as for one session's files (main + subagents) indexed as a batch: a main that quotes its subagent's Claude-only
 *  hit (no ids of its own) must not commit visible before that subagent does. Files already indexed have theirs in sources. */
export async function sessionHideAs(db: pg.Pool, files: string[], force = false): Promise<string | null> {
  if (files.length < 2) return null; // one file: indexFile's own scan
  const old = new Map((await db.query('SELECT path, size, mtime_ms FROM sources WHERE path = ANY($1)', [files])).rows.map((r) => [r.path, r]));
  const hub: string[] = [];
  for (const f of files) {
    const st = statSync(f), o = old.get(f);
    if (!force && o && Number(o.size) === st.size && Number(o.mtime_ms) === Math.round(st.mtimeMs)) continue;
    const raw = readFileSync(f, 'utf8');
    if (mayHub(raw)) parseClaude(raw, undefined, hub); // parseSubagent collects the same hub
  }
  return hideAsOf(db, hub);
}

/** shared = sessionHideAs of the batch this file is indexed with (undefined: scanned here, over its session's files). */
export async function indexFile(db: pg.Pool, path: string, force = false, shared?: string | null): Promise<'skip' | 'excluded' | 'indexed' | 'empty'> {
  const st = statSync(path);
  const prev = await db.query('SELECT id, size, mtime_ms, sha256 FROM sources WHERE path = $1', [path]);
  const old = prev.rows[0];
  if (!force && old && Number(old.size) === st.size && Number(old.mtime_ms) === Math.round(st.mtimeMs)) return 'skip';

  const buf = readFileSync(path);
  const hash = sha256(buf);
  if (!force && old && old.sha256 === hash) {
    await db.query('UPDATE sources SET mtime_ms = $2 WHERE id = $1', [old.id, Math.round(st.mtimeMs)]);
    return 'skip';
  }
  const isSub = path.split(sep).includes('subagents');
  const hub: string[] = [];
  const raw = buf.toString('utf8');
  const msgs: Msg[] = isSub ? parseSubagent(raw, hub) : parseClaude(raw, undefined, hub);
  // subagent / workflow journal: <project dir>/<parent session>/subagents/... — journals carry no sessionId or cwd
  const parts = path.split(sep);
  const parent = isSub ? parts[parts.indexOf('subagents') - 1] : undefined;
  const sessionId = msgs.find((m) => m.sessionId)?.sessionId || parent || basename(path, '.jsonl');
  const cwd = msgs.find((m) => m.cwd)?.cwd;
  const project = cwd ? await canonicalProject(db, cwd) : parent ? await parentProject(db, parts.slice(0, parts.indexOf('subagents')).join(sep), parent) : '';
  if (EXCLUDE.some((x) => project.startsWith(x)) || await isForgotten(db, sessionId, project)) {
    if (old) await db.query('DELETE FROM sources WHERE id = $1', [old.id]);
    return 'excluded';
  }
  const turns = msgs.map((m, i) => ({ uuid: m.uuid, parentUuid: m.parentUuid, seq: i, role: m.role, ts: m.ts, text: clean(m.text) }));
  // memory-hub showed this chat a Claude-only chunk (its id in a reply / a get) → its answers, /compact summaries and Agent
  // results may quote it: the whole session (main + subagents) is hidden wherever that tool is (sources.hide_as).
  const dir = sessionDir(path);
  const hideAs = (await hideAsOf(db, hub)) ?? (shared !== undefined ? shared
    : await sessionHideAs(db, [`${dir}.jsonl`, ...walk(join(dir, 'subagents'))].filter((f) => f.endsWith('.jsonl') && existsSync(f)), force));
  await store(db, {
    tool: 'claude', path, kind: isSub ? 'subagent' : isHeadless(raw) ? 'headless' : 'main', sessionId, project,
    size: st.size, mtimeMs: st.mtimeMs, sha256: hash, label: projectName(project), isSub, hideAs,
    replace: !!old && st.size < Number(old.size), // rewritten (not appended): drop rows so seq numbers stay consistent
  }, turns, async (c) => {
    await c.query(`UPDATE sources s SET hide_as = x.h FROM (SELECT max(hide_as) h FROM sources WHERE tool = 'claude' AND session_id = $1) x
      WHERE s.tool = 'claude' AND s.session_id = $1 AND s.hide_as IS NULL AND x.h IS NOT NULL`, [sessionId]);
    await hideDreamed(c, sessionId);
  });
  return msgs.length ? 'indexed' : 'empty';
}

/** A fact/card note dreamed from a chat that is hidden now (hide_as, also when set after the dream) is hidden the same way, so
 *  every reader's coalesce(hide_as, tool) filter drops it: hits, links, synapses, hubs, brain, term_df, session start.
 *  sessionId = just that chat (importer), sourceId = just that note (obsidian indexFact, same transaction); none = all (nightly
 *  consolidate). Sticky, like a chat's hide_as. */
export async function hideDreamed(c: pg.ClientBase | pg.Pool, sessionId: string | null = null, sourceId: number | null = null) {
  await c.query(`UPDATE sources n SET hide_as = x.h FROM (
      SELECT f.source_id, max(h.hide_as) h FROM sources h JOIN facts f ON f.session_ids @> ARRAY[h.session_id]
      WHERE h.hide_as IS NOT NULL AND ($1::text IS NULL OR h.session_id = $1) AND ($2::bigint IS NULL OR f.source_id = $2) GROUP BY 1) x
    WHERE n.id = x.source_id AND n.hide_as IS NULL`, [sessionId, sourceId]);
}

/** Project of the main session that spawned a subagent/workflow (indexed row, else its transcript's first cwd). */
async function parentProject(db: pg.Pool, sessionDir: string, sessionId: string): Promise<string> {
  const row = (await db.query(`SELECT project FROM sources WHERE kind = 'main' AND session_id = $1 AND project <> '' LIMIT 1`, [sessionId])).rows[0];
  if (row) return canonicalProject(db, row.project);
  const main = `${sessionDir}.jsonl`;
  const cwd = existsSync(main) ? parseClaude(readFileSync(main, 'utf8')).find((m) => m.cwd)?.cwd : undefined;
  return cwd ? canonicalProject(db, cwd) : '';
}

const isForgotten = async (db: pg.Pool, sessionId: string, project: string) => !!(await db.query(
  `SELECT 1 FROM forgotten WHERE key = 'session:' || $1 OR (key LIKE 'project:%' AND ($2 = substr(key, 9) OR starts_with($2, substr(key, 9) || '/')))`,
  [sessionId, project])).rowCount;

/** Drop a session or project (path prefix) from the index and tombstone it so imports skip it. Raw archive untouched.
 *  Facts/cards the dream distilled from it go too, unless another chat still backs them (dream.retireForgotten). */
export async function forget(db: pg.Pool, what: 'session' | 'project', value: string) {
  const v = what === 'project' ? normProject(value) : value;
  if (!v) throw new Error('empty value');
  await db.query('INSERT INTO forgotten (key) VALUES ($1) ON CONFLICT DO NOTHING', [`${what}:${v}`]);
  // a folder and what is under it, never a sibling that merely starts the same (d:/app ≠ d:/app2): the cascade deletes notes
  const where = what === 'session' ? 'session_id = $1' : `(project = $1 OR starts_with(project, $1 || '/'))`;
  const doomed = (await db.query(`SELECT id, session_id FROM sources WHERE ${where}`, [v])).rows;
  // Before the delete (its turns name the cited uuids). session_ids / project also finds facts of one forgotten before
  // this cascade existed (or a crashed run). keep = cited turns that stay indexed; obs: = a note citing itself, never a chat.
  const facts = (await db.query(
    `SELECT f.fid, s.path, array(SELECT u FROM unnest(f.source_uuids) u WHERE u LIKE 'obs:%'
              OR EXISTS (SELECT 1 FROM turns t WHERE t.uuid = u AND t.source_id <> ALL($1::bigint[]))) keep
     FROM facts f JOIN sources s ON s.id = f.source_id
     WHERE f.session_ids && $2::text[] OR f.source_uuids && array(SELECT uuid FROM turns WHERE source_id = ANY($1::bigint[]))
       OR ($3 = 'project' AND cardinality(f.session_ids) > 0 AND (f.project = $4 OR starts_with(f.project, $4 || '/')))`,
    [doomed.map((s) => s.id), what === 'session' ? [v] : [...new Set(doomed.map((s) => s.session_id).filter(Boolean))], what, v])).rows;
  // its recalls (access_log; queries may quote it): by turn (stable across re-chunking), or by chunk for rows logged before
  // turn_uuid. Only these: purging every row whose chunk id is gone also wiped the history of every re-chunked turn
  const used = (await db.query(`SELECT array(SELECT uuid FROM turns WHERE source_id = ANY($1::bigint[])) turns,
    array(SELECT id FROM chunks WHERE source_id = ANY($1::bigint[])) chunks`, [doomed.map((s) => s.id)])).rows[0];
  const r = await db.query(`DELETE FROM sources WHERE ${where} RETURNING id, project`, [v]);
  // and their layout pins (src/layout.ts): forgotten raw keys must not linger in state, and the pin store stays bounded
  if (what === 'project') { // ponytail: a session forget keeps its hub's pin
    await db.query(`UPDATE state SET v = v - $1::text[] WHERE k = 'layout'`, [[v, `project:${v}`, ...new Set(r.rows.map((s) => `project:${s.project ?? '?'}`))].filter((x) => x.startsWith('project:'))]);
  }
  await (await import('./layout.ts')).prunePins(db);
  await db.query('DELETE FROM access_log WHERE turn_uuid = ANY($1) OR chunk_id = ANY($2)', [used.turns, used.chunks]);
  // the SessionStart log names the project and the chats it showed (session-start.ts); absent before migrate
  await db.query(`DELETE FROM injections WHERE ${what === 'session' ? `session = $1 OR 'session:' || $1 = ANY(ids)` : `project = $1 OR starts_with(project, $1 || '/')`}`, [v])
    .catch(() => {});
  // after the delete: the review note lists edited notes whose chats are all gone. Dynamic: dream.ts imports this module
  const notes = facts.length ? await (await import('./dream.ts')).retireForgotten(db, facts, `${what} ${v}`) : { retired: [], trimmed: [], review: [] };
  // hubs/_lint.md keeps a week of sections naming notes; label = `${fid} ${note title}` (retireForgotten)
  await (await import('./lint.ts')).pruneLint(db, notes.retired.map((l) => l.slice(l.indexOf(' ') + 1)), `forget ${what} ${v}: _lint.md`);
  // daily notes quote prompts, card titles and fact names: rewritten without what is gone now (daily.ts)
  const daily = await (await import('./daily.ts')).rewriteDailies(db, `forget ${what} ${v}: daily notes`); // a rerun redoes them too
  return { sources: r.rowCount ?? 0, ...notes, daily };
}

/** Save a permanent project alias (path, repo, or name → canonical project) in Postgres state ('project:aliases') and _projects.json. */
export async function setProjectAlias(db: pg.Pool, fromRaw: string, toRaw: string) {
  const from = fromRaw.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const to = normProject(toRaw);
  if (!from || !to || from === to) throw new Error('invalid alias');
  await db.query(
    `INSERT INTO state (k, v) VALUES ('project:aliases', jsonb_build_object($1::text, $2::text))
     ON CONFLICT (k) DO UPDATE SET v = coalesce(state.v, '{}'::jsonb) || jsonb_build_object($1::text, $2::text)`,
    [from, to],
  );
  const file = join(ARCHIVE_ROOT, '_projects.json');
  let map: Record<string, string> = {};
  try { map = JSON.parse(readFileSync(file, 'utf8')); } catch {}
  map[from] = to;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(map, null, 2) + '\n');
  projMapCache = null;
  roots.clear();
  chainCache.clear();
  return { from, to };
}

/** Merge an old/split project path into its canonical project across sources, turns, chunks, facts, and Obsidian notes, and record the alias. */
export async function migrateProject(db: pg.Pool, fromRaw: string, toRaw: string) {
  const { from, to } = await setProjectAlias(db, fromRaw, toRaw);
  const s = await db.query(`UPDATE sources SET project = $2 WHERE project = $1`, [from, to]);
  await db.query(`UPDATE turns SET project = $2 WHERE project = $1`, [from, to]);
  await db.query(`UPDATE chunks SET project = $2 WHERE project = $1`, [from, to]);
  await db.query(`UPDATE injections SET project = $2 WHERE project = $1`, [from, to]).catch(() => {});
  await db.query(`UPDATE access_log SET project = $2 WHERE project = $1`, [from, to]).catch(() => {});
  const { MEMORY_VAULT, parseNote, renderNote } = await import('./notes.ts');
  const { beforeMachineWrite, commitBatch } = await import('./vault-git.ts');
  const vault = MEMORY_VAULT.replace(/\\/g, '/');
  const notes = (await db.query(`SELECT f.fid, s.path FROM facts f JOIN sources s ON s.id = f.source_id WHERE f.project = $1`, [from])).rows;
  let updatedNotes = 0;
  for (const n of notes) {
    const p = String(n.path).replace(/\\/g, '/');
    if (!p.startsWith(vault + '/') || !existsSync(n.path)) continue;
    const rel = p.slice(vault.length + 1);
    const { fm, body } = parseNote(readFileSync(n.path, 'utf8'));
    beforeMachineWrite(MEMORY_VAULT, rel);
    writeFileSync(n.path, renderNote({ ...fm, project: to }, body));
    updatedNotes++;
  }
  await db.query(`UPDATE facts SET project = $2 WHERE project = $1`, [from, to]);
  if (updatedNotes) commitBatch(MEMORY_VAULT, `project mv ${from} -> ${to}: ${updatedNotes} notes`);
  return { from, to, sources: s.rowCount ?? 0, notes: updatedNotes };
}

export async function indexArchive(db: pg.Pool, force = false) {
  const stats: Record<string, number> = { skip: 0, excluded: 0, indexed: 0, empty: 0, failed: 0 };
  const known = force ? new Map<string, { size: string | number; mtime_ms: string | number }>()
    : new Map((await db.query('SELECT path, size, mtime_ms FROM sources')).rows.map((r) => [r.path, r]));
  const stCache = new Map<string, ReturnType<typeof statSync>>();
  const unchanged = (f: string) => {
    const o = known.get(f);
    if (!o) return false;
    let st = stCache.get(f);
    if (!st) { st = statSync(f); stCache.set(f, st); }
    return Number(o.size) === st.size && Number(o.mtime_ms) === Math.round(st.mtimeMs);
  };
  const sessions = new Map<string, string[]>(); // <dir>/<sid>.jsonl + <dir>/<sid>/subagents/** = one batch (sessionHideAs)
  for (const f of walk(ARCHIVE_DIR)) {
    if (!f.endsWith('.jsonl') || f.split(sep).includes('tool-results')) continue;
    const k = sessionDir(f);
    (sessions.get(k) ?? sessions.set(k, []).get(k)!).push(f);
  }
  for (const files of sessions.values()) {
    try { if (!force && files.every(unchanged)) { stats.skip += files.length; continue; } }
    catch (e) { stats.failed += files.length; console.error(`index failed: ${files[0]}: ${(e as Error).message}`); continue; }
    let hideAs: string | null;
    try { hideAs = await sessionHideAs(db, files, force); } // failed scan: skip the session (next run retries), never index it visible
    catch (e) { stats.failed += files.length; console.error(`index failed: ${files[0]}: ${(e as Error).message}`); continue; }
    for (const f of files) {
      if (!force && unchanged(f)) { stats.skip++; continue; }
      try { stats[await indexFile(db, f, force, hideAs)]++; }
      catch (e) { stats.failed++; console.error(`index failed: ${f}: ${(e as Error).message}`); }
    }
  }
  for (const t of enabledTools()) {
    for (const f of walk(join(ARCHIVE_ROOT, t.tool))) {
      if (!t.isTranscript(f)) continue;
      try { stats[(!force && unchanged(f)) ? 'skip' : await indexToolFile(db, t, f, force)]++; }
      catch (e) { stats.failed++; console.error(`index failed: ${f}: ${(e as Error).message}`); }
    }
  }
  return stats;
}
