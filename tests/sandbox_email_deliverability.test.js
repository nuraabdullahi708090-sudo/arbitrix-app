'use strict';

/**
 * Sandbox accounts and deliverable email addresses.
 *
 * The problem these tests pin: an admin-created sandbox account defaults to
 * `marketing-demo+<stamp>@sandbox.arbitrix.invalid`, a reserved domain (RFC
 * 2606) that can never receive mail. PR #250 sends the withdrawal notification
 * to `users.email`, so a sandbox account with the placeholder silently collects
 * nothing.
 *
 * What is verified here, against the REAL server:
 *   1. an admin-created sandbox account without an email still gets the
 *      placeholder (existing behaviour) and the API says it is undeliverable;
 *   2. an admin can create one with a real address (the API always supported
 *      `email`; the operator UI did not offer it);
 *   3. the account owner can move an existing sandbox account to a real address
 *      through the EXISTING verified flow (code to the new address, verify,
 *      users.email updated, id/environment/wallet untouched);
 *   4. nothing changes until the code is verified;
 *   5. another account cannot complete someone else's change;
 *   6. a sandbox account cannot move TO a reserved domain (no false "code
 *      sent"), while PRODUCTION behaviour is unchanged;
 *   7. the withdrawal notification (PR #250) follows the new address.
 *
 * PII RULE: every fixture is invented. No real address or account is used.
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
const bcrypt = require('bcryptjs');

const { readLf } = require('./helpers/text');

const ROOT = path.resolve(__dirname, '..');
const PRELOAD = path.join(__dirname, 'helpers', 'fake-sandbox-email.js');
const JWT_SECRET = 'sandbox-email-deliverability-secret';
const PASSWORD = 'Sandbox-Pass-1';

const SERVER = readLf(path.join(ROOT, 'server.js'));
const INDEX = readLf(path.join(ROOT, 'public', 'index.html'));

const ADMIN = {
  id: 7, name: 'Admin Fixture', email: 'admin@customer-mail.com', is_admin: 1,
  environment: 'PRODUCTION', referral_code: 'KDX-ADMIN1'
};
const OWNER = {
  id: 4242, name: 'Sandbox Owner', email: 'owner@sandbox.arbitrix.invalid', is_admin: 0,
  environment: 'MARKETING_SANDBOX', referral_code: 'KDX-OWNER1',
  preferred_language: 'en'
};
const OTHER = {
  id: 4343, name: 'Other Sandbox', email: 'other@sandbox.arbitrix.invalid', is_admin: 0,
  environment: 'MARKETING_SANDBOX', referral_code: 'KDX-OTHER1'
};
const PROD = {
  id: 5150, name: 'Production Fixture', email: 'prod@customer-mail.com', is_admin: 0,
  environment: 'PRODUCTION', referral_code: 'KDX-PROD01'
};

const REAL_EMAIL = 'owner.real@customer-mail.com';

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function tokenFor(user) {
  return jwt.sign(
    { id: user.id, email: user.email, name: user.name, isAdmin: user.is_admin === 1, environment: user.environment },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
}

async function freePort() {
  return new Promise(function (resolve, reject) {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', function () {
      const port = srv.address().port;
      srv.close(function () { resolve(port); });
    });
  });
}

function readCapture(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(function (line) { return JSON.parse(line); });
  } catch (e) {
    return [];
  }
}

async function waitForCapture(file, count, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 6000);
  let rows = readCapture(file);
  while (rows.length < count && Date.now() < deadline) {
    await sleep(60);
    rows = readCapture(file);
  }
  return rows;
}

function codeFrom(mail) {
  const match = /(\d{6})/.exec(String(mail.html || ''));
  return match ? match[1] : null;
}

function withPassword(user) {
  return Object.assign({ password_hash: bcrypt.hashSync(PASSWORD, 4) }, user);
}

async function boot(options) {
  const opts = options || {};
  const port = await freePort();
  const stamp = process.pid + '-' + port;
  const scenarioFile = path.join(os.tmpdir(), 'sandbox-deliv-scenario-' + stamp + '.json');
  const captureFile = path.join(os.tmpdir(), 'sandbox-deliv-capture-' + stamp + '.jsonl');
  const users = (opts.users || [ADMIN, OWNER, OTHER, PROD]).map(withPassword);
  const scenario = Object.assign({
    users: users,
    sandbox_wallets: users
      .filter(function (u) { return u.environment === 'MARKETING_SANDBOX'; })
      .map(function (u) { return { user_id: u.id, balance: 500 }; })
  }, opts.scenario || {});
  fs.writeFileSync(scenarioFile, JSON.stringify(scenario));

  const base = 'http://127.0.0.1:' + port;
  let output = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      NODE_ENV: 'test',
      PORT: String(port),
      JWT_SECRET: JWT_SECRET,
      BASE_URL: base,
      SUPABASE_URL: 'http://127.0.0.1:1',
      SUPABASE_ANON_KEY: 'deliv-anon',
      SUPABASE_SERVICE_KEY: 'deliv-service',
      RESEND_API_KEY: 're_deliv_test_key',
      EMAIL_FROM: 'Kalderix <noreply@customer-mail.com>',
      SANDBOX_RESEND_API_KEY: '',
      SANDBOX_EMAIL_FROM: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_SUPPORT_CHAT_ID: '',
      TELEGRAM_ADMIN_IDS: '',
      PAYHIP_ENABLED: 'false',
      SANDBOX_EMAIL_SCENARIO_FILE: scenarioFile,
      SANDBOX_EMAIL_CAPTURE_FILE: captureFile,
      NODE_OPTIONS: '--require ' + JSON.stringify(PRELOAD)
    }, opts.env || {}),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', function (d) { output += d.toString(); });
  child.stderr.on('data', function (d) { output += d.toString(); });

  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) break;
    } catch (e) { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('server did not start:\n' + output);
    await sleep(100);
  }

  async function stop() {
    if (child.exitCode === null) {
      try { child.kill('SIGTERM'); } catch (e) { /* gone */ }
      await Promise.race([once(child, 'exit'), sleep(4000)]);
    }
    try { fs.unlinkSync(scenarioFile); } catch (e) { /* optional */ }
    try { fs.unlinkSync(captureFile); } catch (e) { /* optional */ }
  }

  return { base: base, captureFile: captureFile, output: function () { return output; }, stop: stop };
}

function authHeaders(user) {
  return { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokenFor(user) };
}

async function requestChange(server, user, newEmail) {
  return fetch(server.base + '/api/auth/email-change/request', {
    method: 'POST',
    headers: authHeaders(user),
    body: JSON.stringify({ newEmail: newEmail })
  });
}

async function verifyChange(server, user, code) {
  return fetch(server.base + '/api/auth/email-change/verify', {
    method: 'POST',
    headers: authHeaders(user),
    body: JSON.stringify({ code: code })
  });
}

async function me(server, user) {
  const res = await fetch(server.base + '/api/auth/me', { headers: { Authorization: 'Bearer ' + tokenFor(user) } });
  return { status: res.status, body: await res.json().catch(function () { return {}; }) };
}

async function login(server, email, password) {
  return fetch(server.base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email, password: password })
  });
}

// ===========================================================================
// 1 + 2. Admin-created sandbox accounts: default placeholder vs real address
// ===========================================================================
test('1. a sandbox account created without an email gets an undeliverable placeholder', async function () {
  const server = await boot({});
  try {
    const res = await fetch(server.base + '/api/admin/sandbox/accounts', {
      method: 'POST',
      headers: authHeaders(ADMIN),
      body: JSON.stringify({ name: 'Demo One' })
    });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.match(body.credentials.email, /@sandbox\.arbitrix\.invalid$/);
    assert.strictEqual(body.emailDeliverable, false, 'the API reports that it cannot receive mail');
  } finally {
    await server.stop();
  }
});

test('2. an admin can create a sandbox account with a real deliverable email', async function () {
  const server = await boot({});
  try {
    const res = await fetch(server.base + '/api/admin/sandbox/accounts', {
      method: 'POST',
      headers: authHeaders(ADMIN),
      body: JSON.stringify({ name: 'Demo Two', email: '  Demo.Two@Customer-Mail.com ' })
    });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.account.email, 'demo.two@customer-mail.com', 'stored normalised');
    assert.strictEqual(body.credentials.email, 'demo.two@customer-mail.com');
    assert.strictEqual(body.emailDeliverable, true);
    assert.strictEqual(body.account.environment, 'MARKETING_SANDBOX');
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 3 + 5 + 8. The verified flow updates the account, and the withdrawal email
//           follows it (PR #250 preserved)
// ===========================================================================
test('3. a sandbox account can move to a real address through the verified flow', async function () {
  const server = await boot({});
  try {
    const before = await me(server, OWNER);
    assert.strictEqual(before.body.user.email, OWNER.email);

    const requested = await requestChange(server, OWNER, REAL_EMAIL);
    assert.strictEqual(requested.status, 200);

    const mails = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(mails.length, 1, 'exactly one verification email');
    assert.strictEqual(mails[0].to, REAL_EMAIL, 'the code goes to the NEW address');
    const code = codeFrom(mails[0]);
    assert.ok(code, 'the email carries a 6-digit code');

    // Nothing has changed yet.
    const pending = await me(server, OWNER);
    assert.strictEqual(pending.body.user.email, OWNER.email, 'request alone does not change the account');

    const verified = await verifyChange(server, OWNER, code);
    assert.strictEqual(verified.status, 200);
    const verifiedBody = await verified.json();
    assert.strictEqual(verifiedBody.user.email, REAL_EMAIL);
    assert.strictEqual(verifiedBody.user.id, OWNER.id, 'the account id is unchanged');

    const after = await me(server, OWNER);
    assert.strictEqual(after.status, 200, 'the existing session is still valid');
    assert.strictEqual(after.body.user.email, REAL_EMAIL);
    assert.strictEqual(after.body.user.id, OWNER.id);
    assert.strictEqual(after.body.environment, 'MARKETING_SANDBOX', 'still a sandbox account');
    assert.strictEqual(after.body.wallet.live_balance, 500, 'the simulated balance is untouched');

    // Authentication follows the new address.
    const newLogin = await login(server, REAL_EMAIL, PASSWORD);
    assert.strictEqual(newLogin.status, 200);
    const newLoginBody = await newLogin.json();
    assert.ok(newLoginBody.token, 'the new address is the login identity');

    const oldLogin = await login(server, OWNER.email, PASSWORD);
    assert.strictEqual(oldLogin.status, 401, 'the placeholder address no longer authenticates');
  } finally {
    await server.stop();
  }
});

test('3b. the withdrawal notification follows the updated address', async function () {
  const server = await boot({});
  try {
    const requested = await requestChange(server, OWNER, REAL_EMAIL);
    assert.strictEqual(requested.status, 200);
    const mails = await waitForCapture(server.captureFile, 1);
    const code = codeFrom(mails[0]);
    const verified = await verifyChange(server, OWNER, code);
    assert.strictEqual(verified.status, 200);

    const withdrawal = await fetch(server.base + '/api/withdraw/request', {
      method: 'POST',
      headers: authHeaders(OWNER),
      body: JSON.stringify({ amount: 25, address: 'TXyzExampleAddress000000000000000001' })
    });
    assert.strictEqual(withdrawal.status, 200);
    const withdrawalBody = await withdrawal.json();

    const all = await waitForCapture(server.captureFile, 2);
    const notification = all.find(function (m) { return /Withdrawal request received/.test(String(m.subject)); });
    assert.ok(notification, 'the withdrawal notification was sent');
    assert.strictEqual(notification.to, REAL_EMAIL, 'to the NEW address - not the placeholder');
    assert.match(notification.subject, new RegExp('WD-' + withdrawalBody.id));
  } finally {
    await server.stop();
  }
});

test('5. another account cannot complete the change', async function () {
  const server = await boot({});
  try {
    const requested = await requestChange(server, OWNER, REAL_EMAIL);
    assert.strictEqual(requested.status, 200);
    const mails = await waitForCapture(server.captureFile, 1);
    const code = codeFrom(mails[0]);

    // OTHER replays the code on its own session: there is no pending request
    // for OTHER, so nothing can be completed and nobody else's row is touched.
    const stolen = await verifyChange(server, OTHER, code);
    assert.strictEqual(stolen.status, 400);

    const owner = await me(server, OWNER);
    assert.strictEqual(owner.body.user.email, OWNER.email, 'the owner is unchanged');
    const other = await me(server, OTHER);
    assert.strictEqual(other.body.user.email, OTHER.email, 'the other account is unchanged');
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 4. Unverified / wrong code changes nothing
// ===========================================================================
test('4. a wrong code never changes the account', async function () {
  const server = await boot({});
  try {
    const requested = await requestChange(server, OWNER, REAL_EMAIL);
    assert.strictEqual(requested.status, 200);
    await waitForCapture(server.captureFile, 1);

    const wrong = await verifyChange(server, OWNER, '000000');
    assert.strictEqual(wrong.status, 400);

    const after = await me(server, OWNER);
    assert.strictEqual(after.body.user.email, OWNER.email);
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 6 + 7. Reserved-domain guard is SANDBOX ONLY
// ===========================================================================
test('6. a sandbox account cannot move to a reserved (undeliverable) domain', async function () {
  const server = await boot({});
  try {
    const res = await requestChange(server, OWNER, 'someone@sandbox.arbitrix.invalid');
    assert.strictEqual(res.status, 400);
    const body = await res.json();
    assert.strictEqual(body.code, 'undeliverable_email');
    assert.match(body.error, /receive mail/);

    await sleep(600);
    assert.deepStrictEqual(readCapture(server.captureFile), [], 'no "code sent" for an unreachable address');

    const status = await fetch(server.base + '/api/auth/email-change/status', {
      headers: { Authorization: 'Bearer ' + tokenFor(OWNER) }
    });
    const statusBody = await status.json();
    assert.strictEqual(statusBody.pending, false, 'no pending request is created');
  } finally {
    await server.stop();
  }
});

test('7. production behaviour is unchanged (the guard does not apply there)', async function () {
  const server = await boot({});
  try {
    const res = await requestChange(server, PROD, 'prod.alt@another.invalid');
    assert.strictEqual(res.status, 200, 'production keeps its previous behaviour');
    const mails = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(mails.length, 1);
    assert.strictEqual(mails[0].to, 'prod.alt@another.invalid');
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 8. Source-level pins: display rule mirrors the server, UI wiring, i18n
// ===========================================================================
test('8a. the client display rule mirrors the server reserved-domain list', function () {
  const serverMatch = /const RESERVED_EMAIL_DOMAINS = \[([^\]]+)\];/.exec(SERVER);
  const clientMatch = /var UNDELIVERABLE_EMAIL_DOMAINS = \[([^\]]+)\];/.exec(INDEX);
  assert.ok(serverMatch && clientMatch, 'both lists exist');
  const parse = function (list) {
    return list.split(',').map(function (v) { return v.trim().replace(/^'|'$/g, ''); }).filter(Boolean).sort();
  };
  assert.deepStrictEqual(parse(clientMatch[1]), parse(serverMatch[1]),
    'the profile warning and the server guard can never disagree');
});

test('8b. the sandbox guard is scoped to sandbox accounts only', function () {
  const start = SERVER.indexOf("app.post('/api/auth/email-change/request'");
  const end = SERVER.indexOf("app.get('/api/auth/email-change/status'");
  const body = SERVER.slice(start, end);
  assert.match(body, /currentUser\.environment === ENV_MARKETING_SANDBOX && isUndeliverableEmailDomain\(newEmail\)/);
  assert.match(body, /code: 'undeliverable_email'/);
});

test('8c. the admin sandbox form offers a real email and sends it', function () {
  assert.match(INDEX, /id="sandboxNewEmail"/);
  assert.match(INDEX, /data-i18n-placeholder="sandbox\.admin\.emailPlaceholder"/);
  const start = INDEX.indexOf('async function createSandboxAccount()');
  const end = INDEX.indexOf('async function sandboxSetBalance(', start);
  const fn = INDEX.slice(start, end);
  assert.match(fn, /payload\.email = email/);
  assert.match(fn, /sandbox\.admin\.invalidEmail/, 'client-side format check');
  assert.match(fn, /emailDeliverable === false/, 'warns when the created address cannot receive mail');
  assert.match(fn, /escapeHtml\(String\(creds\.email/, 'the echoed address is escaped');
});

test('8d. the profile shows the warning and the change-email control is available to sandbox accounts', function () {
  assert.match(INDEX, /id="emailUndeliverableNotice"/);
  assert.match(INDEX, /function renderEmailDeliverabilityNotice/);
  assert.match(INDEX, /isUndeliverableEmailClient/);
  const openProfile = INDEX.slice(INDEX.indexOf('function openProfileModal()'), INDEX.indexOf('function openSubscriptionModal()'));
  assert.match(openProfile, /renderEmailDeliverabilityNotice\(user\.email \|\| ''\)/);
  // No environment gate on the change-email control: a sandbox owner uses the
  // same verified flow as everyone else.
  const control = INDEX.slice(INDEX.indexOf('id="changeEmailBtn"') - 200, INDEX.indexOf('id="changeEmailBtn"') + 200);
  assert.ok(!/sandbox/i.test(control), 'the control is not hidden for sandbox accounts');
});

test('8e. the four new keys exist in all seven locales', function () {
  const keys = [
    'emailChange.undeliverableNotice',
    'sandbox.admin.emailPlaceholder',
    'sandbox.admin.invalidEmail',
    'sandbox.admin.emailUnreachable'
  ];
  for (const key of keys) {
    const occurrences = INDEX.split("'" + key + "':").length - 1;
    assert.strictEqual(occurrences, 7, key + ' must exist once per locale (7)');
  }
});
