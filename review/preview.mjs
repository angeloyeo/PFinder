// Desktop-only entry point. The Cloudflare Worker has its own Access authenticator.
import {spawn} from 'node:child_process';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {mkdir, readFile, readdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {localD1} from './local-db.mjs';
import {createReviewHandler} from './worker.mjs';

const {values} = parseArgs({options: {
  port: {type:'string', default:'8793'},
  instance: {type:'string', default:'desktop'},
  country: {type:'string', default:'JP'},
  works: {type:'string'},
  reports: {type:'string', multiple:true, default:[]},
  progress: {type:'string'},
  'lookup-metadata': {type:'boolean', default:false},
}});
if (!/^[a-zA-Z0-9_-]{1,40}$/.test(values.instance) || !/^[A-Z]{2}$/.test(values.country)) {
  throw new Error('Use a short instance name and a two-letter country code.');
}
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid port');
const origin = 'http://127.0.0.1:' + port;
const root = fileURLToPath(new URL('../', import.meta.url));
const state = join(root, '.cache', 'review', values.instance);
const dbPath = join(state, 'review.sqlite');
const snapshot = join(state, 'snapshot');
const email = 'reviewer@preview.invalid';
const loginPage = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Preview sign-in · PFinder</title>
<style>
*{box-sizing:border-box}
body{margin:0;color:#111;background:#fff;font:16px/1.65 Arial,"Segoe UI",sans-serif}
main{width:min(440px,calc(100% - 40px));margin:clamp(36px,13vh,120px) auto}
header{display:flex;align-items:center;gap:9px;padding-bottom:22px;border-bottom:1px solid #e5e5e8}
.brand{font-size:25px;font-weight:750;letter-spacing:-1px}.symbol{display:grid;place-items:center;width:29px;height:30px;
background:#111;color:white;font-size:22px;line-height:1;border-radius:3px;font-weight:750}
.context{margin-left:auto;color:#65656b;font-size:13px}
h1{font-size:31px;letter-spacing:-1px;line-height:1.25;margin:30px 0 10px}
p{color:#65656b;margin:0 0 24px}label{display:block;color:#444;font-size:14px;font-weight:600}
input,button{width:100%;min-height:43px;border:1px solid #d3d3d7;border-radius:4px;font:inherit;padding:9px 12px}
input{background:white;margin:6px 0 16px}button{border-color:#111;background:#111;color:white;cursor:pointer;font-weight:600}
button:hover{background:#333}:focus-visible{outline:3px solid #819ee9;outline-offset:3px}
</style><main><header><span class="symbol" aria-hidden="true">P</span><span class="brand">PFinder</span>
<span class="context">Staff review</span></header><h1>Sign in to the local preview</h1>
<p>Enter the one-time code from the preview terminal. Review decisions and paper updates stay on this computer.</p>
<form action="/local-login" method="post"><label for="code">One-time code</label>
<input id="code" name="code" autocomplete="one-time-code" required autofocus>
<button type="submit">Sign in</button></form></main></html>`;

function runPython(args) {
  const useLauncher = process.platform === 'win32' && !process.env.REVIEW_PYTHON;
  const program = process.env.REVIEW_PYTHON || (useLauncher ? 'py' : 'python3');
  return new Promise((resolve, reject) => {
    const proc = spawn(program, useLauncher ? ['-3', ...args] : args, {
      cwd:root, stdio:'inherit', windowsHide:true, env:{...process.env, PYTHONUTF8:'1'},
    });
    proc.on('error', reject);
    proc.on('exit', code => code === 0 ? resolve() : reject(new Error('Python exited with ' + code)));
  });
}

await mkdir(state, {recursive:true});
const seed = join(state, 'candidates.sql');
const prepArgs = ['-m','review.prepare','--country',values.country,'--limit','30','--output',seed];
if (values.works) prepArgs.push('--works', values.works);
for (const report of values.reports) prepArgs.push('--reports', report);
if (values.progress) prepArgs.push('--progress', values.progress);
if (values['lookup-metadata']) prepArgs.push('--lookup-metadata');
await runPython(prepArgs);
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
db.exec('CREATE TABLE IF NOT EXISTS local_review_migrations(name TEXT PRIMARY KEY)');
const migrationDir = join(root, 'review', 'migrations');
for (const name of (await readdir(migrationDir)).filter(n => n.endsWith('.sql')).sort()) {
  if (db.prepare('SELECT 1 FROM local_review_migrations WHERE name=?').get(name)) continue;
  db.exec('BEGIN');
  try {
    db.exec(await readFile(join(migrationDir, name), 'utf8'));
    db.prepare('INSERT INTO local_review_migrations VALUES (?)').run(name);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
const importSql = await readFile(seed, 'utf8');
db.exec('BEGIN IMMEDIATE');
try {
  db.exec(importSql);
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}
db.prepare('INSERT OR IGNORE INTO review_members(email) VALUES (?)').run(email);

let sessions = new Map();
const cookieName = 'pfinder_review_' + port;
function sessionToken(cookieHeader) {
  const cookies = (cookieHeader || '').split(/;\s*/);
  return cookies.find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
}
function hasSession(cookieHeader) {
  return sessions.get(sessionToken(cookieHeader)) > Date.now();
}
const handler = createReviewHandler({authenticate(request) {
  return hasSession(request.headers.get('Cookie')) ? {email} : null;
}});
const env = {REVIEW_DB:localD1(db), REVIEW_PREVIEW:true};
let code;
function issueCode() {
  code = randomBytes(10).toString('hex');
  console.log('Login: ' + origin + '/local-login   Code: ' + code);
}
function applyQueued() {
  return runPython(['tools/apply_reviews.py', 'local', '--database', dbPath, '--data-dir', snapshot]);
}
// A prior process may have stopped just after recording an application request.
await applyQueued();
let processing = Promise.resolve();
const server = createServer(async (req, res) => {
  function send(status, body, extra = {}) {
    res.writeHead(status, {'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store',
      'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',
      'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", ...extra});
    res.end(body);
  }
  try {
    if (req.headers.host !== '127.0.0.1:' + port || !req.url.startsWith('/') || req.url.startsWith('//')) {
      return send(403, 'Forbidden');
    }
    const url = new URL(req.url, origin);
    if (url.origin !== origin) return send(403, 'Forbidden');
    if (!['GET','HEAD','POST'].includes(req.method)) return send(405, 'Method not allowed');
    if (req.method === 'POST' && req.headers.origin !== origin) return send(403, 'Forbidden');
    let body;
    if (req.method === 'POST') {
      let length = 0;
      const chunks = [];
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 32768) return send(413, 'Request too large');
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks);
    }
    // Only this path receives the existing /review/ cookie on the way in from the public site.
    if (url.pathname === '/review/login' && req.method === 'GET') {
      if (hasSession(req.headers.cookie)) return send(302, '', {Location:'/review/'});
      return send(200, loginPage, {'Content-Type':'text/html; charset=utf-8', 'Referrer-Policy':'same-origin'});
    }
    if (url.pathname === '/review/local-logout' && req.method === 'GET') {
      sessions.delete(sessionToken(req.headers.cookie));
      return send(303, '', {Location:'/local-login', 'Set-Cookie':cookieName + '=; HttpOnly; SameSite=Strict; Path=/review/; Max-Age=0'});
    }
    if (url.pathname === '/local-login') {
      if (req.method === 'GET') return send(302, '', {Location:'/review/login'});
      const supplied = Buffer.from(new URLSearchParams(body?.toString()).get('code') || '');
      if (req.method !== 'POST' || supplied.length !== code.length || !timingSafeEqual(supplied, Buffer.from(code))) {
        return send(401, 'That code is invalid or has already been used. Go back and enter the latest code from the preview terminal.');
      }
      const token = randomBytes(32).toString('hex');
      sessions = new Map([...sessions].filter(([,expires]) => expires > Date.now()));
      sessions.set(token, Date.now() + 8 * 3600000);
      issueCode();
      return send(303, '', {Location:'/review/', 'Set-Cookie':cookieName + '=' + token + '; HttpOnly; SameSite=Strict; Path=/review/; Max-Age=28800'});
    }
    const request = new Request(url, {method:req.method, headers:req.headers, body});
    let result = await handler(request, env);
    if (req.method === 'POST' && ['/review/api/decision', '/review/api/apply'].includes(url.pathname) && result.ok) {
      // All successful requests share one writer to the isolated CSV snapshot.
      processing = processing.catch(() => {}).then(applyQueued);
      await processing;
      const {doi} = JSON.parse(body);
      const detail = new URL('/review/api/candidate', origin);
      detail.searchParams.set('doi', doi);
      result = await handler(new Request(detail, {headers:req.headers}), env);
    }
    res.writeHead(result.status, Object.fromEntries(result.headers));
    res.end(Buffer.from(await result.arrayBuffer()));
  } catch (error) {
    console.error('Preview request failed:', error.message);
    send(500, 'The local preview could not complete the request. Check the preview terminal for details.');
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log('Local review data: ' + state);
  issueCode();
});
