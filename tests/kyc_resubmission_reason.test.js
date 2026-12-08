'use strict';

/**
 * KYC resubmission reason - regression tests.
 *
 * ROOT CAUSE these tests pin: `KYCService.adminReview()` persisted the review
 * reason only for a REJECTION (`action === 'rejected' ? reason : null`). A
 * resubmission request therefore stored NULL in
 * verification_profiles.rejection_reason, which is the column the authenticated
 * `GET /api/kyc/status` endpoint returns, so the customer could not see WHY the
 * documents were sent back. The Verification Center also only rendered a reason
 * for `rejected`, and the admin-entered text was interpolated into the email
 * HTML unescaped.
 *
 * The tests are layered:
 *   1. template unit tests for services/kycEmails.js (reason present, escaped);
 *   2. service unit tests for adminReview / submitForReview persistence;
 *   3. REAL-HTTP tests: the real server against an offline Supabase + Resend
 *      substitute (tests/helpers/fake-supabase-kyc.js) - admin requests a
 *      resubmission, the owner reads it back, another account cannot, the
 *      customer resubmits and the reason clears;
 *   4. the REAL `populateVerificationUI()` executed in a vm to prove the
 *      Verification Center renders the reason for resubmission_required only.
 *
 * PII RULE: the fixtures below are invented. No real name, email, document or
 * reason from production is used anywhere.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');

const { readLf } = require('./helpers/text');

const ROOT = path.resolve(__dirname, '..');
const PRELOAD = path.join(__dirname, 'helpers', 'fake-supabase-kyc.js');
const JWT_SECRET = 'kyc-resubmission-test-secret';
const SCENARIO_FILE = path.join(os.tmpdir(), 'kyc-resub-' + process.pid + '.json');
const EMAIL_FILE = path.join(os.tmpdir(), 'kyc-resub-email-' + process.pid + '.jsonl');

const INDEX = readLf(path.join(ROOT, 'public', 'index.html'));
const SERVER = readLf(path.join(ROOT, 'server.js'));
const KYC_SERVICE = readLf(path.join(ROOT, 'services', 'KYCService.js'));
const LANGS = ['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'];

const REASON = 'The selfie is blurry. Please retake it holding your passport next to your face.';
const REASON_HTML = 'Please retake the selfie <img src=x onerror="alert(\'x\')"> & upload it again.';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const USER_RESUB = { id: 42, name: 'Resub Fixture', email: 'resub@example.test', is_admin: 0, environment: 'PRODUCTION' };
const USER_OTHER = { id: 43, name: 'Other Fixture', email: 'other@example.test', is_admin: 0, environment: 'PRODUCTION' };
const USER_ADMIN = { id: 7, name: 'Admin Fixture', email: 'admin@example.test', is_admin: 1, environment: 'PRODUCTION' };
const USER_APPROVED = { id: 51, name: 'Approved Fixture', email: 'approved@example.test', is_admin: 0, environment: 'PRODUCTION' };
const USER_PENDING = { id: 52, name: 'Pending Fixture', email: 'pending@example.test', is_admin: 0, environment: 'PRODUCTION' };
const USER_REJECTED = { id: 53, name: 'Rejected Fixture', email: 'rejected@example.test', is_admin: 0, environment: 'PRODUCTION' };
// A request made BEFORE the reason was persisted: the profile column is null and
// the only copy lives in verification_history.
const USER_LEGACY = { id: 54, name: 'Legacy Fixture', email: 'legacy@example.test', is_admin: 0, environment: 'PRODUCTION' };
const LEGACY_REASON = 'Legacy request: the document photo was cut off.';

function profileFor(userId, id, status, reason) {
  return {
    id: id,
    user_id: userId,
    status: status,
    rejection_reason: reason || null,
    full_legal_name: 'Fixture Name',
    date_of_birth: '1990-01-01',
    country: 'NL',
    residential_address: 'Fixture Street 1',
    submitted_at: '2026-11-01T10:00:00.000Z',
    reviewed_at: null,
    created_at: '2026-11-01T09:00:00.000Z',
    updated_at: '2026-11-01T10:00:00.000Z'
  };
}

function documentFor(userId, verificationId, id, type) {
  return {
    id: id,
    user_id: userId,
    verification_id: verificationId,
    document_type: type,
    original_filename: 'fixture.jpg',
    mime_type: 'image/jpeg',
    file_size: 1024,
    is_active: true,
    uploaded_completed_at: '2026-11-01T10:00:00.000Z',
    created_at: '2026-11-01T10:00:00.000Z'
  };
}

function writeScenario() {
  fs.writeFileSync(SCENARIO_FILE, JSON.stringify({
    users: [USER_RESUB, USER_OTHER, USER_ADMIN, USER_APPROVED, USER_PENDING, USER_REJECTED, USER_LEGACY],
    profiles: [
      profileFor(42, 501, 'pending_review', null),
      profileFor(51, 551, 'approved', null),
      profileFor(52, 552, 'pending_review', null),
      profileFor(53, 553, 'rejected', 'Blurry document (fixture)'),
      profileFor(54, 554, 'resubmission_required', null)
    ],
    documents: [
      documentFor(42, 501, 601, 'passport'),
      documentFor(42, 501, 602, 'selfie_with_id')
    ],
    history: [
      // Seeded OLDEST FIRST. The route asks for created_at descending and the
      // offline Supabase honours `order=`, so a correct implementation reports
      // the newer reason below (the resolver also guards against unsorted input).
      {
        id: 700,
        user_id: 54,
        previous_status: 'pending_review',
        new_status: 'resubmission_required',
        rejection_reason: 'Older attempt: the document was cropped.',
        created_at: '2026-09-01T10:00:00.000Z'
      },
      {
        id: 701,
        user_id: 54,
        previous_status: 'pending_review',
        new_status: 'resubmission_required',
        rejection_reason: LEGACY_REASON,
        created_at: '2026-10-01T10:00:00.000Z'
      }
    ]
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
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = { _raw: text.slice(0, 400) }; }
  return { status: res.status, json: json, text: text };
}

function emails() {
  try {
    return fs.readFileSync(EMAIL_FILE, 'utf8').trim().split('\n').filter(Boolean).map(function (line) {
      return JSON.parse(line);
    });
  } catch (e) {
    return [];
  }
}

test.before(async function () {
  writeScenario();
  try { fs.unlinkSync(EMAIL_FILE); } catch (e) { /* first run */ }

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
      SUPABASE_ANON_KEY: 'kyc-resub-anon',
      SUPABASE_SERVICE_KEY: 'kyc-resub-service',
      RESEND_API_KEY: 'kyc-resub-mail-key',
      EMAIL_FROM: 'Kalderix <noreply@example.test>',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_SUPPORT_CHAT_ID: '',
      TELEGRAM_ADMIN_IDS: '',
      PAYHIP_ENABLED: 'false',
      KYC_SCENARIO_FILE: SCENARIO_FILE,
      KYC_FAKE_EMAIL_FILE: EMAIL_FILE,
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
  try { fs.unlinkSync(EMAIL_FILE); } catch (e) { /* optional */ }
});

// ===========================================================================
// 1. Email templates: the reason is present and escaped
// ===========================================================================
const kycEmails = require('../services/kycEmails');
const { BRAND } = require('../services/brand');

test('1. the resubmission email carries the admin reason verbatim', function () {
  const mail = kycEmails.buildResubmissionEmail({ userName: 'Fixture User', reason: REASON });
  assert.strictEqual(mail.subject, 'KYC Resubmission Required - ' + BRAND.name);
  assert.ok(mail.html.indexOf(REASON) !== -1, 'the exact reason must appear in the body');
  assert.match(mail.html, /Reason for resubmission:/);
  assert.match(mail.html, /Verification Center/);
});

test('2. HTML in the reason is escaped, never rendered as markup', function () {
  const mail = kycEmails.buildResubmissionEmail({ userName: 'Fixture User', reason: REASON_HTML });
  assert.ok(mail.html.indexOf('<img') === -1, 'an injected tag must never survive');
  assert.ok(mail.html.indexOf('&lt;img') !== -1, 'the tag must be present but escaped');
  assert.ok(mail.html.indexOf('&quot;') !== -1, 'quotes must be escaped');
  assert.ok(mail.html.indexOf('&#39;') !== -1, 'apostrophes must be escaped');
  assert.ok(mail.html.indexOf('&amp;') !== -1, 'ampersands must be escaped');
});

test('3. the customer name is escaped in every KYC template', function () {
  const name = 'Fixtures <b>Name</b>';
  for (const key of ['buildResubmissionEmail', 'buildRejectionEmail', 'buildApprovedEmail', 'buildSubmittedEmail']) {
    const mail = kycEmails[key]({ userName: name, reason: REASON });
    assert.ok(mail.html.indexOf('<b>') === -1, key + ' must not render the raw name');
    assert.ok(mail.html.indexOf('&lt;b&gt;') !== -1, key + ' must escape the name');
  }
});

test('4. the rejection email keeps its reason and is escaped the same way', function () {
  const mail = kycEmails.buildRejectionEmail({ userName: 'Fixture User', reason: REASON_HTML });
  assert.strictEqual(mail.subject, 'KYC Verification Rejected - ' + BRAND.name);
  assert.ok(mail.html.indexOf('<img') === -1);
  assert.ok(mail.html.indexOf('&lt;img') !== -1);
});

test('5. ordinary text is not double-escaped', function () {
  const mail = kycEmails.buildResubmissionEmail({ userName: 'Fixture User', reason: 'Please retake the selfie.' });
  assert.ok(mail.html.indexOf('Please retake the selfie.') !== -1);
  assert.ok(mail.html.indexOf('&amp;lt;') === -1);
});

test('6. server.js renders KYC email bodies through the escaped templates', function () {
  assert.match(SERVER, /buildResubmissionEmail\(\{ userName: user\.name, reason: reason \}\)/);
  assert.match(SERVER, /buildRejectionEmail\(\{ userName: user\.name, reason: reason \}\)/);
  assert.match(SERVER, /buildApprovedEmail\(\{ userName: user\.name \}\)/);
  assert.match(SERVER, /buildSubmittedEmail\(\{ userName: user\.name \}\)/);
  // The old inline interpolation of an admin-entered reason must be gone.
  assert.ok(SERVER.indexOf('${reason}') === -1, 'no raw reason interpolation may remain');
  assert.ok(SERVER.indexOf('<p>Dear ${user.name') === -1, 'no raw name interpolation may remain');
});

// ===========================================================================
// 2. Service: persistence for each review action
// ===========================================================================
function fakeSupabase(state) {
  return {
    from: function (table) {
      let mode = 'select';
      let payload = null;
      const chain = {
        select: function () { return chain; },
        eq: function () { return chain; },
        order: function () { return chain; },
        limit: function () { return chain; },
        update: function (row) {
          mode = 'update';
          payload = row;
          state.updates.push({ table: table, row: row });
          return chain;
        },
        insert: function (row) {
          mode = 'insert';
          payload = row;
          state.inserts.push({ table: table, row: row });
          return chain;
        },
        single: function () {
          if (mode === 'update') {
            return Promise.resolve({ data: Object.assign({}, state.profile, payload), error: null });
          }
          if (mode === 'select' && table === 'verification_profiles') {
            return Promise.resolve({ data: state.profile, error: null });
          }
          return Promise.resolve({ data: payload || null, error: null });
        },
        then: function (resolve, reject) {
          if (mode === 'select' && table === 'verification_documents') {
            return Promise.resolve({ data: state.documents || [], error: null }).then(resolve, reject);
          }
          return Promise.resolve({ data: mode === 'insert' ? [payload] : [], error: null }).then(resolve, reject);
        }
      };
      return chain;
    }
  };
}

function serviceState(status) {
  return {
    profile: {
      id: 501,
      user_id: 42,
      status: status,
      rejection_reason: null,
      submitted_at: '2026-11-01T10:00:00.000Z'
    },
    documents: [
      { id: 601, user_id: 42, document_type: 'passport', is_active: true },
      { id: 602, user_id: 42, document_type: 'selfie_with_id', is_active: true }
    ],
    updates: [],
    inserts: []
  };
}

test('7. a resubmission request stores its reason on the profile', async function () {
  const { KYCService } = require('../services/KYCService');
  const state = serviceState('pending_review');
  const service = new KYCService(fakeSupabase(state));

  await service.adminReview(7, 501, 'requested_resubmission', REASON, '127.0.0.1', 'test-agent');

  const update = state.updates.find(function (u) { return u.table === 'verification_profiles'; });
  assert.ok(update, 'the profile must be updated');
  assert.strictEqual(update.row.status, 'resubmission_required');
  assert.strictEqual(update.row.rejection_reason, REASON, 'the reason must be persisted');
  // The history row keeps it too (unchanged behaviour).
  const history = state.inserts.find(function (i) { return i.table === 'verification_history'; });
  assert.strictEqual(history.row.rejection_reason, REASON);
});

test('8. a rejection still stores its reason; an approval still stores none', async function () {
  const { KYCService } = require('../services/KYCService');

  const rejected = serviceState('pending_review');
  await new KYCService(fakeSupabase(rejected)).adminReview(7, 501, 'rejected', 'Blurry document', null, null);
  const rejectUpdate = rejected.updates.find(function (u) { return u.table === 'verification_profiles'; });
  assert.strictEqual(rejectUpdate.row.status, 'rejected');
  assert.strictEqual(rejectUpdate.row.rejection_reason, 'Blurry document');

  const approved = serviceState('pending_review');
  await new KYCService(fakeSupabase(approved)).adminReview(7, 501, 'approved', '', null, null);
  const approveUpdate = approved.updates.find(function (u) { return u.table === 'verification_profiles'; });
  assert.strictEqual(approveUpdate.row.status, 'approved');
  assert.strictEqual(approveUpdate.row.rejection_reason, null);
});

test('9. resubmitting clears the previous reason and returns to pending review', async function () {
  const { KYCService } = require('../services/KYCService');
  const state = serviceState('resubmission_required');
  state.profile.rejection_reason = REASON;
  const service = new KYCService(fakeSupabase(state));

  const result = await service.submitForReview(42);

  const update = state.updates.find(function (u) { return u.table === 'verification_profiles'; });
  assert.strictEqual(update.row.status, 'pending_review');
  assert.strictEqual(update.row.rejection_reason, null, 'a pending profile must not keep an old instruction');
  assert.strictEqual(result.status, 'pending_review');
});

test('9b. the reason falls back to the newest matching history row for older records', function () {
  const { resolveReviewReason, VERIFICATION_STATUS } = require('../services/KYCService');

  assert.strictEqual(resolveReviewReason(null, []), null);
  assert.strictEqual(resolveReviewReason({ status: 'approved', rejection_reason: 'x' }, []), null);
  assert.strictEqual(
    resolveReviewReason({ status: VERIFICATION_STATUS.RESUBMISSION_REQUIRED, rejection_reason: 'from column' },
      [{ new_status: 'resubmission_required', rejection_reason: 'from history' }]),
    'from column', 'the profile column wins');
  assert.strictEqual(
    resolveReviewReason({ status: VERIFICATION_STATUS.RESUBMISSION_REQUIRED, rejection_reason: null },
      [{ new_status: 'resubmission_required', rejection_reason: REASON }]),
    REASON, 'the history fallback covers rows written before the fix');
  assert.strictEqual(
    resolveReviewReason({ status: VERIFICATION_STATUS.REJECTED, rejection_reason: null },
      [{ new_status: 'resubmission_required', rejection_reason: 'other' },
        { new_status: 'rejected', rejection_reason: 'rejected reason' }]),
    'rejected reason', 'only a row for the CURRENT status counts');
  assert.strictEqual(
    resolveReviewReason({ status: VERIFICATION_STATUS.RESUBMISSION_REQUIRED, rejection_reason: null }, []),
    null);
  // getVerificationHistory() returns newest first; the FIRST match must win so a
  // resubmission is described by its own reason, never by an older attempt's.
  assert.strictEqual(
    resolveReviewReason({ status: VERIFICATION_STATUS.RESUBMISSION_REQUIRED, rejection_reason: null }, [
      { new_status: 'resubmission_required', rejection_reason: 'newest attempt' },
      { new_status: 'resubmission_required', rejection_reason: 'older attempt' }
    ]),
    'newest attempt');
  // ...and the timestamp decides when the caller's list is NOT in that order.
  assert.strictEqual(
    resolveReviewReason({ status: VERIFICATION_STATUS.RESUBMISSION_REQUIRED, rejection_reason: null }, [
      { new_status: 'resubmission_required', rejection_reason: 'older attempt', created_at: '2026-09-01T10:00:00.000Z' },
      { new_status: 'resubmission_required', rejection_reason: 'newest attempt', created_at: '2026-10-01T10:00:00.000Z' }
    ]),
    'newest attempt', 'an unsorted list still resolves to the newest review');
  // A missing history (not just an empty one) must not throw.
  assert.strictEqual(
    resolveReviewReason({ status: VERIFICATION_STATUS.RESUBMISSION_REQUIRED, rejection_reason: null }, null),
    null);
});

test('10. the Verification Center keeps the profile editable for resubmission_required', function () {
  assert.match(INDEX, /const canEdit = !profile \|\| \['not_started', 'rejected', 'resubmission_required'\]\.includes\(profile\.status\);/);
  assert.match(INDEX, /onclick="submitVerification\(\)"/);
});

// ===========================================================================
// 3. REAL HTTP: admin -> stored -> owner reads -> other account cannot
// ===========================================================================
test('11. the admin resubmission request persists the reason and emails the same text', async function () {
  const before = emails().length;
  const res = await request('/api/admin/kyc/verification/501/resubmission', {
    method: 'POST',
    token: tokenFor(USER_ADMIN),
    body: { reason: '  ' + REASON_HTML + '  ' }
  });

  assert.strictEqual(res.status, 200, JSON.stringify(res.json));
  assert.strictEqual(res.json.status, 'resubmission_required');

  const sent = emails().slice(before);
  assert.strictEqual(sent.length, 1, 'exactly one email must be sent');
  assert.strictEqual(sent[0].to, USER_RESUB.email);
  assert.strictEqual(sent[0].subject, 'KYC Resubmission Required - ' + BRAND.name);
  // The reason is present and ESCAPED (the raw markup must not survive).
  assert.ok(sent[0].html.indexOf('Please retake the selfie') !== -1,
    'the email must contain the admin reason');
  assert.ok(sent[0].html.indexOf('<img') === -1, 'the email HTML must not contain the injected tag');
  assert.ok(sent[0].html.indexOf('&lt;img') !== -1);
  assert.ok(sent[0].html.indexOf('The selfie is blurry') === -1, 'no other reason may leak in');
  // Email and dashboard must show the IDENTICAL text: the endpoint returns the
  // trimmed reason (test 12) and the email carries that exact string, escaped.
  assert.ok(sent[0].html.indexOf(kycEmails.escapeHtml(REASON_HTML.trim())) !== -1,
    'the email body and the dashboard must render the same reason');
});

test('12. the owner reads the reason from the authenticated KYC status endpoint', async function () {
  const res = await request('/api/kyc/status', { token: tokenFor(USER_RESUB) });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.profile.status, 'resubmission_required');
  assert.strictEqual(res.json.profile.rejectionReason, REASON_HTML.trim());
  assert.strictEqual(res.json.profile.resubmissionReason, REASON_HTML.trim());
  // The reason is returned as DATA; escaping belongs to the renderer.
  assert.strictEqual(typeof res.json.profile.resubmissionReason, 'string');
});

test('13. another authenticated account never receives that reason', async function () {
  const res = await request('/api/kyc/status', { token: tokenFor(USER_OTHER) });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.profile, null, 'the other account has no verification profile');
  assert.strictEqual(res.text.indexOf('blurry'), -1);
  assert.strictEqual(res.text.indexOf('selfie is blurry'), -1);
  assert.strictEqual(res.text.indexOf('onerror'), -1);
});

test('14. the endpoint requires authentication', async function () {
  const res = await request('/api/kyc/status');
  assert.strictEqual(res.status, 401);
});

test('15. approved, pending and rejected profiles are unchanged', async function () {
  const approved = await request('/api/kyc/status', { token: tokenFor(USER_APPROVED) });
  assert.strictEqual(approved.status, 200);
  assert.strictEqual(approved.json.profile.status, 'approved');
  assert.strictEqual(approved.json.profile.rejectionReason, null);
  assert.strictEqual(approved.json.profile.resubmissionReason, null);

  const pending = await request('/api/kyc/status', { token: tokenFor(USER_PENDING) });
  assert.strictEqual(pending.status, 200);
  assert.strictEqual(pending.json.profile.status, 'pending_review');
  assert.strictEqual(pending.json.profile.resubmissionReason, null);

  const rejected = await request('/api/kyc/status', { token: tokenFor(USER_REJECTED) });
  assert.strictEqual(rejected.status, 200);
  assert.strictEqual(rejected.json.profile.status, 'rejected');
  assert.strictEqual(rejected.json.profile.rejectionReason, 'Blurry document (fixture)');
  assert.strictEqual(rejected.json.profile.resubmissionReason, null, 'only a resubmission exposes this field');
});

test('16. the customer can resubmit after the request and the reason then clears', async function () {
  const submit = await request('/api/kyc/submit', { method: 'POST', token: tokenFor(USER_RESUB), body: {} });
  assert.strictEqual(submit.status, 200, JSON.stringify(submit.json));
  assert.strictEqual(submit.json.status, 'pending_review');

  const after = await request('/api/kyc/status', { token: tokenFor(USER_RESUB) });
  assert.strictEqual(after.status, 200);
  assert.strictEqual(after.json.profile.status, 'pending_review');
  assert.strictEqual(after.json.profile.resubmissionReason, null);
  assert.strictEqual(after.json.profile.rejectionReason, null);
  assert.strictEqual(after.text.indexOf('selfie is blurry'), -1);
});

// ===========================================================================
// 4. Verification Center rendering (the REAL function, fake DOM)
// ===========================================================================
function dictionary() {
  const at = INDEX.indexOf('const TRANSLATIONS');
  let depth = 0;
  let end = -1;
  for (let i = INDEX.indexOf('{', at); i < INDEX.length; i += 1) {
    if (INDEX[i] === '{') depth += 1;
    else if (INDEX[i] === '}') {
      depth -= 1;
      if (!depth) { end = i; break; }
    }
  }
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext('globalThis.T = ' + INDEX.slice(INDEX.indexOf('{', at), end + 1), sandbox);
  return sandbox.T;
}

function functionSource(name) {
  const start = INDEX.indexOf('function ' + name + '(');
  assert.ok(start !== -1, name + ' must exist');
  const bodyStart = INDEX.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < INDEX.length; i += 1) {
    if (INDEX[i] === '{') depth += 1;
    else if (INDEX[i] === '}') {
      depth -= 1;
      if (!depth) return INDEX.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced braces for ' + name);
}

function makeElement(id) {
  const el = {
    id: id,
    style: {},
    classList: { add: function () {}, remove: function () {} },
    disabled: false,
    value: '',
    src: '',
    _html: '',
    _text: ''
  };
  Object.defineProperty(el, 'innerHTML', {
    get: function () { return el._html; },
    set: function (value) { el._html = String(value); }
  });
  Object.defineProperty(el, 'textContent', {
    get: function () { return el._text; },
    set: function (value) {
      el._text = String(value);
      // What a browser does with textContent: the value is TEXT, not markup.
      el._html = String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }
  });
  return el;
}

function renderVerification(profile, options) {
  const opts = options || {};
  // `elements` lets a test render twice into the same page, which is how a
  // status change (or an account switch) is observed.
  const elements = opts.elements instanceof Map ? opts.elements : new Map();
  // The markup ships these two nodes hidden; pre-create them so an untouched
  // element still reports the default it has on the real page.
  if (!elements.has('kycResubmissionReason')) {
    const reasonBox = makeElement('kycResubmissionReason');
    reasonBox.style.display = 'none';
    elements.set('kycResubmissionReason', reasonBox);
  }
  if (!elements.has('kycResubmissionReasonText')) {
    elements.set('kycResubmissionReasonText', makeElement('kycResubmissionReasonText'));
  }
  if (opts.seedReason !== undefined) {
    // Reproduce the state left behind by an earlier render in this page.
    elements.get('kycResubmissionReason').style.display = 'block';
    elements.get('kycResubmissionReasonText').textContent = opts.seedReason;
  }
  const documentStub = {
    getElementById: function (id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    }
  };
  const translations = opts.translations || dictionary().en;
  const sandbox = {
    KYC_DATA: {
      profile: profile,
      documents: [],
      completion: { complete: true, hasIdentity: true, hasSelfie: true },
      history: [],
      levels: { progress: 50 }
    },
    document: documentStub,
    console: console,
    t: function (key, vars) {
      const raw = translations[key] || key;
      if (!vars) return raw;
      return String(raw).replace(/\{\{(\w+)\}\}/g, function (m, name) {
        return vars[name] === undefined ? m : String(vars[name]);
      });
    },
    escapeHtml: function (value) {
      return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    },
    updateVerificationModalHeader: function () {},
    updateVerificationReview: function () {},
    // The document slots have their own renderer (preview + upload area); this suite
    // is about the resubmission reason, so it is stubbed like the collaborators above.
    renderKycDocumentSlot: function () {},
    showVerificationTab: function () {}
    // The tab-rule values are derived inside populateVerificationUI (see
    // tests/kyc_verification_tabs.test.js); they are deliberately NOT provided
    // here, so a regression to the old ReferenceError fails this suite too.
  };
  vm.createContext(sandbox);
  vm.runInContext(
    functionSource('hasCompletePersonalInfo') + '\n' +
    functionSource('populateVerificationUI') + '\npopulateVerificationUI();',
    sandbox);
  return elements;
}

test('17. the Verification Center renders the reason for resubmission_required', function () {
  const els = renderVerification({
    status: 'resubmission_required',
    rejectionReason: REASON,
    resubmissionReason: REASON
  });

  const box = els.get('kycResubmissionReason');
  const text = els.get('kycResubmissionReasonText');
  assert.strictEqual(box.style.display, 'block');
  assert.strictEqual(text._text, REASON, 'the admin reason must be displayed verbatim');
  assert.strictEqual(text._html.indexOf('<'), -1, 'the reason is rendered as text, never markup');
});

test('18. the block is hidden for every other status', function () {
  for (const status of ['not_started', 'pending_review', 'approved', 'rejected']) {
    const els = renderVerification({
      status: status,
      rejectionReason: status === 'rejected' ? 'Rejected reason' : null
    });
    assert.strictEqual(els.get('kycResubmissionReason').style.display, 'none', status + ' must not show it');
    assert.strictEqual(els.get('kycResubmissionReasonText')._text, '', status + ' must not render it');
  }
  const none = renderVerification(null);
  assert.strictEqual(none.get('kycResubmissionReason').style.display, 'none');
});

test('18b. without a profile the block is cleared, so nothing leaks to the next account', function () {
  // A previous account (or an earlier render in this tab) left a reason on screen.
  const els = renderVerification(null, { seedReason: 'Reason from the previous account' });

  assert.strictEqual(els.get('kycResubmissionReason').style.display, 'none');
  assert.strictEqual(els.get('kycResubmissionReasonText')._text, '');
});

test('18c. a live status change hides and clears the block in the same page', function () {
  const elements = new Map();
  renderVerification(
    { status: 'resubmission_required', rejectionReason: REASON, resubmissionReason: REASON },
    { elements });
  assert.strictEqual(elements.get('kycResubmissionReason').style.display, 'block');

  // The customer resubmitted and an admin approved it: no stale instruction.
  renderVerification({ status: 'approved', rejectionReason: null }, { elements });
  assert.strictEqual(elements.get('kycResubmissionReason').style.display, 'none');
  assert.strictEqual(elements.get('kycResubmissionReasonText')._text, '');
});

test('19. HTML in the reason cannot inject markup into the Verification Center', function () {
  const els = renderVerification({
    status: 'resubmission_required',
    rejectionReason: REASON_HTML,
    resubmissionReason: REASON_HTML
  });
  const text = els.get('kycResubmissionReasonText');
  assert.strictEqual(text._text, REASON_HTML);
  assert.ok(text._html.indexOf('&lt;img') !== -1);
  assert.strictEqual(text._html.indexOf('<img'), -1, 'no live tag may be produced');
});

test('20. the rejected-reason line in the status banner is escaped too', function () {
  const els = renderVerification({ status: 'rejected', rejectionReason: REASON_HTML });
  const banner = els.get('verificationStatusBanner');
  assert.strictEqual(banner._html.indexOf('<img'), -1, 'the banner must escape the reason');
  assert.ok(banner._html.indexOf('&lt;img') !== -1);
});

test('21. the block markup exists, is hidden by default and is localized in all 7 locales', function () {
  const at = INDEX.indexOf('id="kycResubmissionReason"');
  assert.ok(at !== -1, 'the block must exist in the Verification Center markup');
  const slice = INDEX.slice(at, at + 1400);
  assert.match(slice, /style="display:none;"/);
  assert.match(slice, /data-i18n="kyc\.resubmission\.body"/);
  assert.match(slice, /data-i18n="kyc\.resubmission\.reasonLabel"/);
  assert.match(slice, /data-i18n="kyc\.resubmission\.instruction"/);
  assert.match(slice, /id="kycResubmissionReasonText"/);

  const T = dictionary();
  for (const lang of LANGS) {
    for (const key of ['kyc.resubmission.body', 'kyc.resubmission.reasonLabel', 'kyc.resubmission.instruction']) {
      assert.ok(T[lang][key] && String(T[lang][key]).length > 5, lang + ' must define ' + key);
    }
  }
});

test('22. the English copy matches the approved presentation', function () {
  const T = dictionary();
  assert.strictEqual(T.en['kyc.resubmission.body'],
    'We could not clearly verify your identity from the documents submitted.');
  assert.strictEqual(T.en['kyc.resubmission.reasonLabel'], 'Reason for resubmission:');
  assert.strictEqual(T.en['kyc.resubmission.instruction'],
    'Please update your documents and resubmit them for review.');
  // The example reason from the brief must never be hardcoded anywhere.
  assert.strictEqual(INDEX.indexOf('We could not clearly verify your identity from the documents submitted. We'), -1);
});

// ===========================================================================
// 5. Nothing unrelated moved
// ===========================================================================
test('23. KYC eligibility and the withdrawal verification flag are untouched', function () {
  assert.match(SERVER, /const requiresVerification = WITHDRAWAL_REQUIRES_VERIFICATION;/);
  assert.match(SERVER, /canWithdraw: requiresVerification \? isVerified : true/);
  assert.match(KYC_SERVICE, /async isUserVerified\(userId\)/);
  assert.match(SERVER, /verificationRequired: requiresVerification && !isVerified/);
});

test('24. the user status endpoint still returns the documented profile fields', function () {
  for (const field of ['fullLegalName', 'dateOfBirth', 'country', 'residentialAddress', 'status',
    'submittedAt', 'reviewedAt', 'rejectionReason', 'resubmissionReason', 'createdAt', 'updatedAt']) {
    assert.ok(SERVER.indexOf(field + ':') !== -1, 'missing profile field ' + field);
  }
});

test('25. a request made before the fix still shows its reason (history fallback)', async function () {
  const res = await request('/api/kyc/status', { token: tokenFor(USER_LEGACY) });

  assert.strictEqual(res.status, 200, JSON.stringify(res.json));
  assert.strictEqual(res.json.profile.status, 'resubmission_required');
  assert.strictEqual(res.json.profile.resubmissionReason, LEGACY_REASON);
  assert.strictEqual(res.json.profile.rejectionReason, LEGACY_REASON);
  assert.notStrictEqual(res.json.profile.resubmissionReason,
    'Older attempt: the document was cropped.', 'the newest matching review must win');
});

test('26. the history fallback stays owner-scoped', async function () {
  const other = await request('/api/kyc/status', { token: tokenFor(USER_OTHER) });
  assert.strictEqual(other.status, 200);
  assert.strictEqual(other.json.profile, null);
  assert.strictEqual(other.text.indexOf('Legacy request'), -1);
});
