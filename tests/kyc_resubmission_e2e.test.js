'use strict';

/**
 * KYC DOCUMENT RE-UPLOAD - END-TO-END (real HTTP, real routes, real service).
 *
 * The reported journey was: a rejected identity document was removed, a
 * replacement was chosen, and the replacement would not upload - while the
 * removed document still appeared on screen. Every hop is exercised here:
 * authMiddleware, the route-scoped 15mb body parser, KYCService.uploadDocument,
 * Supabase Storage upload/remove, the soft delete on verification_documents and
 * the /api/kyc/status projection the Verification Center renders.
 *
 * Only the network is replaced (tests/helpers/fake-supabase-kyc.js, loaded with
 * NODE_OPTIONS=--require). No database, no mail, no production traffic.
 *
 * PII: every fixture below is invented.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');

const ROOT = path.resolve(__dirname, '..');
const PRELOAD = path.join(__dirname, 'helpers', 'fake-supabase-kyc.js');
const JWT_SECRET = 'kyc-resubmission-e2e-secret';
const SCENARIO_FILE = path.join(os.tmpdir(), 'kyc-e2e-' + process.pid + '.json');

const USER_REJECTED_ID = 61;
const USER_APPROVED_ID = 62;
const USER_REJECTED = { id: USER_REJECTED_ID, name: 'E2E Rejected', email: 'e2e-rejected@example.test', is_admin: 0, environment: 'PRODUCTION' };
const USER_APPROVED = { id: USER_APPROVED_ID, name: 'E2E Approved', email: 'e2e-approved@example.test', is_admin: 0, environment: 'PRODUCTION' };

const REJECTION_REASON = 'The document photo is cut off. Upload a clear photo of the page with your photo and expiry date.';

function profileFor(userId, id, status, reason) {
  return {
    id: id,
    user_id: userId,
    status: status,
    rejection_reason: reason || null,
    full_legal_name: 'E2E Fixture',
    date_of_birth: '1990-01-01',
    country: 'NL',
    residential_address: 'Fixture Street 1',
    submitted_at: '2026-11-01T10:00:00.000Z',
    reviewed_at: '2026-11-02T10:00:00.000Z',
    created_at: '2026-11-01T09:00:00.000Z',
    updated_at: '2026-11-02T10:00:00.000Z'
  };
}

function documentFor(userId, verificationId, id, type, storagePath) {
  return {
    id: id,
    user_id: userId,
    verification_id: verificationId,
    document_type: type,
    original_filename: 'fixture.jpg',
    stored_filename: 'fixture.jpg',
    storage_path: storagePath,
    mime_type: 'image/jpeg',
    file_size: 1024,
    file_hash: 'fixture-hash-' + id,
    is_uploaded: true,
    is_active: true,
    created_at: '2026-11-01T10:00:00.000Z'
  };
}

const TINY_JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0xFF, 0xD9]);

function writeScenario() {
  fs.writeFileSync(SCENARIO_FILE, JSON.stringify({
    users: [USER_REJECTED, USER_APPROVED],
    profiles: [
      profileFor(USER_REJECTED_ID, 801, 'rejected', REJECTION_REASON),
      profileFor(USER_APPROVED_ID, 802, 'approved', null)
    ],
    documents: [
      documentFor(USER_REJECTED_ID, 801, 901, 'passport', USER_REJECTED_ID + '/old-passport.jpg'),
      documentFor(USER_REJECTED_ID, 801, 902, 'selfie_with_id', USER_REJECTED_ID + '/selfie.jpg'),
      documentFor(USER_APPROVED_ID, 802, 911, 'passport', USER_APPROVED_ID + '/approved-passport.jpg')
    ],
    history: [
      {
        id: 950,
        user_id: USER_REJECTED_ID,
        previous_status: 'pending_review',
        new_status: 'rejected',
        rejection_reason: REJECTION_REASON,
        change_summary: 'Admin review: rejected',
        created_at: '2026-11-02T10:00:00.000Z'
      }
    ],
    storage: {
      ['kyc-documents/' + USER_REJECTED_ID + '/old-passport.jpg']: { base64: TINY_JPEG.toString('base64'), contentType: 'image/jpeg' },
      ['kyc-documents/' + USER_REJECTED_ID + '/selfie.jpg']: { base64: TINY_JPEG.toString('base64'), contentType: 'image/jpeg' },
      ['kyc-documents/' + USER_APPROVED_ID + '/approved-passport.jpg']: { base64: TINY_JPEG.toString('base64'), contentType: 'image/jpeg' }
    }
  }));
}

function tokenFor(user) {
  return jwt.sign(
    { id: user.id, email: user.email, name: user.name, isAdmin: user.is_admin === 1, environment: user.environment },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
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

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

let child = null;
let base = '';
let output = '';

async function waitForHealth(timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 25000);
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error('server exited early with code ' + child.exitCode + '\n' + output);
    }
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return;
    } catch (e) { /* not listening yet */ }
    await sleep(120);
  }
  throw new Error('server did not become healthy\n' + output);
}

async function request(route, options) {
  const opts = options || {};
  const headers = Object.assign({}, opts.headers || {});
  if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + route, {
    method: opts.method || 'GET',
    headers: headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = { _raw: text.slice(0, 400) }; }
  return { status: res.status, json: parsed, text: text };
}

/** A valid 1.2 MB JPEG: real magic bytes, arbitrary body, allowed type. */
function jpegBody(bytes, overrides) {
  const buf = Buffer.alloc(bytes, 0x41);
  buf[0] = 0xFF; buf[1] = 0xD8; buf[2] = 0xFF;
  return Object.assign({
    documentType: 'passport',
    fileName: 'replacement.jpg',
    mimeType: 'image/jpeg',
    fileData: buf.toString('base64')
  }, overrides || {});
}

function activeDocs(statusJson) {
  return (statusJson && statusJson.documents) || [];
}

test.before(async function () {
  writeScenario();
  const port = await freePort();
  base = 'http://127.0.0.1:' + port;

  child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      NODE_ENV: 'test',
      PORT: String(port),
      JWT_SECRET: JWT_SECRET,
      BASE_URL: base,
      SUPABASE_URL: 'http://127.0.0.1:1',
      SUPABASE_ANON_KEY: 'kyc-e2e-anon',
      SUPABASE_SERVICE_KEY: 'kyc-e2e-service',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_SUPPORT_CHAT_ID: '',
      TELEGRAM_ADMIN_IDS: '',
      PAYHIP_ENABLED: 'false',
      KYC_SCENARIO_FILE: SCENARIO_FILE,
      NODE_OPTIONS: '--require ' + JSON.stringify(PRELOAD)
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', function (d) { output += d.toString(); });
  child.stderr.on('data', function (d) { output += d.toString(); });

  await waitForHealth();
});

test.after(async function () {
  if (child && child.exitCode === null) {
    try { child.kill('SIGTERM'); } catch (e) { /* already gone */ }
    await Promise.race([once(child, 'exit'), sleep(3000)]);
  }
  try { fs.unlinkSync(SCENARIO_FILE); } catch (e) { /* optional */ }
});

// ===========================================================================
// The reported journey, in order. These tests share one server process, so the
// mutations a customer makes are visible to the next step - exactly as in the
// browser.
// ===========================================================================

test('1. the rejected document and its reason are visible to the customer', async function () {
  const res = await request('/api/kyc/status', { token: tokenFor(USER_REJECTED) });
  assert.strictEqual(res.status, 200, res.text);
  assert.strictEqual(res.json.profile.status, 'rejected');
  assert.strictEqual(res.json.profile.rejectionReason, REJECTION_REASON);
  const docs = activeDocs(res.json);
  assert.strictEqual(docs.length, 2, 'both uploaded documents are listed');
  assert.ok(docs.some(function (d) { return d.type === 'passport'; }));
  assert.ok(docs.some(function (d) { return d.type === 'selfie_with_id'; }));
});

test('2. a rejected upload is refused cleanly and creates no row', async function () {
  const before = activeDocs((await request('/api/kyc/status', { token: tokenFor(USER_REJECTED) })).json).length;
  const res = await request('/api/kyc/upload', {
    method: 'POST',
    token: tokenFor(USER_REJECTED),
    body: jpegBody(2048, { mimeType: 'application/pdf', fileName: 'id.pdf' })
  });
  assert.notStrictEqual(res.status, 200, 'an unsupported type must not be accepted');
  const after = activeDocs((await request('/api/kyc/status', { token: tokenFor(USER_REJECTED) })).json).length;
  assert.strictEqual(after, before, 'a refused upload changes nothing');
});

test('3. the customer can retry immediately after a failed upload', async function () {
  const res = await request('/api/kyc/upload', {
    method: 'POST',
    token: tokenFor(USER_REJECTED),
    body: jpegBody(1.2 * 1024 * 1024)
  });
  assert.strictEqual(res.status, 200, res.text);
  assert.ok(res.json.document && res.json.document.id, 'the replacement is stored');

  const status = await request('/api/kyc/status', { token: tokenFor(USER_REJECTED) });
  const passports = activeDocs(status.json).filter(function (d) { return d.type === 'passport'; });
  assert.strictEqual(passports.length, 1, 'exactly one ACTIVE passport remains');
  assert.notStrictEqual(String(passports[0].id), '901', 'the rejected document was superseded');
  assert.ok(activeDocs(status.json).some(function (d) { return d.type === 'selfie_with_id'; }), 'the selfie is untouched');
  assert.match(output, /STORAGE_UPLOAD .*size=1258291/, 'the file really reached storage');
  assert.match(output, /STORAGE_REMOVE .*old-passport\.jpg/, 'the superseded file was removed');
});

test('4. removing a stored document frees the upload slot', async function () {
  const status = await request('/api/kyc/status', { token: tokenFor(USER_REJECTED) });
  const passport = activeDocs(status.json).filter(function (d) { return d.type === 'passport'; })[0];

  const del = await request('/api/kyc/document/' + passport.id, {
    method: 'DELETE',
    token: tokenFor(USER_REJECTED)
  });
  assert.strictEqual(del.status, 200, del.text);

  const after = await request('/api/kyc/status', { token: tokenFor(USER_REJECTED) });
  assert.strictEqual(activeDocs(after.json).filter(function (d) { return d.type === 'passport'; }).length, 0);
  assert.ok(activeDocs(after.json).some(function (d) { return d.type === 'selfie_with_id'; }), 'the other document is unaffected');
});

test('5. after removal the replacement uploads and is the active document', async function () {
  const res = await request('/api/kyc/upload', {
    method: 'POST',
    token: tokenFor(USER_REJECTED),
    body: jpegBody(1.2 * 1024 * 1024, { fileName: 'after-removal.jpg' })
  });
  assert.strictEqual(res.status, 200, res.text);
  const createdId = res.json.document.id;

  const status = await request('/api/kyc/status', { token: tokenFor(USER_REJECTED) });
  const passports = activeDocs(status.json).filter(function (d) { return d.type === 'passport'; });
  assert.strictEqual(passports.length, 1);
  assert.strictEqual(String(passports[0].id), String(createdId));
  assert.strictEqual(status.json.completion.complete, true, 'a complete set is ready for review');
});

test('6. the replacement can be submitted and enters review; the rejection history survives', async function () {
  const submit = await request('/api/kyc/submit', { method: 'POST', token: tokenFor(USER_REJECTED) });
  assert.strictEqual(submit.status, 200, submit.text);

  const status = await request('/api/kyc/status', { token: tokenFor(USER_REJECTED) });
  assert.strictEqual(status.json.profile.status, 'pending_review');
  assert.strictEqual(status.json.profile.rejectionReason, null, 'the active reason is cleared on resubmission');
  const stillRecorded = (status.json.history || []).some(function (h) {
    return h.newStatus === 'rejected' && h.rejectionReason === REJECTION_REASON;
  });
  assert.ok(stillRecorded, 'the previous rejection stays in the audit history');

  const resubmitted = (status.json.history || []).some(function (h) {
    return h.previousStatus === 'rejected' && h.newStatus === 'pending_review';
  });
  assert.ok(resubmitted, 'the resubmission is recorded');
});

test('7. a document cannot be replaced while the new submission is in review', async function () {
  const status = await request('/api/kyc/status', { token: tokenFor(USER_REJECTED) });
  const passport = activeDocs(status.json).filter(function (d) { return d.type === 'passport'; })[0];

  const del = await request('/api/kyc/document/' + passport.id, {
    method: 'DELETE',
    token: tokenFor(USER_REJECTED)
  });
  assert.notStrictEqual(del.status, 200, 'removing evidence under review is refused');
  assert.match(del.text, /under review/i);

  const upload = await request('/api/kyc/upload', {
    method: 'POST',
    token: tokenFor(USER_REJECTED),
    body: jpegBody(4096)
  });
  assert.notStrictEqual(upload.status, 200, 'uploading while under review is refused');
  assert.match(upload.text, /under review/i);

  const after = await request('/api/kyc/status', { token: tokenFor(USER_REJECTED) });
  assert.strictEqual(after.json.profile.status, 'pending_review');
  assert.strictEqual(activeDocs(after.json).filter(function (d) { return d.type === 'passport'; }).length, 1);
});

test('8. an approved document cannot be removed and is never touched', async function () {
  const before = await request('/api/kyc/status', { token: tokenFor(USER_APPROVED) });
  assert.strictEqual(before.json.profile.status, 'approved');
  const doc = activeDocs(before.json)[0];

  const del = await request('/api/kyc/document/' + doc.id, {
    method: 'DELETE',
    token: tokenFor(USER_APPROVED)
  });
  assert.notStrictEqual(del.status, 200, 'approved evidence must be preserved');
  assert.match(del.text, /verified/i);

  const after = await request('/api/kyc/status', { token: tokenFor(USER_APPROVED) });
  assert.strictEqual(activeDocs(after.json).length, 1);
  assert.strictEqual(after.json.profile.status, 'approved', 'the approval is unchanged');
});

test('9. one customer can never touch another customer\'s document', async function () {
  const victim = await request('/api/kyc/status', { token: tokenFor(USER_APPROVED) });
  const doc = activeDocs(victim.json)[0];
  const del = await request('/api/kyc/document/' + doc.id, {
    method: 'DELETE',
    token: tokenFor(USER_REJECTED)
  });
  assert.notStrictEqual(del.status, 200, 'the id is scoped to the authenticated user');
  const preview = await request('/api/kyc/document/' + doc.id, { token: tokenFor(USER_REJECTED) });
  assert.notStrictEqual(preview.status, 200, 'the preview is scoped to the authenticated user');
});

test('10. the flow requires authentication at every step', async function () {
  assert.strictEqual((await request('/api/kyc/status')).status, 401);
  assert.strictEqual((await request('/api/kyc/upload', { method: 'POST', body: jpegBody(1024) })).status, 401);
  assert.strictEqual((await request('/api/kyc/document/901', { method: 'DELETE' })).status, 401);
  assert.strictEqual((await request('/api/kyc/submit', { method: 'POST' })).status, 401);
});
