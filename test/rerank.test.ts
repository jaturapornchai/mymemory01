// crossScores (search hot path) against a fake llama.cpp /v1/rerank: scores come back in document order, and anything
// unusable (unset, non-local, error, slow, malformed) is null so search() keeps its own ranking; a failure pauses that URL.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventEmitter } from 'node:events';
import { crossScores, keepReranker, rerankReady, RERANK_MODEL } from '../src/rerank.ts';

type Reply = (body: any, res: ServerResponse) => void;
const servers: ReturnType<typeof createServer>[] = [];
after(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });

/** A fake reranker on its own port (each test its own URL, so one test's pause never leaks into another). */
async function fake(reply: Reply) {
  const seen: any[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c);
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    seen.push(body);
    reply(body, res);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/rerank`, seen };
}
const json = (res: ServerResponse, status: number, body: object) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

test('crossScores: sends model, query and documents; maps results (sorted by score) back to document order', async () => {
  const { url, seen } = await fake((_, res) => json(res, 200, { results: [
    { index: 2, relevance_score: 0.58 }, { index: 0, relevance_score: -4.25 }, { index: 1, relevance_score: -8.16 }] }));
  assert.deepEqual(await crossScores('ย้าย embedding ขึ้น GPU', ['a', 'b', 'c'], url), [-4.25, -8.16, 0.58]);
  assert.deepEqual(seen, [{ model: RERANK_MODEL, query: 'ย้าย embedding ขึ้น GPU', documents: ['a', 'b', 'c'] }]);
});

test('crossScores: an emoji cut in half is sent as well-formed text (llama.cpp answers 400 to a lone surrogate, then every search loses the reranker)', async () => {
  const { url, seen } = await fake((_, res) => json(res, 200, { results: [{ index: 0, relevance_score: 1 }, { index: 1, relevance_score: 2 }] }));
  assert.deepEqual(await crossScores('ปุ่ม ' + '🔥'.slice(0, 1), ['…' + '💡'.slice(1) + ' คำตอบ', '🔥 ครบ'], url), [1, 2]);
  assert.deepEqual(seen[0].documents, ['…\ufffd คำตอบ', '🔥 ครบ']);
  assert.ok(seen[0].query.isWellFormed());
});

test('crossScores: unset, non-local or empty input never sends a request', async () => {
  assert.equal(await crossScores('q', ['a'], undefined), null);
  assert.equal(await crossScores('q', ['a'], ''), null);
  assert.equal(rerankReady('http://example.com/v1/rerank'), false);
  assert.equal(await crossScores('q', ['a'], 'http://example.com/v1/rerank'), null);
  const { url, seen } = await fake((_, res) => json(res, 200, { results: [] }));
  assert.equal(await crossScores('q', [], url), null);
  assert.equal(seen.length, 0);
});

test('crossScores: an HTTP error is null and pauses that URL (no request until the pause ends)', async () => {
  const { url, seen } = await fake((_, res) => json(res, 500, { error: { message: 'boom' } }));
  assert.equal(rerankReady(url), true);
  assert.equal(await crossScores('q', ['a', 'b'], url), null);
  assert.equal(rerankReady(url), false);
  assert.equal(await crossScores('q', ['a', 'b'], url), null);
  assert.equal(seen.length, 1);
});

test('crossScores: a 400 (one text too long for a slot) is null for that search only', async () => {
  const { url, seen } = await fake((_, res) => json(res, 400, { error: { message: 'input is too large to process' } }));
  assert.equal(await crossScores('q', ['a'], url), null);
  assert.equal(rerankReady(url), true);
  assert.equal(await crossScores('q', ['a'], url), null);
  assert.equal(seen.length, 2);
});

test('keepReranker: leaves a running server alone, starts a missing one and starts it again after it dies', async () => {
  const stop = new AbortController();
  const { url } = await fake((_, res) => json(res, 200, {}));
  const server = servers.at(-1)!;
  server.removeAllListeners('request').on('request', (_, res) => json(res, 200, { status: 'ok' }));
  let starts = 0;
  const kept = keepReranker(url, () => {
    starts++;
    const child = new EventEmitter();
    setTimeout(() => child.emit(starts % 2 ? 'error' : 'exit', new Error('no such file')), 5); // both ways a start can fail
    return child as any;
  }, stop.signal, 5, 20);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(starts, 0);
  server.closeAllConnections(); server.close();
  for (let i = 0; starts < 3 && i < 200; i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(starts >= 3, `started ${starts} times`);
  stop.abort();
  await kept;
});

test('crossScores: a slow reranker is null at the timeout', async () => {
  const { url } = await fake((_, res) => setTimeout(() => json(res, 200, { results: [{ index: 0, relevance_score: 1 }] }), 2000));
  const t = performance.now();
  assert.equal(await crossScores('q', ['a'], url, 100), null);
  assert.ok(performance.now() - t < 1000, `took ${performance.now() - t} ms`);
});

test('crossScores: a closed port is null', async () => {
  const { url } = await fake(() => {});
  const port = new URL(url).port;
  servers.pop()!.close();
  assert.equal(await crossScores('q', ['a'], `http://127.0.0.1:${port}/v1/rerank`, 300), null);
});

test('crossScores: malformed results are null (missing, out of range, duplicate or non-numeric)', async () => {
  for (const results of [
    [{ index: 0, relevance_score: 1 }],                                          // one of two missing
    [{ index: 0, relevance_score: 1 }, { index: 2, relevance_score: 1 }],        // out of range
    [{ index: 0, relevance_score: 1 }, { index: 0, relevance_score: 2 }],        // duplicate leaves 1 missing
    [{ index: 0, relevance_score: '1' }, { index: 1, relevance_score: 1 }],      // string score
    [{ index: 0, relevance_score: null }, { index: 1, relevance_score: 1 }],     // null score
  ]) {
    const { url } = await fake((_, res) => json(res, 200, { results }));
    assert.equal(await crossScores('q', ['a', 'b'], url), null, JSON.stringify(results));
  }
  const { url } = await fake((_, res) => { res.writeHead(200); res.end('not json'); });
  assert.equal(await crossScores('q', ['a'], url), null);
});
