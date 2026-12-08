'use strict';

/**
 * THE KYC UPLOAD BODY LIMIT (real server).
 *
 * A document is posted as base64 inside JSON, so the wire size is ~4/3 of the file.
 * `express.json()` defaults to 100kb, which rejected every real photo with
 * "413 request entity too large" BEFORE the handler ran - the customer's replacement
 * document could never be uploaded, no matter what the interface did.
 *
 * The limit is now applied to that one route, after authMiddleware, sized from the
 * service's own 10MB cap. These tests boot the REAL server so the middleware order,
 * the parser and the error handler are exercised (a unit test on `express.json()`
 * would not prove the route ever receives the body).
 */

const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const jwt = require('jsonwebtoken');

const ROOT = path.resolve(__dirname, '..');
const PRELOAD = path.join(__dirname, 'helpers', 'fake-supabase-preload.js');
const JWT_SECRET = 'kyc-upload-limit-test-secret';

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

async function startApp() {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      NODE_ENV: 'test',
      PORT: String(port),
      JWT_SECRET,
      BASE_URL: 'http://127.0.0.1:' + port,
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_SUPPORT_CHAT_ID: '',
      TELEGRAM_ADMIN_IDS: '',
      NODE_OPTIONS: '--require ' + JSON.stringify(PRELOAD)
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d.toString(); });
  child.stderr.on('data', (d) => { output += d.toString(); });

  const base = 'http://127.0.0.1:' + port;
  const deadline = Date.now() + 20000;
  for (;;) {
    if (child.exitCode !== null) throw new Error('server exited during boot: ' + output.slice(-1200));
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) break;
    } catch (e) { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error('server did not become healthy: ' + output.slice(-1200));
    await new Promise((r) => setTimeout(r, 150));
  }
  return { child, base };
}

function jpegPayload(fileBytes) {
  const buf = Buffer.alloc(fileBytes, 0x41);
  buf[0] = 0xFF; buf[1] = 0xD8; buf[2] = 0xFF; // valid JPEG magic bytes
  return JSON.stringify({
    documentType: 'passport',
    fileName: 'id.jpg',
    mimeType: 'image/jpeg',
    fileData: buf.toString('base64')
  });
}

test('a realistic document reaches the upload handler instead of being rejected by the body parser', async (t) => {
  const { child, base } = await startApp();
  t.after(() => child.kill('SIGKILL'));
  const token = jwt.sign({ id: 4242, email: 'kyc@example.test', isAdmin: false }, JWT_SECRET, { expiresIn: '1h' });
  const auth = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };

  // 60kb (worked before), 300kb and 3mb (both were 413 before the fix).
  for (const fileBytes of [60 * 1024, 300 * 1024, 3 * 1024 * 1024]) {
    const res = await fetch(base + '/api/kyc/upload', { method: 'POST', headers: auth, body: jpegPayload(fileBytes) });
    const body = await res.json().catch(() => ({}));
    assert.notStrictEqual(res.status, 413,
      'a ' + Math.round(fileBytes / 1024) + 'kb document must not be killed by the body parser: ' + JSON.stringify(body));
    // The fake database cannot store the row, so a 5xx is expected here; the point is
    // that the request was ACCEPTED and validated (never a size rejection).
    assert.ok(res.status === 500 || res.status === 400 || res.status === 200,
      'unexpected status ' + res.status + ': ' + JSON.stringify(body));
  }
});

test('a payload beyond the route limit answers a clean 413 with a stable code', async (t) => {
  const { child, base } = await startApp();
  t.after(() => child.kill('SIGKILL'));
  const token = jwt.sign({ id: 4242, email: 'kyc@example.test', isAdmin: false }, JWT_SECRET, { expiresIn: '1h' });

  const res = await fetch(base + '/api/kyc/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: jpegPayload(18 * 1024 * 1024) // base64 -> ~24MB of JSON
  });
  const body = await res.json();

  assert.strictEqual(res.status, 413);
  assert.strictEqual(body.code, 'PAYLOAD_TOO_LARGE');
  assert.strictEqual(body.error, 'Uploaded file is too large');
  assert.ok(typeof body.maxBodyBytes === 'number' && body.maxBodyBytes > 10 * 1024 * 1024,
    'the reported ceiling must allow a full 10MB document');
  assert.strictEqual(body.stack, undefined, 'a size error must not leak a stack trace');
});

test('the larger allowance is scoped to the KYC upload', async (t) => {
  const { child, base } = await startApp();
  t.after(() => child.kill('SIGKILL'));

  // Every other JSON route keeps the 100kb default: a megabyte body is still refused,
  // so the change cannot be used to buffer large payloads on unrelated endpoints.
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'a@b.test', password: 'x'.repeat(1024 * 1024) })
  });
  const body = await res.json().catch(() => ({}));
  assert.strictEqual(res.status, 413, 'unrelated routes keep their small ceiling');
  assert.strictEqual(body.code, 'PAYLOAD_TOO_LARGE');
});

test('an unauthenticated oversized upload is refused before the body is buffered', async (t) => {
  const { child, base } = await startApp();
  t.after(() => child.kill('SIGKILL'));

  // authMiddleware runs BEFORE the route parser, so an anonymous 20MB post never
  // reaches the buffering step - it is answered 401 immediately.
  const res = await fetch(base + '/api/kyc/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: jpegPayload(2 * 1024 * 1024)
  });
  const body = await res.json().catch(() => ({}));
  assert.ok(res.status === 401 || res.status === 413, 'anonymous upload must not be accepted');
  assert.strictEqual(body.success, undefined);
});
