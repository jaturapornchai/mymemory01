// Serve the two endpoints used by src/embed.ts on machines with llama.cpp instead of Ollama.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolve } from 'node:path';
import { keepReranker, rerankReady } from '../src/rerank.ts';

const host = '127.0.0.1';
const queryPort = 11435, batchPort = 11436;
const key = randomBytes(32).toString('hex');
const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };
let ready = false;

function send(res: ServerResponse, status: number, body: object) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function inputs(req: IncomingMessage): Promise<string[] | null> {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return null;
  const parts = [];
  let bytes = 0;
  for await (const chunk of req) {
    if ((bytes += chunk.length) > 2 * 1024 * 1024) return null;
    parts.push(chunk);
  }
  const { model, input } = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (model !== 'bge-m3' && model !== 'bge-m3:latest') return null;
  const texts = typeof input === 'string' ? [input] : input;
  return Array.isArray(texts) && texts.length > 0 && texts.length <= 32 &&
    texts.every(t => typeof t === 'string' && t.trim()) ? texts : null;
}

const server = createServer(async (req, res) => {
  if (!['127.0.0.1:11434', 'localhost:11434'].includes(req.headers.host ?? '') || req.headers.origin)
    return send(res, 403, { error: 'local clients only' });
  if (!ready) return send(res, 503, { error: 'loading bge-m3' });
  if (req.method === 'GET' && req.url === '/api/ps')
    return send(res, 200, { models: [{ name: 'bge-m3' }] });
  if (req.method !== 'POST' || req.url !== '/api/embed') return send(res, 404, { error: 'unknown route' });
  const input = await inputs(req).catch(() => null);
  if (!input) return send(res, 400, { error: 'expected bge-m3 and 1–32 nonempty texts' });

  const cancel = new AbortController();
  res.once('close', () => cancel.abort());
  try {
    const port = input.length === 1 ? queryPort : batchPort;
    const r = await fetch(`http://${host}:${port}/v1/embeddings`, {
      method: 'POST', headers, body: JSON.stringify({ model: 'bge-m3', input }),
      redirect: 'error', signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(120_000)]),
    });
    const { data, error } = await r.json();
    // Preserve backfill's per-item retry for oversized texts. Never forward private input or raw engine errors.
    if (!r.ok && /too large|too long|context length|exceeds/i.test(error?.message))
      return send(res, 400, { error: 'input exceeds context length' });
    if (!r.ok || !Array.isArray(data) || data.length !== input.length) throw new Error();
    const embeddings = data.sort((a, b) => a.index - b.index).map(({ index, embedding }, i) => {
      if (index !== i || !Array.isArray(embedding) || embedding.length !== 1024 || !embedding.every(Number.isFinite))
        throw new Error();
      return embedding;
    });
    send(res, 200, { model: 'bge-m3', embeddings });
  } catch {
    if (!res.destroyed) send(res, 502, { error: 'local embedding failed' });
  }
});

// Claim the loopback port first to prevent duplicate launches by concurrent MCP clients.
server.on('error', (e: NodeJS.ErrnoException) => { process.exitCode = e.code === 'EADDRINUSE' ? 0 : 1; });

const model = resolve(import.meta.dirname, '../models/bge-m3.gguf');
// MEMHUB_BGE_NGL: model layers on the GPU (default 99 = all). 0 or an invalid value = CPU only.
const ngl = Math.max(0, Number.parseInt(process.env.MEMHUB_BGE_NGL ?? '99', 10) || 0);
const portFree = (port: number) => new Promise<boolean>((accept) => {
  const probe = createServer();
  probe.once('error', () => accept(false));
  probe.listen(port, host, () => probe.close(() => accept(true)));
});

/** A hard kill of this server (taskkill /F, a stopped task) skips the exit handler, so its worker keeps the port with a key
 *  nobody knows and every later start fails. Stop the listener only when it is our own worker: llama-server on this model file. */
function stopOrphan(port: number) {
  if (process.platform !== 'win32') return false;
  const ps = `Get-NetTCPConnection -State Listen -LocalAddress ${host} -LocalPort ${port} -ErrorAction SilentlyContinue | ` +
    `ForEach-Object { Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)" } | ForEach-Object { "$($_.ProcessId)|$($_.Name)|$($_.CommandLine)" }`;
  let killed = false;
  for (const line of execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)) {
    const [pid, name, cmd = ''] = line.split('|');
    if (name !== 'llama-server.exe' || !cmd.toLowerCase().includes(model.toLowerCase()) || !cmd.includes(`--port ${port}`)) continue;
    process.kill(Number(pid));
    killed = true;
  }
  return killed;
}

async function loadWorker(port: number, threads: string) {
  // Refuse a port already owned by another service before sending credentials or private text.
  if (!await portFree(port)) {
    if (!stopOrphan(port)) throw new Error(`port ${port} is in use`);
    for (let i = 0; !await portFree(port); i++) {
      if (i === 30) throw new Error(`port ${port} is still in use`);
      await sleep(100);
    }
  }
  const { SystemRoot, PATH, TEMP, TMP, MEMHUB_LLAMA_SERVER } = process.env;
  // GPU layers > 0 needs a CUDA build of llama-server; 0 hides the GPU and keeps both queues on the CPU.
  const placement = ngl > 0 ? ['-ngl', String(ngl)] : ['--device', 'none', '-ngl', '0'];
  const worker = spawn(MEMHUB_LLAMA_SERVER || 'llama-server', [
    '-m', model, '--alias', 'bge-m3',
    '--host', host, '--port', String(port), ...placement, '-t', threads, '-tb', threads,
    '-c', '8192', '-b', '8192', '-ub', '8192', '--parallel', '1', '--embeddings', '--pooling', 'cls',
    '--no-warmup', '--no-slots', '--no-webui', '--log-disable',
  ], { windowsHide: true, stdio: 'ignore',
    env: { SystemRoot, PATH, TEMP, TMP, LLAMA_API_KEY: key, ...(ngl > 0 ? {} : { CUDA_VISIBLE_DEVICES: '-1' }) } });
  worker.on('error', () => process.exit(1));
  worker.on('exit', () => process.exit(1));
  process.on('exit', () => { if (worker.exitCode === null) worker.kill(); });
  for (let attempt = 0; attempt < 100; attempt++) {
    await sleep(100);
    const up = await fetch(`http://${host}:${port}/v1/models`, {
      headers, redirect: 'error', signal: AbortSignal.timeout(400),
    }).then(async r => r.ok && (await r.json()).data?.[0]?.id === 'bge-m3').catch(() => false);
    if (up) return;
  }
  process.exit(1);
}

// Optional cross-encoder for search() (src/rerank.ts), beside the embedder so it comes back after a reboot or a crash. Embedding never
// waits for it. 8 slots of 1024 tokens: 24 snippets in ~110 ms, against ~230 ms in one slot.
let reranker: ReturnType<typeof spawn> | undefined;
function startReranker(modelFile: string, port: string) {
  const { SystemRoot, PATH, TEMP, TMP, MEMHUB_LLAMA_SERVER } = process.env;
  reranker = spawn(MEMHUB_LLAMA_SERVER || 'llama-server', [
    '-m', modelFile, '--alias', 'bge-reranker-v2-m3', '--host', host, '--port', port,
    '-ngl', '99', '-c', '8192', '-b', '2048', '-ub', '2048', '--parallel', '8', '--rerank',
    '--no-slots', '--no-webui', '--log-disable',
  ], { windowsHide: true, stdio: 'ignore', env: { SystemRoot, PATH, TEMP, TMP } });
  return reranker;
}
process.on('exit', () => { if (reranker?.exitCode === null) reranker.kill(); });

// Ctrl+C, a closed console or a polite kill would end the process without 'exit', leaving the workers behind.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(signal, () => process.exit(0));

server.listen(11434, host, async () => {
  // Separate queues keep one large backfill batch from exhausting the 600 ms search deadline.
  await Promise.all([loadWorker(queryPort, '4'), loadWorker(batchPort, '8')]).catch(() => process.exit(1));
  ready = true;
  const { MEMHUB_RERANK_MODEL: file, MEMHUB_RERANK_URL: url } = process.env;
  if (file && rerankReady(url)) void keepReranker(url, () => startReranker(file, new URL(url).port), new AbortController().signal);
});
