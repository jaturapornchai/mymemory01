import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const ORIGIN = 'https://memory.bcaicloud.com';
const keys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const SESSION = '__Host-mh-session';
const CHALLENGE = '__Host-mh-login';
const random = () => randomBytes(32).toString('base64url');
const cookie = (name: string, value: string) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict${value ? '' : '; Max-Age=0'}`;
function read(req: IncomingMessage, name: string) {
  return (req.headers.cookie ?? '').split(';').map(x => x.trim()).find(x => x.startsWith(name + '='))?.slice(name.length + 1) ?? '';
}

export async function readText(req: IncomingMessage, limit: number) {
  if (req.method !== 'POST' || req.headers.origin !== ORIGIN ||
      req.headers['content-type']?.split(';')[0] !== 'text/plain') return '';
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return '';
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function verifiedUntil(token: string, nonce: string, audience: string, owner: string) {
  const { payload: p } = await jwtVerify(token, keys, {
    algorithms: ['RS256'], issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience, requiredClaims: ['sub', 'iat', 'exp', 'nonce'], maxTokenAge: '5m', clockTolerance: 5,
  });
  if (p.nonce !== nonce) return 'expired';
  if (p.aud !== audience || (p.azp !== undefined && p.azp !== audience)) return 'invalid';
  if (p.email_verified !== true || typeof p.email !== 'string' ||
      createHash('sha256').update(p.email.toLowerCase()).digest('hex') !== owner) return 'account';
  return Math.min(p.exp! * 1000, Date.now() + 3600000);
}

export function brainAuth() {
  const client = process.env.MEMHUB_GOOGLE_CLIENT_ID?.trim() ?? '';
  // sha256 of the owner's Gmail address in lower case. Not in the repo: a hash of a guessable address gives the address away.
  const owner = process.env.MEMHUB_OWNER_EMAIL_SHA256?.trim().toLowerCase() ?? '';
  const enabled = /^[0-9]+-[a-zA-Z0-9_-]{1,160}\.apps\.googleusercontent\.com$/.test(client) && /^[0-9a-f]{64}$/.test(owner);
  const challenges = new Map<string, { browser: string; until: number }>();
  const sessions = new Map<string, number>();
  const timer = setInterval(() => {
    for (const [id, item] of challenges) if (item.until <= Date.now()) challenges.delete(id);
    for (const [id, until] of sessions) if (until <= Date.now()) sessions.delete(id);
  }, 60000);
  timer.unref();

  async function login(req: IncomingMessage, res: ServerResponse) {
    const browser = read(req, CHALLENGE);
    const flow = req.headers['x-memory-flow'];
    if (req.headers.origin !== ORIGIN || typeof flow !== 'string') return res.writeHead(403).end('origin');
    const challenge = challenges.get(flow);
    if (!browser) return res.writeHead(403).end('cookies');
    if (!challenge || challenge.until <= Date.now() || challenge.browser !== browser) return res.writeHead(403).end('expired');
    challenges.delete(flow);
    const token = await readText(req, 8192);
    if (!token) return res.writeHead(403).end('invalid');
    const until = await verifiedUntil(token, flow, client, owner).catch((e: unknown) => {
      const code = (e as { code?: string })?.code;
      if (code === 'ERR_JWT_EXPIRED') return 'expired';
      return !code || code === 'ERR_JWKS_TIMEOUT' || code === 'ERR_JOSE_GENERIC' ? 'unavailable' : 'invalid';
    });
    if (typeof until !== 'number') return res.writeHead(until === 'unavailable' ? 503 : 403).end(until);
    if (until <= Date.now()) return res.writeHead(403).end('expired');
    const sid = random();
    sessions.delete(read(req, SESSION));
    sessions.set(sid, until);
    return res.writeHead(204, { 'Set-Cookie': cookie(SESSION, sid) }).end();
  }

  function route(req: IncomingMessage, res: ServerResponse, path: string) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!enabled) return res.writeHead(503).end();
    if (path === '/auth/logout' && req.method === 'POST' && req.headers.origin === ORIGIN) {
      sessions.delete(read(req, SESSION));
      return res.writeHead(303, { Location: '/', 'Set-Cookie': cookie(SESSION, '') }).end();
    }
    if (path === '/auth/google' && req.method === 'POST') return login(req, res);
    if (path !== '/auth/login' || req.method !== 'GET') return res.writeHead(404).end();
    if (challenges.size >= 1024) return res.writeHead(429).end();
    // Keep the same browser binding across tabs, with a single-use nonce for each rendered button.
    const existing = read(req, CHALLENGE);
    const id = /^[a-zA-Z0-9_-]{43}$/.test(existing) ? existing : random();
    const nonce = random(), script = random();
    challenges.set(nonce, { browser: id, until: Date.now() + 300000 });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': cookie(CHALLENGE, id),
      'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      'Content-Security-Policy': `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; script-src 'nonce-${script}' https://accounts.google.com/gsi/client; style-src 'unsafe-inline' https://accounts.google.com/gsi/style; frame-src https://accounts.google.com/gsi/; connect-src 'self' https://accounts.google.com/gsi/`,
    });
    return res.end(loginPage(client, nonce, script));
  }
  const expires = (req: IncomingMessage) => sessions.get(read(req, SESSION)) ?? 0;
  return { enabled, route, expires };
}

function loginPage(client: string, nonce: string, script: string) {
  return `<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>เข้าสู่ระบบ | Memory Hub</title><style>
body{margin:0;display:grid;place-items:center;min-height:100dvh;background:radial-gradient(ellipse at top,#102854,#070c1b 70%);color:#f1f6ff;font:16px/1.65 system-ui}
main{background:#0c1730;border:1px solid #29446a;border-radius:24px;text-align:center;padding:32px 16px;width:min(360px,85vw)}
h1{margin:0;font-size:28px}h1 span,a{color:#79d8ff}p{color:#c6d6ef}#google:not([hidden]){display:flex;justify-content:center;margin:26px auto}a{text-underline-offset:4px}
</style><main><h1>Memory <span>Hub</span></h1><p>เข้าสู่ระบบเพื่อดูรายละเอียดความจำ<br>เฉพาะบัญชีเจ้าของ</p>
<div id="google"></div><p id="msg" role="status">กำลังเชื่อมต่อ Google…</p><a hidden id="retry" href="/auth/login">ลองเข้าสู่ระบบอีกครั้ง</a><p><a href="/">กลับไปดูกราฟสาธารณะ</a></p></main>
<script nonce="${script}">
const msg=document.getElementById('msg');
const messages=new Map([
 ['expired','หน้าเข้าสู่ระบบหมดอายุ กรุณาเริ่มใหม่'],
 ['cookies','ไม่พบคุกกี้สำหรับยืนยันตัวตน โปรดเปิดใช้คุกกี้ของเว็บไซต์นี้'],
 ['account','บัญชีนี้ไม่มีสิทธิ์ดูรายละเอียด โปรดเลือกบัญชีเจ้าของ'],
 ['invalid','ตรวจสอบการยืนยันจาก Google ไม่สำเร็จ กรุณาลองใหม่'],
 ['origin','กรุณาเปิดหน้าเข้าสู่ระบบจากเว็บไซต์ Memory Hub โดยตรง']
]);
function fail(reason){
 document.getElementById('google').hidden=true;
 msg.textContent=messages.get(reason)||'เชื่อมต่อบริการยืนยันตัวตนไม่ได้ชั่วคราว กรุณาลองใหม่';
 document.getElementById('retry').hidden=false
}
async function verify(result){
 msg.textContent='กำลังตรวจสอบสิทธิ์…';
 try{const r=await fetch('/auth/google',{method:'POST',headers:{'x-memory-flow':'${nonce}'},body:result.credential,cache:'no-store'});
 if(r.status===204){location.replace('/?owner=1');return}
 fail(await r.text())}catch{fail()}
}
window.onload=()=>{try{google.accounts.id.initialize({client_id:'${client}',nonce:'${nonce}',callback:verify,auto_select:false});
google.accounts.id.renderButton(document.getElementById('google'),{theme:'outline',size:'large',locale:'th',shape:'pill'});
msg.textContent=''}catch{fail()}}
</script><script src="https://accounts.google.com/gsi/client?hl=th" async defer></script></html>`;
}
