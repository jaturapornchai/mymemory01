// embedQuery (search hot path) against a fake Ollama: at waitMs a resident model (GPU busy) → abort + keyword-only (late
// requests pile up in Ollama's queue); a model that is not resident is worth one wait and never aborted (that cancels the load).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { channel } from 'node:diagnostics_channel';

let embedCalls = 0;
const fake = { resident: true, delay: 0, fail: false, aborted: 0 };
const server = createServer((req, res: ServerResponse) => {
  if (req.url === '/api/ps') return res.end(JSON.stringify({ models: fake.resident ? [{ name: 'bge-m3:latest' }] : [] }));
  embedCalls++;
  req.resume();
  res.on('close', () => { if (!res.writableFinished) fake.aborted++; });
  setTimeout(() => {
    if (fake.fail) { res.statusCode = 500; return res.end('{"error":"boom"}'); }
    res.end(JSON.stringify({ embeddings: [[0.5, 0.25]] }));
  }, fake.delay);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
process.env.OLLAMA_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env.MEMHUB_EMBED_MODEL = 'bge-m3';
const { embed, embedQuery, ensureEmbeddingService } = await import('../src/embed.ts');
after(() => { server.closeAllConnections(); server.close(); });
const timed = async (waitMs: number) => {
  const t0 = performance.now();
  let reason: string | undefined;
  const v = await embedQuery('q', waitMs, false, (r) => { reason = r; });
  return { v, reason, ms: performance.now() - t0 };
};

test('warm model → the vector', async () => {
  Object.assign(fake, { resident: true, delay: 5, fail: false });
  assert.deepEqual((await timed(300)).v, [0.5, 0.25]);
});

test('busy GPU (model resident, slow reply) → keyword-only at waitMs, and the request is aborted', async () => {
  Object.assign(fake, { resident: true, delay: 600, fail: false, aborted: 0 });
  const { v, reason, ms } = await timed(100);
  assert.equal(v, null);
  assert.equal(reason, 'busy_timeout');
  assert.ok(ms < 500, `waited ${ms} ms`);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(fake.aborted, 1);
});

test('cold model (not resident = loading) → waits for the load instead of keyword-only', async () => {
  Object.assign(fake, { resident: false, delay: 600, fail: false, aborted: 0 });
  const { v, ms } = await timed(100);
  assert.deepEqual(v, [0.5, 0.25]);
  assert.ok(ms >= 550, `returned after ${ms} ms`);
  assert.equal(fake.aborted, 0);
});

test('embedder error → keyword-only right away', async () => {
  Object.assign(fake, { resident: true, delay: 0, fail: true });
  const { v, ms } = await timed(300);
  assert.equal(v, null);
  assert.ok(ms < 250, `took ${ms} ms`);
  await assert.rejects(embed(['q']), /^Error: embedding service: boom$/);
});

test('identical concurrent cached queries share one embed and retry after an error', async () => {
  Object.assign(fake, { resident: true, delay: 10, fail: true });
  const before = embedCalls;
  const reasons: string[] = [];
  const query = () => embedQuery('concurrent', 500, true, (reason) => reasons.push(reason));
  assert.deepEqual(await Promise.all([query(), query()]), [null, null]);
  assert.equal(embedCalls - before, 1);
  assert.deepEqual(reasons, ['embed_error', 'embed_error']);
  fake.fail = false;
  assert.deepEqual(await Promise.all([query(), query()]), [[0.5, 0.25], [0.5, 0.25]]);
  assert.equal(embedCalls - before, 2);
});

test('connection refused → retry once, then report unavailable', async () => {
  const { port } = server.address() as AddressInfo;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const requests = channel('undici:request:create');
  let attempts = 0;
  const count = (event: unknown) => {
    if ((event as { request: { path: string } }).request.path === '/api/embed') attempts++;
  };
  requests.subscribe(count);
  try {
    const { v, reason } = await timed(600);
    assert.equal(v, null);
    assert.equal(reason, 'unavailable');
    assert.equal(attempts, 2);
  } finally {
    requests.unsubscribe(count);
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  }
});

test('ensureEmbeddingService starts offline daemon once and waits for /api/ps', async () => {
  let started = 0, up = false;
  const lazy = createServer((req, res) => {
    if (!up) { req.socket.destroy(); return; }
    res.end(JSON.stringify({ models: [] }));
  });
  await new Promise<void>((r) => lazy.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(lazy.address() as AddressInfo).port}`;
  try {
    const ok = await ensureEmbeddingService(url, () => { started++; setTimeout(() => { up = true; }, 100); });
    assert.equal(ok, true);
    assert.equal(started, 1);
    assert.equal(await ensureEmbeddingService(url, () => { started++; }), true);
    assert.equal(started, 1, 'already online: start() not called again');
  } finally { lazy.closeAllConnections(); lazy.close(); }
});

