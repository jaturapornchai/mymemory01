// brain-serve (local viewer with real labels) answers only requests addressed to 127.0.0.1 / localhost:
// a DNS-rebinding page (its own name resolving to 127.0.0.1) is same-origin to the server and could read every route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
// free ports from the OS: a pid-based one hit TightVNC's 5800 (Windows answers EACCES, not EADDRINUSE)
const freePort = () => new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => r(port)); }); });
const port = await freePort();
const get = (path: string, host: string) => new Promise<number>((resolve, reject) => {
  request({ host: '127.0.0.1', port, path, headers: { host } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on('error', reject).end();
});

test('brain-serve refuses a foreign Host header on every route (DNS rebinding)', async () => {
  // no route below reaches the DB: the guard answers first, and a missing static file is a plain 404
  const p = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), 'brain-serve', '--port', String(port)],
    { cwd: ROOT, env: { ...process.env, MEMHUB_PG_SCHEMA: `memhub_brainserve_test_${process.pid}` } });
  try {
    await new Promise<void>((resolve, reject) => {
      let err = '';
      p.stderr.on('data', (d) => (err += d));
      p.stdout.on('data', (d) => { if (String(d).includes(`127.0.0.1:${port}`)) resolve(); });
      p.on('exit', (c) => reject(new Error(`brain-serve exited ${c}: ${err.slice(-400)}`)));
    });
    for (const path of ['/graph.json', '/feed.json', '/live.json', '/search?q=x', '/']) assert.equal(await get(path, `evil.example:${port}`), 403, path);
    assert.equal(await get('/search?q=x', 'evil.example'), 403, 'no port');
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) assert.notEqual(await get('/no-such-file-here', host), 403, host);
  } finally { p.kill(); }
});

// --share (friends, through a tunnel): every route needs the link token, then its cookie; ลุงจืด's own AI calls never leave
test('brain-serve --share: nothing without the link token; the link sets the cookie; /live.json stays empty', async () => {
  const sp = await freePort();
  const call = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; cookie: string; body: string }>((resolve, reject) => {
    request({ host: '127.0.0.1', port: sp, path, headers: { host: `127.0.0.1:${sp}`, ...headers } }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d)).on('end', () => resolve({ status: res.statusCode ?? 0, cookie: String(res.headers['set-cookie'] ?? ''), body }));
    }).on('error', reject).end();
  });
  // no database at all (port 1): an empty scratch schema would fall through to the real tables (search_path ..., public)
  const p = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), 'brain-serve', '--share', '--no-tunnel', '--port', String(sp)],
    { cwd: ROOT, env: { ...process.env, MEMHUB_PG_PORT: '1' } });
  let out = '';
  try {
    const token = await new Promise<string>((resolve, reject) => {
      p.stdout.on('data', (d) => { out += d; const k = /\/\?k=([\w-]+)/.exec(out)?.[1]; if (k) resolve(k); });
      p.on('exit', (c) => reject(new Error(`brain-serve exited ${c}`)));
    });
    for (const path of ['/', '/graph.json', '/live.json', '/search?q=x', `/?k=${token.slice(1)}x`, `/?k=%C3%A9${token.slice(1)}`]) assert.equal((await call(path)).status, 403, path);
    assert.equal((await call('/', { cookie: `mh=é${token.slice(1)}` })).status, 403, 'a cookie of the same length, other bytes');
    assert.equal((await call('//')).status, 400, 'an unparsable URL is refused, not a 500 with the error text');
    const first = await call(`/?k=${token}`);
    assert.equal(first.status, 302);
    assert.match(first.cookie, new RegExp(`^mh=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=\\d+$`));
    const cookie = { cookie: `mh=${token}` };
    assert.deepEqual(JSON.parse((await call('/live.json', cookie)).body).calls, []);
    assert.notEqual((await call('/no-such-file-here', cookie)).status, 403, 'the cookie opens the static site');
    assert.equal((await call('/live.json', { ...cookie, host: `evil.example:${sp}` })).status, 403, 'the Host guard still runs first');
    // ลุงจืด: questions after passwords / keys / codes get no search at all (before the DB, so this answers even without one)
    for (const q of ['รหัสผ่าน wifi', 'api key ของ openai', 'mongodb uri']) assert.deepEqual(Object.values(await call(`/search?q=${encodeURIComponent(q)}`, cookie)).filter((v) => v !== ''), [422, 'secret'], q);
    // no database: the search fails (500, no error text) and must not leave the one-at-a-time lock taken
    for (const i of [1, 2]) {
      const r = await call('/search?q=%1B%5B2Jhi', cookie);
      assert.deepEqual([r.status, r.body], [500, 'error'], `search ${i}`);
    }
    assert.ok(!out.includes('[2Jhi') && !out.includes('wifi') && !out.includes('openai'), 'never log search text or rejected questions');
  } finally { p.kill(); }
});

// --open (memory.bcaicloud.com behind Caddy, ลุงจืด 2026-10-08: anyone may play): no token, the --share guards stay
test('brain-serve --open: no token needed, /live.json contains no raw calls, public search disabled, Host guard first', async () => {
  const op = await freePort();
  const call = (path: string, host = `127.0.0.1:${op}`) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    request({ host: '127.0.0.1', port: op, path, headers: { host } }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d)).on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    }).on('error', reject).end();
  });
  const p = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), 'brain-serve', '--open', '--port', String(op)], { cwd: ROOT, env: { ...process.env, MEMHUB_PG_PORT: '1' } });
  try {
    await new Promise<void>((resolve, reject) => {
      p.stdout.on('data', (d) => { if (String(d).includes(`127.0.0.1:${op}`)) resolve(); });
      p.on('exit', (c) => reject(new Error(`brain-serve exited ${c}`)));
    });
    assert.deepEqual(JSON.parse((await call('/live.json')).body).calls, []);
    assert.equal((await call('/search?q=memoryhub')).status, 403);
    assert.equal((await call('/?owner=1')).status, 303);
    const origin = 'https://memory.bcaicloud.com';
    const login = await fetch(`http://127.0.0.1:${op}/auth/login`);
    assert.equal(login.headers.get('cache-control'), 'private, no-store');
    assert.equal(login.headers.get('x-frame-options'), 'DENY');
    if (login.status === 200) {
      const cookie = login.headers.get('set-cookie') ?? '';
      assert.ok(cookie.startsWith('__Host-mh-login=') && cookie.includes('Secure; HttpOnly; SameSite=Strict'));
      const html = await login.text();
      assert.ok(html.includes('accounts.google.com/gsi/client') && !html.includes('@'));
      const second = await fetch(`http://127.0.0.1:${op}/auth/login`, { headers: { cookie: cookie.split(';')[0] } });
      const nextHtml = await second.text();
      const flow = html.match(/nonce:'([\w-]+)'/)?.[1];
      assert.ok(flow && !nextHtml.includes(flow));
      assert.ok(second.headers.get('set-cookie')?.split(';')[0] === cookie.split(';')[0], 'another tab must not invalidate the first');
      const rejected = await fetch(`http://127.0.0.1:${op}/auth/google`, {
        method: 'POST', headers: { origin, cookie: cookie.split(';')[0], 'x-memory-flow': flow }, body: 'invalid',
      });
      assert.equal(rejected.status, 403);
      assert.ok(!rejected.headers.get('set-cookie')?.includes('__Host-mh-session='));
      assert.equal(await rejected.text(), 'invalid');
      const expired = await fetch(`http://127.0.0.1:${op}/auth/google`, {
        method: 'POST', headers: { origin, cookie: cookie.split(';')[0], 'x-memory-flow': flow }, body: 'invalid',
      });
      assert.equal(expired.status, 403);
      assert.equal(await expired.text(), 'expired');
    } else {
      assert.equal(login.status, 503);
      assert.equal(await login.text(), '');
    }
    for (const path of ['/owner/graph.json', '/owner/feed.json', '/owner/live.json', '/owner/search', '/owner/usage', '/owner/turns']) {
      const denied = await fetch(`http://127.0.0.1:${op}${path}`, { headers: { cookie: '__Host-mh-session=invalid' } });
      assert.equal(denied.status, 401);
      assert.equal(denied.headers.get('cache-control'), 'private, no-store');
      assert.equal(await denied.text(), '');
    }
    assert.deepEqual(Object.values(await call('/graph.json')), [500, 'error'], 'no database: no error text');
    assert.equal((await call('/live.json', `evil.example:${op}`)).status, 403);
    assert.equal((await call('/no-such-file-here')).status, 404, 'the 404 page answers 404, not 200');
    // Next's export writes connect.html beside a connect/ folder of RSC payloads: the page must win over the folder
    if (existsSync(join(ROOT, 'web', 'out', 'connect.html'))) assert.ok((await call('/connect')).body.includes('/mcp/claude'), '/connect serves connect.html');
  } finally { p.kill(); }
});

test('brain-serve --host: binds requested host and still enforces Host header guard', async () => {
  const hp = await freePort();
  const call = (path: string, host: string) => new Promise<number>((resolve, reject) => {
    request({ host: '127.0.0.1', port: hp, path, headers: { host } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on('error', reject).end();
  });
  const p = spawn(process.execPath, [join(ROOT, 'src', 'cli.ts'), 'brain-serve', '--open', '--host', '127.0.0.1', '--port', String(hp)],
    { cwd: ROOT, env: { ...process.env, MEMHUB_PG_PORT: '1' } });
  try {
    await new Promise<void>((resolve, reject) => {
      p.stdout.on('data', (d) => { if (String(d).includes(`127.0.0.1:${hp}`)) resolve(); });
      p.on('exit', (c) => reject(new Error(`brain-serve exited ${c}`)));
    });
    assert.equal(await call('/live.json', `127.0.0.1:${hp}`), 200);
    assert.equal(await call('/live.json', `evil.example:${hp}`), 403);
  } finally { p.kill(); }
});
