// Local embeddings via llama.cpp or Ollama (never a remote API: embeddings can be inverted back to text).
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';

// OLLAMA_URL is the legacy setting for either backend’s local /api/embed endpoint.
const EMBED_URL = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
export const EMBED_MODEL = process.env.MEMHUB_EMBED_MODEL ?? 'bge-m3';
// Chunks/s for bulk backfill: each chunk costs Ollama ~3 loopback sockets that sit in TIME_WAIT for 2 min, and above ~40/s
// the machine-wide ephemeral port range runs out (every app's outbound connections fail).
const RATE = Number(process.env.MEMHUB_EMBED_RATE) || 10;
const KEEP_ALIVE = '2h'; // Ollama option; the llama.cpp workers stay resident

/** Start the configured local embedding service if /api/ps is unreachable, then poll for readiness. */
export async function ensureEmbeddingService(url = EMBED_URL, start?: () => void): Promise<boolean> {
  const ping = () => fetch(`${url}/api/ps`, { signal: AbortSignal.timeout(400) }).then((r) => r.ok, () => false);
  if (await ping()) return true;
  try {
    if (start) start();
    else {
      // Windows: launch the bridge and its workers inside one inherited hidden console.
      const script = (f: string) => fileURLToPath(new URL(`../scripts/${f}`, import.meta.url));
      const [cmd, args]: [string, string[]] = process.platform === 'win32'
        ? ['wscript.exe', [script('hidden.vbs'), script('embedding-serve.cmd')]]
        : ['ollama', ['serve']];
      const p = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', () => {});
      p.unref();
    }
  } catch { return false; }
  for (let i = 0; i < 20; i++) {
    await sleep(250);
    if (await ping()) return true;
  }
  return false;
}

export async function embed(texts: string[], timeoutMs = 120_000, cancel?: AbortSignal): Promise<number[][]> {
  const r = await fetch(`${EMBED_URL}/api/embed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // truncate:false → error instead of silently embedding a cut text; bge-m3 context is 8K
    body: JSON.stringify({ model: EMBED_MODEL, input: texts, truncate: false, keep_alive: KEEP_ALIVE, options: { num_ctx: 8192 } }),
    signal: cancel ? AbortSignal.any([AbortSignal.timeout(timeoutMs), cancel]) : AbortSignal.timeout(timeoutMs),
  });
  const j: any = await r.json();
  if (!r.ok || !Array.isArray(j.embeddings)) throw new Error(`embedding service: ${j.error ?? r.status}`);
  return j.embeddings;
}

export const toVec = (v: number[]) => `[${v.join(',')}]`;

const COLD_WAIT_MS = 4000; // a cold bge-m3 load takes ~2.2 s
const wait = <T>(ms: number, v: T) => sleep(ms, v, { ref: false });
const QUERY_CACHE_MAX = 128;
const QUERY_CACHE_TTL_MS = 10 * 60_000;
const queryVecCache = new Map<string, { at: number; vec: number[] }>();
export function clearEmbedCache() { queryVecCache.clear(); }

export type EmbedFallback = 'unavailable' | 'embed_error' | 'busy_timeout' | 'cold_timeout';
type QueryEmbedding = { vec: number[] | null; reason?: EmbedFallback };
const inFlight = new Map<string, Promise<QueryEmbedding>>();

/** A busy resident model should not accumulate late queries. A cold load must continue even if we stop waiting. */
async function queryEmbedding(text: string, waitMs: number): Promise<QueryEmbedding> {
  const busy = new AbortController();
  const request = () => embed([text], 60_000, busy.signal);
  // A brief loopback disconnect can recover within the existing search budget.
  const pending = request().catch(async (error) => {
    if (!(error instanceof TypeError) || !error.cause || busy.signal.aborted || waitMs <= 80) throw error;
    await sleep(80, undefined, { signal: busy.signal });
    return request();
  }).then<QueryEmbedding, QueryEmbedding>(
    ([vec]) => vec?.length ? { vec } : { vec: null, reason: 'embed_error' },
    (e) => ({ vec: null, reason: e instanceof TypeError ? 'unavailable' : 'embed_error' }));
  const quick = await Promise.race([pending, wait(waitMs, undefined)]);
  if (quick) return quick;
  // If the reply arrives while checking residency it is still usable.
  const ready = await Promise.race([pending, resident()]);
  if (typeof ready !== 'boolean') return ready;
  if (ready) { busy.abort(); return { vec: null, reason: 'busy_timeout' }; }
  return Promise.race([pending, wait<QueryEmbedding>(COLD_WAIT_MS, { vec: null, reason: 'cold_timeout' })]);
}

export async function embedQuery(text: string, waitMs: number, useCache = false,
  onFallback?: (reason: EmbedFallback) => void): Promise<number[] | null> {
  const key = `${EMBED_MODEL}\0${text.trim()}`;
  const hit = useCache && queryVecCache.get(key);
  if (hit && Date.now() - hit.at < QUERY_CACHE_TTL_MS) {
    queryVecCache.delete(key);
    queryVecCache.set(key, hit);
    return hit.vec;
  }
  const request = `${waitMs}\0${key}`;
  let pending = useCache ? inFlight.get(request) : undefined;
  if (!pending) {
    pending = queryEmbedding(text, waitMs);
    if (useCache) {
      pending = pending.finally(() => inFlight.delete(request));
      inFlight.set(request, pending);
    }
  }
  const result = await pending;
  if (result.reason) onFallback?.(result.reason);
  if (useCache && result.vec) {
    queryVecCache.delete(key);
    queryVecCache.set(key, { at: Date.now(), vec: result.vec });
    if (queryVecCache.size > QUERY_CACHE_MAX) queryVecCache.delete(queryVecCache.keys().next().value!);
  }
  return result.vec;
}

/** Is the embed model loaded by the embedding service? Unknown (error/slow) → true, i.e. don't wait. */
async function resident(): Promise<boolean> {
  try {
    const j: any = await (await fetch(`${EMBED_URL}/api/ps`, { signal: AbortSignal.timeout(200) })).json();
    return j.models.some((m: { name: string }) => m.name.replace(/:latest$/, '') === EMBED_MODEL.replace(/:latest$/, ''));
  } catch { return true; }
}

/** Fire-and-forget model load so the first real query doesn't pay the cold start. */
export function warmUp() {
  embed(['warm-up'], 60_000).catch(async () => {
    if (!process.env.OLLAMA_URL && !process.env.MEMORY_HUB_INTERNAL && await ensureEmbeddingService()) embed(['warm-up'], 60_000).catch(() => {});
  });
}

/** Embed every chunk that lacks a vector for the current model.
 *  batch 8, not 32: a hot-path query embed queues behind the whole in-flight batch (head-of-line blocking). Measured while a
 *  backfill ran: busy query embed p95 594 ms at 32 (575 ms per batch) → 147 ms at 8, 0/20 over embedQuery's 300 ms wait;
 *  throughput is the same (RATE caps it). */
export async function backfill(db: pg.Pool, batch = 8, log = console.log) {
  let done = 0;
  const t0 = Date.now();
  for (;;) {
    const rows = (await db.query(
      `SELECT id, ctx_header, text FROM chunks WHERE embedding IS NULL OR coalesce(model_ver, '') < $1 OR coalesce(model_ver, '') > $1 LIMIT $2`,
      [EMBED_MODEL, batch],
    )).rows;
    if (!rows.length) break;
    let vecs: number[][];
    const inputs = rows.map((r) => `${r.ctx_header}\n${r.text}`);
    for (let tries = 1; ; tries++) {
      try { vecs = await embed(inputs); break; }
      catch (e) {
        const msg = String(e);
        if (tries === 1 && /fetch failed|ECONNREFUSED/i.test(msg) && !process.env.OLLAMA_URL && !process.env.MEMORY_HUB_INTERNAL && await ensureEmbeddingService()) continue;
        // One chunk over bge-m3's 8K-token context must not stall all remaining chunks forever: embed item-by-item, trimming only the oversized item
        if (/context length|too long|exceeds|input length|max.*token/i.test(msg)) {
          vecs = [];
          for (const inp of inputs) {
            let v: number[] | null = null;
            for (const cap of [inp.length, 12_000, 6_000, 3_000]) {
              try { v = (await embed([inp.slice(0, cap)]))[0]; break; }
              catch (err) { if (!/context length|too long|exceeds|input length|max.*token/i.test(String(err)) || cap === 3_000) throw err; }
            }
            vecs.push(v!);
          }
          break;
        }
        // Ollama opens a new socket to its runner per tokenize call; bulk backfills exhaust Windows' ports (TIME_WAIT 2 min)
        if (tries >= 10 || !/socket address|connectex|ECONNRESET|ECONNREFUSED/i.test(msg)) throw e;
        log(`embed: ${(e as Error).message.slice(0, 80)}… retry ${tries}/9 in 60 s`);
        await new Promise((r) => setTimeout(r, 60_000));
      }
    }
    await db.query(
      `UPDATE chunks c SET embedding = v.e::halfvec, model_ver = $1
       FROM unnest($2::text[], $3::text[]) AS v(id, e) WHERE c.id = v.id`,
      [EMBED_MODEL, rows.map((r) => r.id), vecs.map(toVec)],
    );
    done += rows.length;
    const ahead = (done * 1000) / RATE - (Date.now() - t0);
    if (ahead > 0) await new Promise((r) => setTimeout(r, ahead));
    // + the last partial batch, so a small hourly run still logs its rate (it did at batch 32 by accident: done < 32)
    if (done % 1024 < batch || rows.length < batch) log(`embedded ${done} (${((done * 1000) / (Date.now() - t0)).toFixed(0)}/s)`);
  }
  return done;
}

