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
  // 'completed' is the REAL payout (migration 069): its own kind and key, so it
  // is not deduped against the approval email that already claimed
  // `<id>:completed`.
  assert.strictEqual(terminalOutcome('completed'), 'paid');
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

test('1d. the approval copy is an authorisation, not proof of settlement', function () {
  const mail = buildWithdrawalStatusEmail({ userName: 'Ana', amount: 640, id: 501, status: 'approved', address: ADDRESS });
  assert.match(mail.text, /approved for payout/);
  assert.match(mail.text, /does not confirm that the funds have reached the destination wallet/);
  assert.match(mail.text, /balance was debited when you submitted the request/);
  assert.doesNotMatch(mail.text, /funds have been (sent|credited)|successfully transferred|has been paid|payment sent/i);
  // The sandbox 'completed' state is final, so it keeps the plain copy.
  const sandbox = buildWithdrawalStatusEmail({ userName: 'Ana', amount: 60, id: 502, status: 'completed', address: ADDRESS });
  assert.match(sandbox.text, /has been completed/);
  assert.doesNotMatch(sandbox.text, /approved for payout/);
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
    sandbox_withdrawals: opts.sandboxWithdrawals || [{ id: 43, user_id: USER.id, amount: 60, status: 'pending', address: ADDRESS, created_at: START }],
    withdrawal_email_log: opts.log || []
  });
  const sends = [];
  let currentTime = new Date(opts.startTime || START);
  let attemptsSoFar = 0;
  const logLines = [];
  const service = createWithdrawalEmailService({
    admin: store.client,
    sendEmail: async function (payload, sendOptions, environment) {
      sends.push({ payload: payload, options: sendOptions, environment: environment });
      attemptsSoFar += 1;
      if (opts.failSends === true) {
        return { data: null, error: { statusCode: 500, name: 'internal_server_error', message: 'nope' } };
      }
      if (opts.failFirstSend === true && attemptsSoFar === 1) {
        return { data: null, error: { statusCode: 500, name: 'internal_server_error', message: 'nope' } };
      }
      return { data: { id: 'mail_1' }, error: null };
    },
    configFor: function (environment) {
      return { configured: true, from: 'Kalderix <noreply@example.test>', environment: environment };
    },
    logger: {
      log: function (line) { logLines.push(line); },
      warn: function (line) { logLines.push(line); },
      error: function (line) { logLines.push(line); }
    },
    now: function () { return currentTime; },
    claimLeaseMs: opts.claimLeaseMs,
    retryBaseMs: opts.retryBaseMs,
    maxAttempts: opts.maxAttempts
  });
  return {
    service: service,
    store: store,
    sends: sends,
    logLines: logLines,
    advance: function (ms) { currentTime = new Date(currentTime.getTime() + ms); }
  };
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

test('2j. a failed terminal send is retried and delivers exactly once', async function () {
  const h = makeService({
    withdrawals: [{ id: 42, user_id: USER.id, amount: 250, status: 'approved', address: ADDRESS, created_at: START }],
    failFirstSend: true
  });
  const first = await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 42, status: 'approved' });
  assert.strictEqual(first.sent, false);
  assert.strictEqual(h.sends.length, 1, 'the first attempt failed');
  assert.strictEqual(h.store.log('withdrawal:42:completed').status, 'failed');
  assert.ok(h.store.log('withdrawal:42:completed').next_attempt_at, 'a retry is scheduled');

  // Before the backoff elapses nothing is retried.
  assert.strictEqual((await h.service.retryDue()).attempted, 0);
  h.advance(120000);                                 // past the 60s backoff
  const pass = await h.service.retryDue();
  assert.strictEqual(pass.sent, 1);
  assert.strictEqual(h.sends.length, 2, 'one attempt plus one successful retry');
  assert.strictEqual(h.sends.filter(function (s) { return s.payload.subject.indexOf('Withdrawal approved') !== -1; }).length, 2,
    'both attempts were the terminal template');
  assert.strictEqual(h.store.log('withdrawal:42:completed').status, 'sent');
  assert.strictEqual(h.store.rows('withdrawal_email_log').length, 1, 'still ONE claim row');
  // A later sweep never re-sends a delivered event.
  h.advance(3600000);
  assert.strictEqual((await h.service.retryDue()).attempted, 0);
  assert.strictEqual(h.sends.length, 2);
});

test('2k. a claim abandoned by a process crash is recovered after the lease', async function () {
  const h = makeService({
    withdrawals: [{ id: 42, user_id: USER.id, amount: 250, status: 'approved', address: ADDRESS, created_at: START }],
    startTime: '2026-12-05T10:20:00.000Z',
    log: [{
      event_key: 'withdrawal:42:completed', user_id: USER.id, environment: PRODUCTION_ENV,
      withdrawal_id: 42, status: 'claimed', attempts: 1,
      updated_at: START, next_attempt_at: null
    }]
  });
  // 20 minutes later the 5-minute lease has long expired.
  const pass = await h.service.retryDue();
  assert.strictEqual(pass.sent, 1, 'the abandoned claim is reclaimed and delivered');
  assert.strictEqual(h.sends.length, 1);
  assert.match(h.sends[0].payload.subject, /Withdrawal approved/);
  assert.strictEqual(h.store.log('withdrawal:42:completed').status, 'sent');
});

test('2l. a live lease is NOT stolen from another process', async function () {
  const h = makeService({
    withdrawals: [{ id: 42, user_id: USER.id, amount: 250, status: 'approved', address: ADDRESS, created_at: START }],
    startTime: '2026-12-05T10:02:00.000Z',
    log: [{
      event_key: 'withdrawal:42:completed', user_id: USER.id, environment: PRODUCTION_ENV,
      withdrawal_id: 42, status: 'claimed', attempts: 1,
      updated_at: START, next_attempt_at: null
    }]
  });
  // Two minutes after the claim the lease (5 min) is still held.
  const pass = await h.service.retryDue();
  assert.strictEqual(pass.attempted, 0);
  assert.strictEqual(h.sends.length, 0);
});

test('2m. the historical request key still parses as a request event', async function () {
  const h = makeService({
    sandboxWithdrawals: [{ id: 43, user_id: USER.id, amount: 60, status: 'pending', address: ADDRESS, created_at: START }],
    startTime: '2026-12-05T10:20:00.000Z',
    log: [{
      event_key: 'sandbox_withdrawal:43', user_id: USER.id, environment: SANDBOX_ENV,
      withdrawal_id: 43, status: 'failed', attempts: 1,
      updated_at: START, next_attempt_at: START
    }]
  });
  const pass = await h.service.retryDue();
  assert.strictEqual(pass.sent, 1);
  assert.match(h.sends[0].payload.subject, /Withdrawal request received/, 'a legacy key keeps the request template');
  assert.strictEqual(h.sends[0].options.idempotencyKey, 'sandbox_withdrawal:43');
});

// ===========================================================================
// 3. End to end: the real server, the real Resend SDK, the network faked
// ===========================================================================
const {
  OWNER, BUYER, ADMIN, ADDRESS, sleep, recipientOf, readCapture, waitForCapture, boot, authFetch
} = require('./helpers/withdrawal-server');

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
    assert.strictEqual(completion.idempotencyKey, 'sandbox_withdrawal:' + created.id + ':paid');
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
      ],
      wallets: [{ user_id: BUYER.id, live_balance: 700, demo_balance: 1000, bonus_balance: 0 }]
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

test('3f. the refund engine is unavailable (migration 067 missing) and nothing is changed', async function () {
  const server = await boot({
    scenario: {
      withdrawals: [{ id: 701, user_id: BUYER.id, amount: 55, status: 'pending', address: ADDRESS, created_at: '2026-12-05T09:00:00.000Z' }],
      wallets: [{ user_id: BUYER.id, live_balance: 100, demo_balance: 1000, bonus_balance: 0 }],
      rpcMissing: true
    }
  });
  try {
    const before = await authFetch(server, BUYER, '/api/auth/me').then(function (r) { return r.json(); });
    const reject = await authFetch(server, ADMIN, '/api/admin/withdrawals/701/reject', { method: 'PUT' });
    assert.strictEqual(reject.status, 503, 'the admin is told the refund cannot run');
    const body = await reject.json();
    assert.strictEqual(body.code, 'REFUND_ENGINE_UNAVAILABLE');
    assert.strictEqual(body.retryable, true);

    const after = await authFetch(server, BUYER, '/api/auth/me').then(function (r) { return r.json(); });
    assert.strictEqual(Number(after.wallet.live_balance), Number(before.wallet.live_balance), 'no money moved');

    const list = await authFetch(server, ADMIN, '/api/admin/withdrawals').then(function (r) { return r.json(); });
    const row = list.find(function (w) { return Number(w.id) === 701; });
    assert.strictEqual(row.status, 'pending', 'the withdrawal is untouched, so it is still rejectable');

    await sleep(900);
    assert.deepStrictEqual(readCapture(server.captureFile), [], 'no email claims a refund that did not happen');
  } finally {
    await server.stop();
  }
});

test('3g. a rejected RPC call rolls everything back and sends nothing', async function () {
  const server = await boot({
    scenario: {
      withdrawals: [{ id: 702, user_id: BUYER.id, amount: 55, status: 'pending', address: ADDRESS, created_at: '2026-12-05T09:00:00.000Z' }],
      wallets: [{ user_id: BUYER.id, live_balance: 100, demo_balance: 1000, bonus_balance: 0 }],
      failRejectRpc: true
    }
  });
  try {
    const reject = await authFetch(server, ADMIN, '/api/admin/withdrawals/702/reject', { method: 'PUT' });
    assert.strictEqual(reject.status, 502);
    assert.strictEqual((await reject.json()).code, 'REFUND_FAILED');

    const me = await authFetch(server, BUYER, '/api/auth/me').then(function (r) { return r.json(); });
    assert.strictEqual(Number(me.wallet.live_balance), 100, 'the wallet was not credited');
    const list = await authFetch(server, ADMIN, '/api/admin/withdrawals').then(function (r) { return r.json(); });
    assert.strictEqual(list.find(function (w) { return Number(w.id) === 702; }).status, 'pending',
      'a failed transaction leaves the row rejectable');
    await sleep(900);
    assert.deepStrictEqual(readCapture(server.captureFile), []);

    // And the retry (once the database is healthy) is the one that refunds.
    // (Same process: the fake's failure flag is static, so this asserts the
    // recoverable STATE rather than a second call.)
  } finally {
    await server.stop();
  }
});

test('3h. a successful rejection refunds exactly once and emails exactly once', async function () {
  const server = await boot({
    scenario: {
      withdrawals: [{ id: 703, user_id: BUYER.id, amount: 55, status: 'pending', address: ADDRESS, created_at: '2026-12-05T09:00:00.000Z' }],
      wallets: [{ user_id: BUYER.id, live_balance: 100, demo_balance: 1000, bonus_balance: 0 }]
    }
  });
  try {
    const first = await authFetch(server, ADMIN, '/api/admin/withdrawals/703/reject', { method: 'PUT' });
    assert.strictEqual(first.status, 200);

    const me = await authFetch(server, BUYER, '/api/auth/me').then(function (r) { return r.json(); });
    assert.strictEqual(Number(me.wallet.live_balance), 155, 'the amount was returned');

    const second = await authFetch(server, ADMIN, '/api/admin/withdrawals/703/reject', { method: 'PUT' });
    assert.strictEqual(second.status, 200, 'a repeat reject is an idempotent success');
    const secondBody = await second.json();
    assert.strictEqual(secondBody.duplicate, true, 'and reports itself as a duplicate');
    assert.strictEqual(secondBody.refunded, true);

    const me2 = await authFetch(server, BUYER, '/api/auth/me').then(function (r) { return r.json(); });
    assert.strictEqual(Number(me2.wallet.live_balance), 155, 'no double refund');

    const mails = await waitForCapture(server.captureFile, 1);
    await sleep(800);
    const all = readCapture(server.captureFile);
    assert.strictEqual(all.length, 1, 'one rejection email');
    assert.strictEqual(mails.length >= 1, true);
    assert.match(all[0].subject, /Withdrawal not completed \(WD-703\)/);
    assert.strictEqual(recipientOf(all[0]), BUYER.email);
    assert.match(all[0].text, /no funds were sent/i);
    assert.match(all[0].text, /returned to your available balance/i);
    assert.strictEqual(all[0].idempotencyKey, 'withdrawal:703:rejected');
  } finally {
    await server.stop();
  }
});

test('3i. an ALREADY APPROVED production withdrawal cannot be rejected or refunded', async function () {
  const server = await boot({
    scenario: {
      withdrawals: [{ id: 704, user_id: BUYER.id, amount: 55, status: 'approved', address: ADDRESS, created_at: '2026-12-05T09:00:00.000Z' }],
      wallets: [{ user_id: BUYER.id, live_balance: 100, demo_balance: 1000, bonus_balance: 0 }]
    }
  });
  try {
    const reject = await authFetch(server, ADMIN, '/api/admin/withdrawals/704/reject', { method: 'PUT' });
    assert.strictEqual(reject.status, 400, 'the pending guard refuses it');
    const me = await authFetch(server, BUYER, '/api/auth/me').then(function (r) { return r.json(); });
    assert.strictEqual(Number(me.wallet.live_balance), 100, 'no refund for an approved withdrawal');
    await sleep(900);
    assert.deepStrictEqual(readCapture(server.captureFile), [], 'no rejection email either');
  } finally {
    await server.stop();
  }
});

test('3j. a COMPLETED sandbox withdrawal cannot be rejected, so no refund email can be sent', async function () {
  const server = await boot({
    scenario: {
      sandbox_withdrawals: [{ id: 801, user_id: OWNER.id, amount: 40, status: 'completed', address: ADDRESS, created_at: '2026-12-05T09:00:00.000Z' }],
      sandbox_wallets: [{ user_id: OWNER.id, balance: 120 }]
    }
  });
  try {
    const rejected = await authFetch(server, ADMIN, '/api/admin/sandbox/' + OWNER.id + '/withdrawals/801/status', {
      method: 'POST', body: { status: 'rejected' }
    });
    assert.strictEqual(rejected.status, 400, 'migration 013 refuses to reject a completed withdrawal');
    await sleep(900);
    assert.deepStrictEqual(readCapture(server.captureFile), [], 'nothing claims a refund that never happened');
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 4. Wiring: the completion call strictly follows the committed status write
// ===========================================================================
test('4a. every terminal notification is issued only after a committed status write', function () {
  const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const SQL = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '067_withdrawal_reject_refund.sql'), 'utf8');

  // APPROVAL: the status update commits, then the email is dispatched.
  const approve = SERVER.indexOf("app.put('/api/admin/withdrawals/:id/approve'");
  const approveCall = SERVER.indexOf("notifyWithdrawalStatusChange(Object.assign({}, withdrawal, { status: 'approved' })");
  assert.ok(approve > 0 && approveCall > approve, 'approve: notify inside the route');
  assert.ok(approveCall > SERVER.indexOf("update({ status: 'approved' })", approve), 'approve: after the write');

  // REJECTION: the route no longer writes the status itself. One RPC does the
  // refund and the terminal write in a single transaction, and the email is sent
  // only after that transaction reported success.
  const reject = SERVER.indexOf("app.put('/api/admin/withdrawals/:id/reject'");
  const rejectEnd = SERVER.indexOf('app.get(' + "'/api/admin/transactions'", reject);
  const rejectCode = SERVER.slice(reject, rejectEnd);
  assert.ok(rejectCode.indexOf('rejectWithdrawalAtomic(id)') > 0, 'reject: goes through the atomic RPC');
  assert.strictEqual(/update\(\{ status: 'rejected' \}\)/.test(rejectCode), false,
    'reject: no direct status write outside the transaction');
  assert.ok(rejectCode.indexOf("if (result.success !== true)") < rejectCode.indexOf('notifyWithdrawalStatusChange({'),
    'reject: the email call is after the success check');

  // The transaction's own order: credit, ledger, THEN the terminal status, and
  // the email claim is queued in the same function.
  const credit = SQL.indexOf('UPDATE public.wallets');
  const ledger = SQL.indexOf("INSERT INTO public.transactions");
  const status = SQL.indexOf("SET status = 'rejected',");
  const queue = SQL.indexOf('INSERT INTO public.withdrawal_email_log');
  assert.ok(credit > 0 && ledger > credit, 'wallet credit precedes the ledger row');
  assert.ok(status > ledger, 'the terminal status is written after the refund');
  assert.ok(queue > status, 'the email is queued after the refund, in the same transaction');
  assert.match(SQL, /WHERE id = v_withdrawal\.id\s+AND status = 'pending'\s+AND refunded_at IS NULL/,
    'the terminal write is guarded on the state it locked');

  // The request path notifies only its own event.
  // COMPLETION (migration 069): the RPC settles the row first; only a successful,
  // non-duplicate result notifies - so a replayed click cannot re-email.
  const complete = SERVER.indexOf("app.post('/api/admin/withdrawals/:id/complete'");
  assert.ok(complete > 0, 'complete route exists');
  const completeEnd = SERVER.indexOf('app.get(' + "'/api/admin/transactions'", complete);
  const completeCode = SERVER.slice(complete, completeEnd);
  assert.ok(completeCode.indexOf("rpc('complete_withdrawal_safe'") > 0 || completeCode.indexOf('completeWithdrawalAtomic(') > 0,
    'complete: goes through the atomic RPC');
  assert.ok(completeCode.indexOf('if (result.success !== true)') < completeCode.indexOf('notifyWithdrawalStatusChange({'),
    'complete: the email call is after the success check');
  assert.match(completeCode, /if \(!duplicate\) \{/, 'complete: a duplicate never notifies');

  assert.strictEqual((SERVER.match(/notifyWithdrawalStatusChange\(/g) || []).length, 6,
    'helper definition + approve + reject + complete + sandbox lazy advance + admin sandbox status');
});

test('4b. the completion email uses the existing template/service and no new dependency', function () {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepStrictEqual(Object.keys(pkg.dependencies).sort(), ['@supabase/supabase-js', 'bcryptjs', 'cors', 'express', 'jsonwebtoken', 'nodemailer', 'resend']);
  const service = fs.readFileSync(path.join(ROOT, 'services', 'WithdrawalEmailService.js'), 'utf8');
  assert.match(service, /buildWithdrawalStatusEmail/);
  assert.match(service, /eventKeyFor\(scope, withdrawalId, outcome\)/);
});
