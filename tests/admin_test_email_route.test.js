'use strict';

/**
 * The transactional-sender check must not be an open mail relay.
 *
 * `POST /api/test/send-test-email` had NO authentication and mailed a password
 * reset link to any address in the request body, so anyone could make the
 * platform send mail to anyone. It is replaced by `POST /api/admin/test-email`,
 * which requires an administrator and always mails the CALLER'S OWN address.
 *
 * The REAL server is booted here; only Supabase is substituted. RESEND_API_KEY is
 * empty, so the sender runs in its dev mode and no mail leaves the process.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');

const ROOT = path.resolve(__dirname, '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const PRELOAD = path.join(__dirname, 'helpers', 'fake-supabase-auth.js');
const SECRET = 'admin-test-email-secret';
const SCENARIO_FILE = path.join(os.tmpdir(), 'admin-test-email-' + process.pid + '.json');

const ADMIN_ID = 777;
const ADMIN_EMAIL = 'owner@example.test';

function scenario(isAdmin) {
  fs.writeFileSync(SCENARIO_FILE, JSON.stringify({
    user: {
      id: ADMIN_ID, name: 'Owner', email: ADMIN_EMAIL, password_hash: 'x',
      referral_code: 'OWN777', is_admin: isAdmin, environment: 'PRODUCTION'
    }
  }));
}

function freePort() {
  return new Promise(function (resolve) {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', function () {
      const port = server.address().port;
      server.close(function () { resolve(port); });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bootServer() {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      NODE_ENV: 'test', PORT: String(port), JWT_SECRET: SECRET, BASE_URL: base,
      SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_ANON_KEY: 'ate-anon', SUPABASE_SERVICE_KEY: 'ate-service',
      TELEGRAM_BOT_TOKEN: '', TELEGRAM_SUPPORT_CHAT_ID: '', TELEGRAM_ADMIN_IDS: '',
      PAYHIP_ENABLED: 'false', AUTH_SCENARIO_FILE: SCENARIO_FILE,
      // No provider credential: the sender must take its dev path, never the network.
      RESEND_API_KEY: '',
      NODE_OPTIONS: '--require ' + JSON.stringify(PRELOAD)
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d.toString(); });
  child.stderr.on('data', (d) => { output += d.toString(); });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('server exited early: ' + output);
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return { base, child, output: () => output };
    } catch (e) { /* not up yet */ }
    await sleep(120);
  }
  throw new Error('server did not become healthy\n' + output);
}

async function post(base, route, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body || {}) });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = { _raw: text.slice(0, 120) }; }
  return { status: res.status, json };
}

function tokenFor(isAdmin) {
  return jwt.sign({ id: ADMIN_ID, email: ADMIN_EMAIL, isAdmin: isAdmin, jti: 'jti-' + Math.random() },
    SECRET, { expiresIn: '1h' });
}

let server = null;

test.before(async function () {
  scenario(1);
  server = await bootServer();
});

test.after(async function () {
  if (server && server.child.exitCode === null) {
    try { server.child.kill('SIGTERM'); } catch (e) { /* already gone */ }
    await Promise.race([once(server.child, 'exit'), sleep(4000)]);
  }
});

test('1. the unauthenticated relay is gone', async function () {
  const res = await post(server.base, '/api/test/send-test-email', { email: 'attacker@example.test' });
  assert.strictEqual(res.status, 404);
  assert.strictEqual(res.json.error, 'Not found', 'the API 404 contract answers, not the SPA');
  assert.ok(!server.output().includes('PASSWORD RESET EMAIL'), 'nothing was mailed');
});

test('2. the replacement requires a session', async function () {
  const res = await post(server.base, '/api/admin/test-email', {});
  assert.strictEqual(res.status, 401);
});

test('3. a non-administrator is refused', async function () {
  const res = await post(server.base, '/api/admin/test-email', {}, tokenFor(false));
  assert.strictEqual(res.status, 403);
});

test('4. an administrator sends to their OWN address, ignoring any body address', async function () {
  const res = await post(server.base, '/api/admin/test-email',
    { email: 'attacker@example.test', to: 'attacker@example.test' }, tokenFor(true));
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.to, ADMIN_EMAIL, 'the recipient comes from the session');
  assert.strictEqual(res.json.mode, 'dev', 'no provider credential in this environment');
  assert.ok(!JSON.stringify(res.json).includes('attacker@example.test'), 'the body address is never used');
});

test('5. the test message carries no link, token or account data', function () {
  const start = SERVER.indexOf('async function sendTestEmail(to)');
  assert.ok(start > -1, 'the sender exists');
  const body = SERVER.slice(start, SERVER.indexOf('\n}\n', start));
  assert.ok(!/reset-password|token=|http/.test(body), 'no link and no token');
  assert.match(body, /No action is required/);
  assert.match(body, /subject: BRAND\.name \+ ' test email'/, 'the subject is brand-derived, not a literal');
});

test('6. both guards and a session-derived recipient are in the source', function () {
  const start = SERVER.indexOf("app.post('/api/admin/test-email'");
  assert.ok(start > -1);
  const route = SERVER.slice(start, SERVER.indexOf('\n});', start));
  assert.match(route, /authMiddleware, adminMiddleware/, 'administrator only');
  assert.match(route, /req\.user && req\.user\.email/, 'the recipient is the caller');
  assert.ok(!/req\.body/.test(route), 'the body cannot choose a recipient');
  // The removed route may only be mentioned in the explanatory comment.
  const code = SERVER.split('\n').filter((l) => !/^\s*(\*|\/\/)/.test(l)).join('\n');
  assert.ok(!code.includes('/api/test/send-test-email'), 'no executable reference remains');
});
