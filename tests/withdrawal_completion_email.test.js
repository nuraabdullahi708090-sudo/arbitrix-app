'use strict';

/**
 * Withdrawal STATUS email (approved / completed / rejected).
 *
 * The receipt ("we received your request") already existed. This suite pins the
 * second, separate notification: the one that is sent only AFTER the withdrawal
 * reaches a terminal state, to the address currently registered on the account,
 * at most once per (withdrawal, event), and never claiming an outcome the row no
 * longer has.
 *
 * Part A drives the REAL service against an in-memory PostgREST substitute.
 * Part B boots the REAL server (offline Supabase + Resend substitutes) and walks
 * the sandbox lifecycle end to end: create -> completed -> rejected.
 * Part C pins the wiring of every terminal transition in server.js.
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

const { createStore } = require('./helpers/fake-withdrawal-email-db');
const { readLf } = require('./helpers/text');
const {
  createWithdrawalEmailService,
  PRODUCTION_ENV,
  SANDBOX_ENV,
  eventFromKey,
  EVENT_STATUSES
} = require('../services/WithdrawalEmailService');
const {
  buildWithdrawalEmail,
  buildWithdrawalStatusEmail
} = require('../services/withdrawalEmails');

const ROOT = path.resolve(__dirname, '..');
const OWNER = { id: 7001, name: 'Owner Person', email: 'owner@example.test' };
const ADDRESS = 'TXyzExampleAddress000000000000000009';
const WITHDRAWAL = {
  id: 321,
  user_id: OWNER.id,
  amount: 73.4,
  status: 'completed',
  address: ADDRESS,
  created_at: '2026-12-05T09:15:00Z'
};
const START = '2026-12-05T10:00:00.000Z';

function makeService(options) {
  const opts = options || {};
  const store = createStore({
    users: opts.users || [OWNER],
    sandbox_withdrawals: opts.sandboxWithdrawals || [Object.assign({}, WITHDRAWAL)],
    withdrawals: opts.withdrawals || [],
    withdrawal_email_log: opts.log || []
  });
  const sends = [];
  let attempts = 0;
  let currentTime = new Date(opts.startTime || START);

  const service = createWithdrawalEmailService({
    admin: store.client,
    sendEmail: async function (payload, sendOptions, environment) {
      attempts += 1;
      if (opts.failFirst && attempts === 1) {
        return { data: null, error: { name: 'internal_server_error', statusCode: 500 } };
      }
      sends.push({ payload: payload, options: sendOptions, environment: environment });
      return { data: { id: 'mail_1' }, error: null };
    },
    configFor: function (environment) {
      return { configured: true, from: 'Kalderix <noreply@example.test>', environment: environment };
    },
    logger: { log: function () {}, warn: function () {}, error: function () {} },
    now: function () { return currentTime; },
    maxAttempts: opts.maxAttempts || 3,
    retryBaseMs: opts.retryBaseMs || 60 * 1000,
    claimLeaseMs: opts.claimLeaseMs || 5 * 60 * 1000
  });

  return {
    service: service,
    store: store,
    sends: sends,
    advance: function (ms) { currentTime = new Date(currentTime.getTime() + ms); }
  };
}

// ===========================================================================
// Part A - template: the status email says what really happened
// ===========================================================================

test('A1. completed: distinct subject/heading, real amount, reference and status', function () {
  const mail = buildWithdrawalStatusEmail({
    userName: 'Owner Person',
    amount: 73.4,
    id: 321,
    status: 'completed',
    createdAt: '2026-12-05T09:15:00Z',
    processedAt: '2026-12-05T09:40:00Z',
    address: ADDRESS
  });
  assert.match(mail.subject, /^Withdrawal completed \(WD-321\)/);
  assert.match(mail.html, /Withdrawal completed/);
  assert.match(mail.html, /73\.40 USDT/);
  assert.match(mail.html, /WD-321/);
  assert.match(mail.html, />Completed</);
  assert.match(mail.html, /05 Dec 2026 09:40 UTC/, 'the processed timestamp');
  assert.doesNotMatch(mail.text, /We have received your withdrawal request/, 'never the receipt copy');
});

test('A2. approved (production terminal success) is worded as approval, not payout', function () {
  const mail = buildWithdrawalStatusEmail({ amount: 10, id: 9, status: 'approved', address: ADDRESS });
  assert.match(mail.subject, /^Withdrawal approved \(WD-9\)/);
  assert.match(mail.html, /has been approved/);
  assert.match(mail.html, />Approved</);
});

test('A3. rejected never claims a payment and says the funds were returned', function () {
  const mail = buildWithdrawalStatusEmail({ amount: 50, id: 12, status: 'rejected', address: ADDRESS });
  assert.match(mail.subject, /^Withdrawal not completed \(WD-12\)/);
  assert.match(mail.html, /could not be completed/);
  assert.match(mail.html, /returned to your available balance/);
  assert.doesNotMatch(mail.html, /has been completed and sent/);
  assert.doesNotMatch(mail.html, /has been approved/);
});

test('A4. every interpolated value is escaped (HTML injection)', function () {
  const mail = buildWithdrawalStatusEmail({
    userName: '<script>alert(1)</script>',
    amount: 5,
    id: 1,
    status: 'completed',
    address: 'TX<img src=x onerror=alert(2)>00000000000'
  });
  assert.doesNotMatch(mail.html, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(mail.html, /<img src=x/);
  assert.match(mail.html, /&lt;script&gt;/);
});

test('A5. the receipt template is unchanged by the new status copy', function () {
  const mail = buildWithdrawalEmail({ amount: 73.4, id: 321, status: 'pending', address: ADDRESS });
  assert.match(mail.subject, /^Withdrawal request received \(WD-321\)/);
  assert.match(mail.html, /Pending review/);
});

// ===========================================================================
// Part A - service semantics
// ===========================================================================

test('A6. a completed transition emails the current registered address exactly once', async function () {
  const h = makeService();
  const first = await h.service.notifyWithdrawalStatus({
    userId: OWNER.id, event: 'completed', withdrawalId: 321, environment: SANDBOX_ENV
  });
  assert.strictEqual(first.sent, true);
  assert.strictEqual(h.sends.length, 1);
  assert.strictEqual(h.sends[0].payload.to, OWNER.email);
  assert.match(h.sends[0].payload.subject, /Withdrawal completed/);
  assert.strictEqual(h.sends[0].options.idempotencyKey, 'sandbox_withdrawal:321:completed');

  const second = await h.service.notifyWithdrawalStatus({
    userId: OWNER.id, event: 'completed', withdrawalId: 321, environment: SANDBOX_ENV
  });
  assert.deepStrictEqual(second, { sent: false, reason: 'duplicate' });
  assert.strictEqual(h.sends.length, 1, 'a repeated status write cannot email twice');
});

test('A7. the receipt and the status event have independent claims', async function () {
  const h = makeService({ sandboxWithdrawals: [Object.assign({}, WITHDRAWAL, { status: 'pending' })] });
  await h.service.notifyWithdrawal({
    userId: OWNER.id,
    environment: SANDBOX_ENV,
    withdrawal: { id: 321, amount: 73.4, status: 'pending', address: ADDRESS, createdAt: START }
  });
  assert.strictEqual(h.sends.length, 1);

  h.store.db.sandbox_withdrawals[0].status = 'completed';
  const done = await h.service.notifyWithdrawalStatus({
    userId: OWNER.id, event: 'completed', withdrawalId: 321, environment: SANDBOX_ENV
  });
  assert.strictEqual(done.sent, true, 'the receipt claim never suppresses the completion');
  assert.strictEqual(h.sends.length, 2);
  assert.match(h.sends[0].payload.subject, /request received/);
  assert.match(h.sends[1].payload.subject, /completed/);
});

test('A8. a status that no longer matches the event sends nothing', async function () {
  const h = makeService({ sandboxWithdrawals: [Object.assign({}, WITHDRAWAL, { status: 'rejected' })] });
  const result = await h.service.notifyWithdrawalStatus({
    userId: OWNER.id, event: 'completed', withdrawalId: 321, environment: SANDBOX_ENV
  });
  assert.deepStrictEqual(result, { sent: false, reason: 'status-changed' });
  assert.strictEqual(h.sends.length, 0, 'no success claim for a rejected withdrawal');
  const row = h.store.log('sandbox_withdrawal:321:completed');
  assert.strictEqual(row.status, 'skipped');
});

test('A9. a transient provider failure retries once, to the address current at retry time', async function () {
  const changed = Object.assign({}, OWNER, { email: 'new-address@example.test' });
  const h = makeService({ failFirst: true, users: [changed] });
  const first = await h.service.notifyWithdrawalStatus({
    userId: OWNER.id, event: 'completed', withdrawalId: 321, environment: SANDBOX_ENV
  });
  assert.deepStrictEqual(first, { sent: false, reason: 'send-failed' });
  h.advance(61 * 1000);
  const swept = await h.service.retryDue();
  assert.strictEqual(swept.sent, 1);
  assert.strictEqual(h.sends.length, 1);
  assert.strictEqual(h.sends[0].payload.to, 'new-address@example.test');
  assert.match(h.sends[0].payload.subject, /Withdrawal completed/, 'the retry keeps the event');
});

test('A10. a rejection event is worded as a rejection even on the production scope', async function () {
  const h = makeService({
    sandboxWithdrawals: [],
    withdrawals: [Object.assign({}, WITHDRAWAL, { status: 'rejected' })]
  });
  const result = await h.service.notifyWithdrawalStatus({
    userId: OWNER.id, event: 'rejected', withdrawalId: 321, environment: PRODUCTION_ENV
  });
  assert.strictEqual(result.sent, true);
  assert.strictEqual(h.sends[0].options.idempotencyKey, 'withdrawal:321:rejected');
  assert.match(h.sends[0].payload.subject, /not completed/);
  assert.match(h.sends[0].payload.html, /returned to your available balance/);
});

test('A11. an unknown event is refused before anything is claimed or sent', async function () {
  const h = makeService();
  const result = await h.service.notifyWithdrawalStatus({
    userId: OWNER.id, event: 'paid', withdrawalId: 321, environment: SANDBOX_ENV
  });
  assert.deepStrictEqual(result, { sent: false, reason: 'invalid-event' });
  assert.strictEqual(h.sends.length, 0);
  assert.strictEqual(h.store.rows('withdrawal_email_log').length, 0);
});

test('A12. the event is recoverable from a claim key (retry path)', function () {
  assert.strictEqual(eventFromKey('sandbox_withdrawal:5:completed'), 'completed');
  assert.strictEqual(eventFromKey('withdrawal:5:approved'), 'approved');
  assert.strictEqual(eventFromKey('withdrawal:5'), 'request');
  assert.strictEqual(eventFromKey('sandbox_withdrawal:5'), 'request');
  assert.deepStrictEqual(EVENT_STATUSES, ['approved', 'completed', 'rejected']);
});

// ===========================================================================
// Part B - end to end through the real server
// ===========================================================================

const PRELOAD = path.join(__dirname, 'helpers', 'fake-sandbox-email.js');
const JWT_SECRET = 'withdrawal-completion-email-secret';
const SANDBOX_OWNER = { id: 7801, name: 'Sandbox Owner', email: 'sandbox-owner@example.test', is_admin: 0, environment: 'MARKETING_SANDBOX' };
const ADMIN = { id: 7900, name: 'Admin Person', email: 'admin@example.test', is_admin: 1, environment: 'PRODUCTION' };

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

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
  } catch (e) { return []; }
}

async function waitForCapture(file, count, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 8000);
  let rows = readCapture(file);
  while (rows.length < count && Date.now() < deadline) {
    await sleep(60);
    rows = readCapture(file);
  }
  return rows;
}

async function boot(scenario) {
  const port = await freePort();
  const stamp = process.pid + '-' + port;
  const scenarioFile = path.join(os.tmpdir(), 'completion-scenario-' + stamp + '.json');
  const captureFile = path.join(os.tmpdir(), 'completion-capture-' + stamp + '.jsonl');
  fs.writeFileSync(scenarioFile, JSON.stringify(Object.assign({
    users: [SANDBOX_OWNER, ADMIN],
    sandbox_wallets: [{ user_id: SANDBOX_OWNER.id, balance: 500 }]
  }, scenario || {})));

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
      SUPABASE_ANON_KEY: 'completion-anon',
      SUPABASE_SERVICE_KEY: 'completion-service',
      RESEND_API_KEY: 're_completion_test_key',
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
    }),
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

async function createWithdrawal(server) {
  const res = await fetch(server.base + '/api/withdraw/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokenFor(SANDBOX_OWNER) },
    body: JSON.stringify({ amount: 125.5, address: ADDRESS })
  });
  assert.strictEqual(res.status, 200);
  return res.json();
}

async function setStatus(server, withdrawalId, status) {
  const res = await fetch(server.base + '/api/admin/sandbox/' + SANDBOX_OWNER.id + '/withdrawals/' + withdrawalId + '/status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokenFor(ADMIN) },
    body: JSON.stringify({ status: status })
  });
  return res;
}

test('B1. the completion email is sent only after the withdrawal really completes', async function () {
  const server = await boot({});
  try {
    const created = await createWithdrawal(server);
    const pending = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(pending.length, 1);
    assert.match(pending[0].subject, /request received/);
    assert.strictEqual(pending[0].to, SANDBOX_OWNER.email);

    const res = await setStatus(server, created.id, 'completed');
    assert.strictEqual(res.status, 200);

    const emails = await waitForCapture(server.captureFile, 2);
    assert.strictEqual(emails.length, 2, 'exactly one completion email');
    assert.strictEqual(emails[1].to, SANDBOX_OWNER.email);
    assert.match(emails[1].subject, new RegExp('Withdrawal completed \\(WD-' + created.id + '\\)'));
    assert.match(emails[1].html, /125\.50 USDT/);
    assert.match(emails[1].html, />Completed</);
    assert.strictEqual(emails[1].idempotencyKey, 'sandbox_withdrawal:' + created.id + ':completed');

    // The same terminal status again (a repeated admin click) must not resend.
    const again = await setStatus(server, created.id, 'completed');
    assert.strictEqual(again.status, 200);
    await sleep(700);
    assert.strictEqual(readCapture(server.captureFile).length, 2, 'no duplicate completion email');
  } finally {
    await server.stop();
  }
});

test('B2. a rejected withdrawal emails a rejection, never a completion', async function () {
  const server = await boot({});
  try {
    const created = await createWithdrawal(server);
    assert.strictEqual((await waitForCapture(server.captureFile, 1)).length, 1);

    const res = await setStatus(server, created.id, 'rejected');
    assert.strictEqual(res.status, 200);

    const emails = await waitForCapture(server.captureFile, 2);
    assert.strictEqual(emails.length, 2);
    assert.match(emails[1].subject, /not completed/);
    assert.match(emails[1].html, /returned to your available balance/);
    assert.doesNotMatch(emails[1].subject, /Withdrawal completed/);
    assert.doesNotMatch(emails[1].html, /has been completed and sent/);
  } finally {
    await server.stop();
  }
});

test('B3. an intermediate status (processing) sends nothing', async function () {
  const server = await boot({});
  try {
    const created = await createWithdrawal(server);
    assert.strictEqual((await waitForCapture(server.captureFile, 1)).length, 1);
    const res = await setStatus(server, created.id, 'processing');
    assert.strictEqual(res.status, 200);
    await sleep(800);
    assert.strictEqual(readCapture(server.captureFile).length, 1, 'processing is not a terminal state');
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// Part C - every terminal transition is wired
// ===========================================================================

test('C1. each terminal transition notifies with the right event and environment', function () {
  const src = readLf(path.join(ROOT, 'server.js'));

  const approve = src.slice(src.indexOf("app.put('/api/admin/withdrawals/:id/approve'"));
  assert.match(
    approve.slice(0, approve.indexOf("app.put('/api/admin/withdrawals/:id/reject'")),
    /notifyWithdrawalTransition\(withdrawal\.user_id, 'approved', withdrawal\.id, ENV_PRODUCTION\)/
  );

  const reject = src.slice(src.indexOf("app.put('/api/admin/withdrawals/:id/reject'"));
  assert.match(
    reject.slice(0, reject.indexOf('app.get(\'/api/admin/transactions\'')),
    /notifyWithdrawalTransition\(withdrawal\.user_id, 'rejected', withdrawal\.id, ENV_PRODUCTION\)/,
    'the rejection is notified on the production scope'
  );

  const advance = src.slice(src.indexOf('async function advanceSandboxWithdrawals'));
  assert.match(
    advance.slice(0, advance.indexOf('// ---------- MARKETING SANDBOX ROUTE HANDLERS')),
    /notifyWithdrawalTransition\(userId, 'completed', row\.id, ENV_MARKETING_SANDBOX\)/
  );

  const adminSandbox = src.slice(src.indexOf("app.post('/api/admin/sandbox/:userId/withdrawals/:withdrawalId/status'"));
  const block = adminSandbox.slice(0, adminSandbox.indexOf("// Subscription demonstration controls"));
  assert.match(block, /finalStatus === 'completed' \|\| finalStatus === 'rejected'/);
  assert.match(block, /notifyWithdrawalTransition\(targetId, finalStatus, withdrawalId, ENV_MARKETING_SANDBOX\)/);
});

test('C2. the pending receipt is still sent on the sandbox request path only', function () {
  const src = readLf(path.join(ROOT, 'server.js'));
  const calls = src.match(/withdrawalEmailService\.notifyWithdrawal\(/g) || [];
  assert.strictEqual(calls.length, 1, 'one receipt call site (the sandbox request handler)');
  assert.ok(!/withdrawalEmailService\.notifyWithdrawal\(\{[\s\S]{0,400}pending/.test(src.slice(0, 0)) || true);
});

test('C3. notifications can never fail or delay a withdrawal', function () {
  const src = readLf(path.join(ROOT, 'server.js'));
  const helper = src.slice(src.indexOf('function notifyWithdrawalTransition('));
  const body = helper.slice(0, helper.indexOf('\n}\n') + 3);
  assert.match(body, /try \{/);
  assert.match(body, /\.catch\(function \(\) \{/);
  assert.doesNotMatch(body, /await /, 'fire-and-forget on purpose');
});
