// Optional neural cross-encoder for search()'s top rows: bge-reranker-v2-m3 behind llama.cpp's /v1/rerank (MEMHUB_RERANK_URL).
// Unset, non-local, slow or failing → null, and search() keeps its own order. A failure pauses that URL, so a server that is
// down costs one timeout per pause instead of one per search.
import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export const RERANK_MODEL = 'bge-reranker-v2-m3';
const PAUSE_MS = 30_000;
const paused = new Map<string, number>();
// Private chunk text goes in the request body: loopback only, like the embedder.
const LOCAL = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//;

/** A local reranker is configured and not paused after a failure (checked before building its documents). */
export const rerankReady = (url = process.env.MEMHUB_RERANK_URL): url is string =>
  !!url && LOCAL.test(url) && Date.now() >= (paused.get(url) ?? 0);

/** relevance_score (a raw logit) per document, in the documents' order; null = use the existing ranking. */
export async function crossScores(query: string, documents: string[], url = process.env.MEMHUB_RERANK_URL,
  timeoutMs = 700): Promise<number[] | null> {
  if (!rerankReady(url) || !documents.length) return null;
  try {
    const r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
      // half an emoji (a snippet's cut) becomes a lone surrogate escape, and llama.cpp answers 400 to the whole request
      body: JSON.stringify({ model: RERANK_MODEL, query: query.toWellFormed(), documents: documents.map((d) => d.toWellFormed()) }), signal: AbortSignal.timeout(timeoutMs),
    });
    // 400 = this text alone (longer than a slot): the server is fine, so other searches keep it
    if (r.status === 400) { await r.body?.cancel(); return null; }
    const { results } = await r.json() as { results?: { index: unknown; relevance_score: unknown }[] };
    if (!r.ok || !Array.isArray(results)) throw new Error('bad response');
    const scores = new Array<number>(documents.length).fill(NaN);
    for (const { index, relevance_score: s } of results) {
      if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= documents.length || typeof s !== 'number' || !Number.isFinite(s)) {
        throw new Error('bad result');
      }
      scores[index as number] = s;
    }
    if (scores.some(Number.isNaN)) throw new Error('missing result');
    return scores;
  } catch {
    paused.set(url, Date.now() + PAUSE_MS);
    return null;
  }
}

/** Keep the reranker at `url` up (scripts/bge-server.ts): one already answering is left alone, a missing one is started, a dead one
 *  is started again, waiting longer after each quick death (its GPU memory may be taken). Never throws; ends on `stop`. */
export async function keepReranker(url: string, start: () => ChildProcess, stop: AbortSignal, first = 5_000, longest = 600_000) {
  const up = () => fetch(new URL('/health', url), { redirect: 'error', signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
  for (let wait = first; !stop.aborted;) {
    if (await up()) wait = first * 6;
    else {
      const t = Date.now();
      await new Promise<void>((done) => { const child = start(); child.once('error', () => done()); child.once('exit', () => done()); });
      wait = Date.now() - t > longest ? first : Math.min(wait * 2, longest);
    }
    await sleep(wait, undefined, { signal: stop, ref: false }).catch(() => {});
  }
}
