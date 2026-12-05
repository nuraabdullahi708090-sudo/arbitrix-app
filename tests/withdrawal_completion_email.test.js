'use strict';

/**
 * Withdrawal COMPLETION notification - unit + end-to-end contract.
 *
 * The request email ("we received your withdrawal") is a separate, deduped event
 * from the terminal one. This suite pins:
 *   - nothing is sent until the withdrawal really reaches a terminal status;
 *   - production's terminal success is 'approved', the sandbox's is 'completed',
 *     and 'rejected' is the failed terminal state in both;
 *   - the message carries the amount, the reference and the FINAL status;
 *   - the recipient is the account's CURRENT registered address;
 *   - a repeated terminal transition (repeated admin action, retried handler,
 *     two processes) produces exactly one email;
 *   - a rejection never claims funds were sent;
 *   - the request email and the completion email can both be delivered (they use
 *     different dedupe keys) - proven end to end against the REAL server, with
 *     only the network replaced by tests/helpers/fake-sandbox-email.js.
 *
 * PII RULE: every fixture below is invented.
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

const {
  createWithdrawalEmailService,
  eventKeyFor,
  parseEventKey,
  KIND_REQUEST,
  KIND_COMPLETED,
  KIND_REJECTED,
  PRODUCTION_ENV,
  SANDBOX_ENV
} = require('../services/WithdrawalEmailService');
const { buildWithdrawalStatusEmail, terminalOutcome, isTerminalStatus } = require('../services/withdrawalEmails');
const { createStore } = require('./helpers/fake-withdrawal-email-db');

const ROOT = path.resolve(__dirname, '..');
const PRELOAD = path.join(__dirname, 'helpers', 'fake-sandbox-email.js');
const JWT_SECRET = 'withdrawal-completion-secret';

const OWNER = { id: 4242, name: 'Sandbox Owner', email: 'owner@example.test', is_admin: 0, environment: 'MARKETING_SANDBOX' };
const BUYER = { id: 5252, name: 'Production Customer', email: 'customer@example.test', is_admin: 0, environment: 'PRODUCTION' };
const ADMIN = { id: 6161, name: 'Operations Admin', email: 'admin@example.test', is_admin: 1, environment: 'PRODUCTION' };
const ADDRESS = 'TXyzExampleAddress000000000000000001';

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

// ===========================================================================
// 1. Dedupe keys: request and terminal events are independent
// ===========================================================================
test('1a. the request and terminal keys are distinct and round-trip', function () {
  assert.strictEqual(eventKeyFor('withdrawal', 7, KIND_REQUEST), 'withdrawal:7');
  assert.strictEqual(eventKeyFor('withdrawal', 7, KIND_COMPLETED), 'withdrawal:7:completed');
  assert.strictEqual(eventKeyFor('withdrawal', 7, KIND_REJECTED), 'withdrawal:7:rejected');
  assert.strictEqual(eventKeyFor('sandbox_withdrawal', 9, KIND_COMPLETED), 'sandbox_withdrawal:9:completed');

  assert.deepStrictEqual(parseEventKey('withdrawal:7'), { scope: 'withdrawal', withdrawalId: 7, kind: KIND_REQUEST });
  assert.deepStrictEqual(parseEventKey('withdrawal:7:completed'), { scope: 'withdrawal', withdrawalId: 7, kind: KIND_COMPLETED });
  assert.deepStrictEqual(parseEventKey('sandbox_withdrawal:9:rejected'), { scope: 'sandbox_withdrawal', withdrawalId: 9, kind: KIND_REJECTED });
  assert.strictEqual(parseEventKey('withdrawal:7:completed').kind !== parseEventKey('withdrawal:7').kind, true);
});

test('1b. terminal outcome follows the stored status, per environment vocabulary', function () {
  assert.strictEqual(terminalOutcome('approved'), 'completed');
  assert.strictEqual(terminalOutcome('completed'), 'completed');
  assert.strictEqual(terminalOutcome('rejected'), 'rejected');
  assert.strictEqual(terminalOutcome('pending'), null);
  assert.strictEqual(terminalOutcome('processing'), null);
  assert.strictEqual(isTerminalStatus('pending'), false);
  assert.strictEqual(isTerminalStatus('approved'), true);
});

test('1c. a rejection is never rendered as a success', function () {
  const mail = buildWithdrawalStatusEmail({ userName: 'Ana', amount: 80, id: 5, status: 'rejected', address: ADDRESS });
  assert.match(mail.subject, /not completed/i);
  assert.match(mail.text, /no funds were sent/i);
  assert.match(mail.text, /returned to your available balance/i);
  assert.strictEqual(/approved|completed successfully/i.test(mail.subject), false);
});

// ===========================================================================
// 2. Service level: only after a genuine terminal status, exactly once
// ===========================================================================
const USER = { id: 7, name: 'Unit Fixture', email: 'unit@example.test' };
const START = '2026-12-05T10:00:00.000Z';

function makeService(options) {
  const opts = options || {};
  const store = createStore({
    users: opts.users || [USER],
    withdrawals: opts.withdrawals || [{ id: 42, user_id: USER.id, amount: 250, status: 'pending', address: ADDRESS, created_at: START }],
    sandbox_withdrawals: opts.sandboxWithdrawals || [{ id: 43, user_id: USER.id, amount: 60, status: 'pending', address: ADDRESS, created_at: START }]
  });
  const sends = [];
  const service = createWithdrawalEmailService({
    admin: store.client,
    sendEmail: async function (payload, sendOptions, environment) {
      sends.push({ payload: payload, options: sendOptions, environment: environment });
      return { data: { id: 'mail_1' }, error: null };
    },
    configFor: function (environment) {
      return { configured: true, from: 'Kalderix <noreply@example.test>', environment: environment };
    },
    logger: { log: function () {}, warn: function () {}, error: function () {} },
    now: function () { return new Date(START); }
  });
  return { service: service, store: store, sends: sends };
}

test('2a. a non-terminal status sends nothing', async function () {
  const h = makeService({});
  const res = await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 42, status: 'pending' });
  assert.deepStrictEqual(res, { sent: false, reason: 'not-terminal' });
  assert.strictEqual(h.sends.length, 0);
  assert.strictEqual(h.store.rows('withdrawal_email_log').length, 0, 'nothing was claimed either');
});

test('2b. production approval sends one email with amount, reference and final status', async function () {
  const h = makeService({ withdrawals: [{ id: 42, user_id: USER.id, amount: 250, status: 'approved', address: ADDRESS, created_at: START }] });
  const res = await h.service.notifyWithdrawalStatus({
    userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 42, status: 'approved'
  });
  assert.strictEqual(res.sent, true);
  assert.strictEqual(h.sends.length, 1);
  const mail = h.sends[0].payload;
  assert.strictEqual(mail.to, USER.email, 'the registered address');
  assert.match(mail.subject, /Withdrawal approved \(WD-42\)/);
  assert.match(mail.html, /250\.00 USDT/);
  assert.match(mail.html, /WD-42/);
  assert.match(mail.html, /Final status/);
  assert.match(mail.html, /Approved/);
  assert.match(mail.html, /TXyzEx/, 'the destination wallet is masked');
  assert.strictEqual(h.sends[0].options.idempotencyKey, 'withdrawal:42:completed');
});

test('2c. a duplicate terminal notification is suppressed', async function () {
  const h = makeService({ withdrawals: [{ id: 42, user_id: USER.id, amount: 250, status: 'approved', address: ADDRESS, created_at: START }] });
  const input = { userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 42, status: 'approved' };
  await h.service.notifyWithdrawalStatus(input);
  const second = await h.service.notifyWithdrawalStatus(input);
  assert.strictEqual(second.sent, false);
  assert.strictEqual(second.reason, 'duplicate');
  assert.strictEqual(h.sends.length, 1, 'exactly one email');
});

test('2d. a rejected withdrawal gets the failure message, exactly once', async function () {
  const h = makeService({ withdrawals: [{ id: 42, user_id: USER.id, amount: 250, status: 'rejected', address: ADDRESS, created_at: START }] });
  const input = { userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 42, status: 'rejected' };
  await h.service.notifyWithdrawalStatus(input);
  await h.service.notifyWithdrawalStatus(input);
  assert.strictEqual(h.sends.length, 1);
  assert.match(h.sends[0].payload.subject, /not completed/i);
  assert.match(h.sends[0].payload.text, /no funds were sent/i);
  assert.strictEqual(h.sends[0].options.idempotencyKey, 'withdrawal:42:rejected');
});

test('2e. the recipient is the CURRENT registered address, read at send time', async function () {
  const h = makeService({ withdrawals: [{ id: 42, user_id: USER.id, amount: 250, status: 'approved', address: ADDRESS, created_at: START }] });
  // Simulate an email change between the request and the completion.
  const user = h.store.rows('users').find(function (row) { return row.id === USER.id; });
  user.email = 'new-address@example.test';
  await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 42, status: 'approved' });
  assert.strictEqual(h.sends[0].payload.to, 'new-address@example.test');
});

test('2f. a terminal notification claims no funds for a record that is not terminal', async function () {
  const h = makeService({});
  // The row is still pending: a queued completion must be skipped, never sent.
  const res = await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 42, status: 'completed' });
  assert.strictEqual(res.sent, false);
  assert.strictEqual(res.reason, 'not-terminal');
  assert.strictEqual(h.sends.length, 0);
});

test('2g. a retry of a terminal claim re-reads the row and keeps the terminal template', async function () {
  const h = makeService({
    withdrawals: [{ id: 42, user_id: USER.id, amount: 250, status: 'approved', address: ADDRESS, created_at: START }],
    sandboxWithdrawals: []
  });
  h.store.db.withdrawal_email_log.push({
    event_key: 'withdrawal:42:completed', user_id: USER.id, environment: PRODUCTION_ENV,
    withdrawal_id: 42, status: 'failed', attempts: 1, updated_at: START, next_attempt_at: START
  });
  await h.service.retryDue();
  assert.strictEqual(h.sends.length, 1);
  assert.match(h.sends[0].payload.subject, /Withdrawal approved/);
  assert.match(h.sends[0].payload.html, /250\.00 USDT/);
});

test('2h. an invalid request is refused without claiming anything', async function () {
  const h = makeService({});
  assert.deepStrictEqual(
    await h.service.notifyWithdrawalStatus({ userId: 0, environment: PRODUCTION_ENV, withdrawalId: 42, status: 'approved' }),
    { sent: false, reason: 'invalid-user' }
  );
  assert.deepStrictEqual(
    await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: null, status: 'approved' }),
    { sent: false, reason: 'no-reference' }
  );
  assert.strictEqual(h.sends.length, 0);
});

test('2i. a queued completion whose row went back to pending is a SKIP, not a failure', async function () {
  const h = makeService({});
  // A completion claim exists, but the record is still (or again) pending.
  h.store.db.withdrawal_email_log.push({
    event_key: 'withdrawal:42:completed', user_id: USER.id, environment: PRODUCTION_ENV,
    withdrawal_id: 42, status: 'failed', attempts: 1, updated_at: START, next_attempt_at: START
  });
  const pass = await h.service.retryDue();
  assert.strictEqual(h.sends.length, 0, 'nothing is sent for a non-terminal record');
  assert.strictEqual(pass.skipped, 1, 'counted as a skip');
  assert.strictEqual(pass.failed, 0, 'not counted as a delivery failure');
  assert.strictEqual(h.store.log('withdrawal:42:completed').status, 'skipped');
});

// ===========================================================================
// 3. End to end: the real server, the real Resend SDK, the network faked
// ===========================================================================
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

function recipientOf(mail) {
  return Array.isArray(mail.to) ? mail.to[0] : mail.to;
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

async function boot(options) {
  const opts = options || {};
  const port = await freePort();
  const stamp = process.pid + '-' + port;
  const scenarioFile = path.join(os.tmpdir(), 'withdrawal-completion-scenario-' + stamp + '.json');
  const captureFile = path.join(os.tmpdir(), 'withdrawal-completion-capture-' + stamp + '.jsonl');
  const scenario = Object.assign({
    users: [OWNER, BUYER, ADMIN],
    sandbox_wallets: [{ user_id: OWNER.id, balance: 500 }]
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
      SUPABASE_ANON_KEY: 'withdrawal-completion-anon',
      SUPABASE_SERVICE_KEY: 'withdrawal-completion-service',
      RESEND_API_KEY: 're_platform_test_key',
      EMAIL_FROM: 'Kalderix <noreply@example.test>',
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

function authFetch(server, user, pathname, init) {
  return fetch(server.base + pathname, Object.assign({}, init || {}, {
    headers: Object.assign({ Authorization: 'Bearer ' + tokenFor(user) }, (init && init.headers) || {})
  }));
}

async function requestSandboxWithdrawal(server, amount) {
  return authFetch(server, OWNER, '/api/withdraw/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: amount, address: ADDRESS })
  });
}

test('3a. sandbox lifecycle: request email, then exactly one completion email', async function () {
  const server = await boot({ scenario: { backdateWithdrawalsSeconds: 90 } });
  try {
    const res = await requestSandboxWithdrawal(server, 125.5);
    assert.strictEqual(res.status, 200);
    const created = await res.json();

    // The "request received" message goes out first.
    let mails = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(mails.length, 1);
    assert.match(mails[0].subject, /Withdrawal request received/);
    assert.strictEqual(mails[0].idempotencyKey, 'sandbox_withdrawal:' + created.id);

    // The lazy lifecycle advances on the next read (the row was backdated), which
    // is a genuine terminal write and therefore sends the completion message.
    for (let i = 0; i < 3; i++) {
      const history = await authFetch(server, OWNER, '/api/withdraw/history');
      assert.strictEqual(history.status, 200);
      const rows = await history.json();
      assert.strictEqual(rows[0].status, 'completed');
    }

    mails = await waitForCapture(server.captureFile, 2);
    await sleep(800);
    mails = readCapture(server.captureFile);
    assert.strictEqual(mails.length, 2, 'exactly the request and the completion emails - no duplicates');
    const completion = mails.find(function (mail) { return /Withdrawal completed/.test(mail.subject); });
    assert.ok(completion, 'a completion email was sent');
    assert.strictEqual(recipientOf(completion), OWNER.email);
    assert.match(completion.html, /125\.50 USDT/);
    assert.match(completion.html, new RegExp('WD-' + created.id));
    assert.match(completion.html, /Completed/);
    assert.strictEqual(completion.idempotencyKey, 'sandbox_withdrawal:' + created.id + ':completed');
  } finally {
    await server.stop();
  }
});

test('3b. an admin-driven sandbox completion notifies once, and a repeat does not', async function () {
  const server = await boot({});
  try {
    const res = await requestSandboxWithdrawal(server, 90);
    assert.strictEqual(res.status, 200);
    const created = await res.json();
    await waitForCapture(server.captureFile, 1);

    const first = await authFetch(server, ADMIN, '/api/admin/sandbox/' + OWNER.id + '/withdrawals/' + created.id + '/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'completed' })
    });
    assert.strictEqual(first.status, 200);

    const second = await authFetch(server, ADMIN, '/api/admin/sandbox/' + OWNER.id + '/withdrawals/' + created.id + '/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'completed' })
    });
    assert.strictEqual(second.status, 200, 'the status endpoint is idempotent');

    const mails = await waitForCapture(server.captureFile, 2);
    await sleep(800);
    const all = readCapture(server.captureFile);
    assert.strictEqual(all.length, 2, 'one request + one completion email');
    assert.strictEqual(mails.length >= 2, true);
    assert.strictEqual(all.filter(function (mail) { return /Withdrawal completed/.test(mail.subject); }).length, 1);
  } finally {
    await server.stop();
  }
});

test('3c. a sandbox rejection sends the failure message and never claims payment', async function () {
  const server = await boot({});
  try {
    const res = await requestSandboxWithdrawal(server, 70);
    const created = await res.json();
    await waitForCapture(server.captureFile, 1);

    const rejected = await authFetch(server, ADMIN, '/api/admin/sandbox/' + OWNER.id + '/withdrawals/' + created.id + '/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'rejected' })
    });
    assert.strictEqual(rejected.status, 200);

    const mails = await waitForCapture(server.captureFile, 2);
    const failure = mails.find(function (mail) { return /not completed/i.test(mail.subject); });
    assert.ok(failure, 'the rejection email was sent');
    assert.match(failure.text, /no funds were sent/i);
    assert.match(failure.text, /returned to your available balance/i);
    assert.strictEqual(/withdrawal approved|withdrawal completed/i.test(failure.subject), false);
  } finally {
    await server.stop();
  }
});

test('3d. production approval sends exactly one completion email', async function () {
  const server = await boot({
    scenario: {
      withdrawals: [
        { id: 501, user_id: BUYER.id, amount: 640, status: 'pending', address: ADDRESS, created_at: '2026-12-05T09:00:00.000Z' },
        { id: 502, user_id: BUYER.id, amount: 55, status: 'pending', address: ADDRESS, created_at: '2026-12-05T09:05:00.000Z' }
      ]
    }
  });
  try {
    const approve = await authFetch(server, ADMIN, '/api/admin/withdrawals/501/approve', { method: 'PUT' });
    assert.strictEqual(approve.status, 200);

    let mails = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(mails.length, 1);
    assert.strictEqual(recipientOf(mails[0]), BUYER.email, 'the current registered address');
    assert.match(mails[0].subject, /Withdrawal approved \(WD-501\)/);
    assert.match(mails[0].html, /640\.00 USDT/);
    assert.match(mails[0].html, /Final status/);
    assert.match(mails[0].html, /Approved/);
    assert.strictEqual(mails[0].idempotencyKey, 'withdrawal:501:completed');

    // A repeated approval is refused by the route and sends nothing more.
    const again = await authFetch(server, ADMIN, '/api/admin/withdrawals/501/approve', { method: 'PUT' });
    assert.strictEqual(again.status, 400);
    await sleep(800);
    assert.strictEqual(readCapture(server.captureFile).length, 1, 'no duplicate on a repeated approval');

    // A rejection is its own message and never says the withdrawal succeeded.
    const reject = await authFetch(server, ADMIN, '/api/admin/withdrawals/502/reject', { method: 'PUT' });
    assert.strictEqual(reject.status, 200);
    mails = await waitForCapture(server.captureFile, 2);
    const failure = mails.find(function (mail) { return /not completed/i.test(mail.subject); });
    assert.ok(failure);
    assert.match(failure.text, /no funds were sent/i);
    assert.match(failure.text, /returned to your available balance/i);
    assert.strictEqual(mails.filter(function (mail) { return /Withdrawal approved/i.test(mail.subject); }).length, 1);
  } finally {
    await server.stop();
  }
});

test('3e. no completion email exists before the terminal status is written', async function () {
  const server = await boot({
    scenario: {
      withdrawals: [{ id: 601, user_id: BUYER.id, amount: 300, status: 'pending', address: ADDRESS, created_at: '2026-12-05T09:00:00.000Z' }]
    }
  });
  try {
    // Nothing has transitioned yet: reading the admin list sends no email.
    const list = await authFetch(server, ADMIN, '/api/admin/withdrawals');
    assert.strictEqual(list.status, 200);
    await sleep(900);
    assert.deepStrictEqual(readCapture(server.captureFile), [], 'pending is not a terminal state');
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 4. Wiring: the completion call strictly follows the committed status write
// ===========================================================================
test('4a. every terminal notification is issued after the status write', function () {
  const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const approve = SERVER.indexOf("app.put('/api/admin/withdrawals/:id/approve'");
  const reject = SERVER.indexOf("app.put('/api/admin/withdrawals/:id/reject'");
  const approveCall = SERVER.indexOf("notifyWithdrawalStatusChange(Object.assign({}, withdrawal, { status: 'approved' })");
  const rejectCall = SERVER.indexOf("notifyWithdrawalStatusChange(Object.assign({}, withdrawal, { status: 'rejected' })");
  assert.ok(approve > 0 && approveCall > approve, 'approve: notify inside the route');
  assert.ok(approveCall > SERVER.indexOf("update({ status: 'approved' })", approve), 'approve: after the write');
  assert.ok(rejectCall > SERVER.indexOf("update({ status: 'rejected' })", reject), 'reject: after the write');
  // The request path notifies only its own event.
  assert.strictEqual((SERVER.match(/notifyWithdrawalStatusChange\(/g) || []).length, 5,
    'helper definition + approve + reject + sandbox lazy advance + admin sandbox status');
});

test('4b. the completion email uses the existing template/service and no new dependency', function () {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepStrictEqual(Object.keys(pkg.dependencies).sort(), ['@supabase/supabase-js', 'bcryptjs', 'cors', 'express', 'jsonwebtoken', 'nodemailer', 'resend']);
  const service = fs.readFileSync(path.join(ROOT, 'services', 'WithdrawalEmailService.js'), 'utf8');
  assert.match(service, /buildWithdrawalStatusEmail/);
  assert.match(service, /eventKeyFor\(scope, withdrawalId, outcome\)/);
});
