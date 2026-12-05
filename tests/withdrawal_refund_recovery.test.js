'use strict';

/**
 * Crash-safety of the production withdrawal rejection + refund.
 *
 * The rejection used to be four separate round-trips (status -> wallet credit ->
 * ledger row -> compensating restore). A process death between any two of them
 * could leave a customer debited by a terminal 'rejected' withdrawal that could
 * not be rejected again, or a balance that disagreed with the ledger. Migration
 * 067 moves the whole refusal into ONE database transaction guarded by
 * withdrawals.refunded_at, and queues the rejection email inside that same
 * transaction.
 *
 * These tests drive the REAL route and the REAL email service against the
 * offline harness (`tests/helpers/fake-sandbox-email.js`), which models the RPC
 * with PostgreSQL's rollback semantics: `crashAfterStep` applies the writes up to
 * a point, then discards them exactly as a failed transaction would. The crash is
 * one-shot, so the retry runs against the rolled-back state - the same state a
 * restarted process would find.
 *
 * Everything is invented test data; no database, mailer or network is touched.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  ROOT, OWNER, BUYER, ADMIN, ADDRESS, sleep, recipientOf, readCapture, waitForCapture, boot, authFetch
} = require('./helpers/withdrawal-server');
const { createStore } = require('./helpers/fake-withdrawal-email-db');
const { createWithdrawalEmailService, PRODUCTION_ENV } = require('../services/WithdrawalEmailService');

const PENDING = {
  id: 901, user_id: BUYER.id, amount: 80, status: 'pending', address: ADDRESS,
  created_at: '2026-12-05T09:00:00.000Z'
};
const WALLET = { user_id: BUYER.id, live_balance: 200, demo_balance: 1000, bonus_balance: 0 };

async function balanceOf(server, user) {
  const me = await authFetch(server, user, '/api/auth/me').then(function (r) { return r.json(); });
  return Number(me.wallet.live_balance);
}

async function ledgerOf(server, user) {
  return authFetch(server, user, '/api/transactions').then(function (r) { return r.json(); });
}

async function adminRow(server, id) {
  const list = await authFetch(server, ADMIN, '/api/admin/withdrawals').then(function (r) { return r.json(); });
  return list.find(function (w) { return Number(w.id) === Number(id); });
}

function refundRows(rows) {
  return (rows || []).filter(function (row) { return row.type === 'Withdraw Rejected'; });
}

function reject(server, id) {
  return authFetch(server, ADMIN, '/api/admin/withdrawals/' + id + '/reject', { method: 'PUT' });
}

// ---------------------------------------------------------------------------
// 1. The crash window, step by step
// ---------------------------------------------------------------------------
// The task's case A ("status written, crash before the wallet credit") cannot be
// produced any more: the status write is the LAST statement of the transaction
// that performs the credit, and the route no longer writes it. Test 6 pins that
// ordering in the SQL. The cases below are the states a process can actually die
// in, each simulated by applying the writes and then rolling them all back.
const CRASH_STEPS = [
  { step: 'wallet', label: 'after the wallet credit' },
  { step: 'ledger', label: 'after the ledger row' },
  { step: 'status', label: 'after the terminal status write' },
  { step: 'enqueue', label: 'after the email was queued' }
];

for (const scenario of CRASH_STEPS) {
  test('1.' + scenario.step + ' a crash ' + scenario.label + ' leaves nothing behind, and the retry refunds once', async function () {
    const server = await boot({
      scenario: {
        withdrawals: [PENDING],
        wallets: [WALLET],
        crashAfterStep: scenario.step
      }
    });
    try {
      // The crash: the process dies inside the transaction. PostgreSQL discards
      // every write, and the caller sees a connection error.
      const crashed = await reject(server, PENDING.id);
      assert.strictEqual(crashed.status, 502, 'the admin sees a retryable failure');
      const body = await crashed.json();
      assert.strictEqual(body.code, 'REFUND_FAILED');
      assert.strictEqual(body.retryable, true);

      // Rolled back: no terminal state, no money, no ledger row, no email.
      assert.strictEqual((await adminRow(server, PENDING.id)).status, 'pending', 'still rejectable');
      assert.strictEqual(await balanceOf(server, BUYER), 200, 'the wallet was not credited');
      assert.deepStrictEqual(refundRows(await ledgerOf(server, BUYER)), [], 'no reversal row');
      await sleep(700);
      assert.deepStrictEqual(readCapture(server.captureFile), [], 'no email was sent');

      // The retry (a restarted process, or the admin pressing Reject again) is
      // the one that applies the refund - exactly once.
      const retried = await reject(server, PENDING.id);
      assert.strictEqual(retried.status, 200, 'the retry succeeds');
      const retriedBody = await retried.json();
      assert.strictEqual(retriedBody.duplicate, false, 'this call performed the refund');

      assert.strictEqual((await adminRow(server, PENDING.id)).status, 'rejected');
      assert.strictEqual(await balanceOf(server, BUYER), 280, 'credited once');
      const reversals = refundRows(await ledgerOf(server, BUYER));
      assert.strictEqual(reversals.length, 1, 'exactly one reversal row');
      assert.strictEqual(Number(reversals[0].amount), 80);

      const mails = await waitForCapture(server.captureFile, 1);
      assert.strictEqual(mails.length, 1, 'exactly one rejection email');
      assert.strictEqual(recipientOf(mails[0]), BUYER.email);
      assert.strictEqual(mails[0].idempotencyKey, 'withdrawal:901:rejected');
      assert.match(mails[0].text, /returned to your available balance/i);
      // The RPC returns the row's masked destination and request date, so the
      // message is identical to what a re-read would have rendered.
      assert.match(mails[0].html, /TXyzEx\.\.\.0001/, 'the masked destination is preserved');
      assert.match(mails[0].html, /2026/, 'the request date is preserved');
      await sleep(600);
      assert.strictEqual(readCapture(server.captureFile).length, 1, 'and never a second one');
    } finally {
      await server.stop();
    }
  });
}

// ---------------------------------------------------------------------------
// 2. Concurrency and repetition
// ---------------------------------------------------------------------------
test('2. two concurrent rejections refund once and email once', async function () {
  const server = await boot({ scenario: { withdrawals: [PENDING], wallets: [WALLET] } });
  try {
    const [a, b] = await Promise.all([reject(server, PENDING.id), reject(server, PENDING.id)]);
    const statuses = [a.status, b.status].sort();
    assert.deepStrictEqual(statuses, [200, 200], 'both calls answer, one as a duplicate');
    const bodies = [await a.json(), await b.json()];
    assert.strictEqual(bodies.filter(function (x) { return x.duplicate === false; }).length, 1, 'exactly one performed the refund');
    assert.strictEqual(bodies.filter(function (x) { return x.duplicate === true; }).length, 1);

    assert.strictEqual(await balanceOf(server, BUYER), 280, 'credited once');
    assert.strictEqual(refundRows(await ledgerOf(server, BUYER)).length, 1, 'one reversal row');
    const mails = await waitForCapture(server.captureFile, 1);
    await sleep(700);
    assert.strictEqual(mails.length, 1);
    assert.strictEqual(readCapture(server.captureFile).length, 1, 'one email');
  } finally {
    await server.stop();
  }
});

test('2b. a repeated rejection after success is idempotent and changes nothing', async function () {
  const server = await boot({ scenario: { withdrawals: [PENDING], wallets: [WALLET] } });
  try {
    assert.strictEqual((await reject(server, PENDING.id)).status, 200);
    const balanceAfterFirst = await balanceOf(server, BUYER);
    const ledgerAfterFirst = (await ledgerOf(server, BUYER)).length;

    const again = await reject(server, PENDING.id);
    assert.strictEqual(again.status, 200);
    assert.strictEqual((await again.json()).duplicate, true);

    assert.strictEqual(await balanceOf(server, BUYER), balanceAfterFirst);
    assert.strictEqual((await ledgerOf(server, BUYER)).length, ledgerAfterFirst);
    await sleep(600);
    assert.strictEqual(readCapture(server.captureFile).length, 1);
  } finally {
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// 3. Crash AFTER the commit, before the email was sent
// ---------------------------------------------------------------------------
// The refund is committed and the email is queued in the same transaction; the
// process then dies before dispatching it. The queue row is the durable recovery
// point, and the sweeper that already runs in the web process (startRetryLoop)
// delivers it on the next boot.
test('3. a committed refund whose email never went out is delivered by the sweeper', async function () {
  const server = await boot({
    scenario: {
      withdrawals: [{
        id: 905, user_id: BUYER.id, amount: 80, status: 'rejected', address: ADDRESS,
        created_at: '2026-12-05T09:00:00.000Z', refunded_at: '2026-12-05T09:30:00.000Z', refund_transaction_id: 7001
      }],
      wallets: [WALLET],
      withdrawal_email_log: [{
        event_key: 'withdrawal:905:rejected', user_id: BUYER.id, environment: 'PRODUCTION',
        withdrawal_id: 905, status: 'failed', reason: 'enqueued', attempts: 0,
        last_attempt_at: '2026-12-05T09:30:00.000Z',
        next_attempt_at: '2026-12-05T09:30:00.000Z',
        updated_at: '2026-12-05T09:30:00.000Z',
        created_at: '2026-12-05T09:30:00.000Z'
      }]
    }
  });
  try {
    // The boot sweep runs shortly after startup (DEFAULT_RETRY_START_MS = 3s).
    const mails = await waitForCapture(server.captureFile, 1, 12000);
    assert.strictEqual(mails.length, 1, 'the queued rejection email was delivered');
    assert.strictEqual(mails[0].idempotencyKey, 'withdrawal:905:rejected');
    assert.strictEqual(recipientOf(mails[0]), BUYER.email);
    assert.match(mails[0].subject, /Withdrawal not completed \(WD-905\)/);
    await sleep(1500);
    assert.strictEqual(readCapture(server.captureFile).length, 1, 'the sweeper never re-sends a delivered row');
  } finally {
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// 4. The email provider fails AFTER the refund succeeded
// ---------------------------------------------------------------------------
test('4. a failed send does not affect the refund and does not duplicate it', async function () {
  const server = await boot({ scenario: { withdrawals: [PENDING], wallets: [WALLET], resend: 'fail' } });
  try {
    const res = await reject(server, PENDING.id);
    assert.strictEqual(res.status, 200, 'the refund itself succeeded');
    assert.strictEqual(await balanceOf(server, BUYER), 280);
    assert.strictEqual(refundRows(await ledgerOf(server, BUYER)).length, 1);

    const attempts = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(attempts.length, 1, 'one delivery attempt');
    assert.strictEqual(attempts[0].outcome, 'fail', 'the provider rejected it');

    // The claim row is now in backoff: a repeat reject must not bypass it.
    const again = await reject(server, PENDING.id);
    assert.strictEqual((await again.json()).duplicate, true);
    await sleep(700);
    assert.strictEqual(readCapture(server.captureFile).length, 1, 'no immediate second attempt');
    // The backoff -> retry -> single-delivery path is covered by the service
    // suite (test 2j), which can advance the clock.
  } finally {
    await server.stop();
  }
});

test('4b. without the email queue the refund completes and every attempt reuses one idempotency key', async function () {
  const server = await boot({
    scenario: { withdrawals: [PENDING], wallets: [WALLET], emailLogTable: 'missing' }
  });
  try {
    assert.strictEqual((await reject(server, PENDING.id)).status, 200);
    assert.strictEqual(await balanceOf(server, BUYER), 280, 'the refund does not depend on the queue');
    const mails = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(mails.length, 1);
    assert.strictEqual(mails[0].idempotencyKey, 'withdrawal:901:rejected');
    assert.match(server.output(), /claim store unavailable/, 'the degradation is logged, not silent');

    const again = await reject(server, PENDING.id);
    assert.strictEqual((await again.json()).duplicate, true);
    assert.strictEqual(await balanceOf(server, BUYER), 280, 'no second credit');
    assert.strictEqual(refundRows(await ledgerOf(server, BUYER)).length, 1);
    // Without a durable claim the provider key is the only dedupe, so every
    // attempt must carry the same one - a second DISTINCT message is impossible.
    const keys = new Set(readCapture(server.captureFile).map(function (m) { return m.idempotencyKey; }));
    assert.deepStrictEqual(Array.from(keys), ['withdrawal:901:rejected']);
  } finally {
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// 5. States that must be refused rather than guessed at
// ---------------------------------------------------------------------------
test('5a. a rejected row without a refund marker is refused for audit', async function () {
  const server = await boot({
    scenario: {
      withdrawals: [{
        id: 906, user_id: BUYER.id, amount: 80, status: 'rejected', address: ADDRESS,
        created_at: '2026-12-05T09:00:00.000Z'
      }],
      wallets: [WALLET]
    }
  });
  try {
    const res = await reject(server, 906);
    assert.strictEqual(res.status, 409);
    const body = await res.json();
    assert.strictEqual(body.code, 'REFUND_STATE_UNKNOWN');
    assert.strictEqual(await balanceOf(server, BUYER), 200, 'nothing was credited');
    await sleep(700);
    assert.deepStrictEqual(readCapture(server.captureFile), [], 'and nothing claims a refund');
  } finally {
    await server.stop();
  }
});

test('5b. a missing wallet refuses the refund instead of inventing one', async function () {
  const server = await boot({ scenario: { withdrawals: [PENDING], wallets: [] } });
  try {
    const res = await reject(server, PENDING.id);
    assert.strictEqual(res.status, 500);
    assert.strictEqual((await adminRow(server, PENDING.id)).status, 'pending', 'nothing was applied');
    await sleep(700);
    assert.deepStrictEqual(readCapture(server.captureFile), []);
  } finally {
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// 6. Non-atomic write paths are gone
// ---------------------------------------------------------------------------
test('6. the reject route has no non-atomic refund path and the transaction order is fixed', function () {
  const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const SQL = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '067_withdrawal_reject_refund.sql'), 'utf8');

  const start = SERVER.indexOf("app.put('/api/admin/withdrawals/:id/reject'");
  const end = SERVER.indexOf("app.get('/api/admin/transactions'", start);
  const route = SERVER.slice(start, end);
  assert.match(route, /rejectWithdrawalAtomic\(id\)/);
  for (const banned of [/updateWallet\(/, /addTransaction\(/, /from\('wallets'\)/, /from\('transactions'\)/, /update\(\{ status: 'rejected' \}\)/]) {
    assert.strictEqual(banned.test(route), false, 'the route must not perform the refund itself: ' + banned);
  }
  assert.strictEqual(/status: 'rejected'/.test(SERVER.slice(0, SERVER.indexOf("app.put('/api/admin/withdrawals/:id/reject'"))), false,
    'no other route writes a rejected status');

  const credit = SQL.indexOf('UPDATE public.wallets');
  const ledger = SQL.indexOf('INSERT INTO public.transactions');
  const status = SQL.indexOf("SET status = 'rejected',");
  assert.ok(credit > 0 && ledger > credit && status > ledger,
    'the transaction credits, then records the reversal, then marks the withdrawal rejected');
  assert.match(SQL, /WHERE id = v_withdrawal\.id\s+AND status = 'pending'\s+AND refunded_at IS NULL/);
  assert.match(SQL, /FOR UPDATE/);
  assert.match(SQL, /IF v_withdrawal\.status = 'rejected' THEN[\s\S]{0,400}refunded_at IS NOT NULL[\s\S]{0,200}duplicate/,
    'a replay is answered as a duplicate, not refunded again');
});

test('6b. migration 067 is additive, idempotent and service-role only', function () {
  const SQL = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '067_withdrawal_reject_refund.sql'), 'utf8');
  assert.match(SQL, /ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ/);
  assert.match(SQL, /ADD COLUMN IF NOT EXISTS refund_transaction_id BIGINT/);
  assert.match(SQL, /CREATE OR REPLACE FUNCTION public\.reject_withdrawal_safe/);
  assert.match(SQL, /SECURITY DEFINER/);
  assert.match(SQL, /SET search_path = public, pg_temp/);
  // It must not touch the status vocabulary (no CHECK change, no new value).
  assert.strictEqual(/ALTER TABLE public\.withdrawals[\s\S]{0,120}status/.test(SQL.replace(/refunded_at|refund_transaction_id/g, '')), false,
    'no status CHECK/column change');
  assert.strictEqual(/DELETE FROM|UPDATE public\.transactions|DROP TABLE/i.test(SQL), false);
  assert.match(SQL, /REVOKE ALL ON FUNCTION public\.reject_withdrawal_safe\(BIGINT\) FROM PUBLIC/);
  assert.match(SQL, /GRANT EXECUTE ON FUNCTION public\.reject_withdrawal_safe\(BIGINT\) TO service_role/);
  assert.match(SQL, /RAISE EXCEPTION/);
});

// ---------------------------------------------------------------------------
// 7. Two recovery workers cannot both deliver the queued email
// ---------------------------------------------------------------------------
function queuedScenario() {
  return {
    users: [{ id: BUYER.id, name: BUYER.name, email: BUYER.email }],
    withdrawals: [{
      id: 907, user_id: BUYER.id, amount: 80, status: 'rejected', address: ADDRESS,
      created_at: '2026-12-05T09:00:00.000Z', refunded_at: '2026-12-05T09:30:00.000Z'
    }],
    withdrawal_email_log: [{
      event_key: 'withdrawal:907:rejected', user_id: BUYER.id, environment: 'PRODUCTION',
      withdrawal_id: 907, status: 'failed', reason: 'enqueued', attempts: 0,
      last_attempt_at: '2026-12-05T09:30:00.000Z',
      next_attempt_at: '2026-12-05T09:30:00.000Z',
      updated_at: '2026-12-05T09:30:00.000Z',
      created_at: '2026-12-05T09:30:00.000Z'
    }]
  };
}

test('7a. two service instances notifying the same queued event deliver once', async function () {
  const store = createStore(queuedScenario());
  const NOW = new Date('2026-12-05T10:00:00.000Z');
  const sends = [];
  function instance() {
    return createWithdrawalEmailService({
      admin: store.client,
      sendEmail: async function (payload) {
        sends.push(payload.subject);
        return { data: { id: 'mail_1' }, error: null };
      },
      configFor: function () { return { configured: true, from: 'Kalderix <noreply@example.test>', environment: PRODUCTION_ENV }; },
      logger: { log: function () {}, warn: function () {}, error: function () {} },
      now: function () { return NOW; }
    });
  }

  const [first, second] = await Promise.all([
    instance().notifyWithdrawalStatus({ userId: BUYER.id, environment: PRODUCTION_ENV, withdrawalId: 907, status: 'rejected' }),
    instance().notifyWithdrawalStatus({ userId: BUYER.id, environment: PRODUCTION_ENV, withdrawalId: 907, status: 'rejected' })
  ]);
  assert.strictEqual(sends.length, 1, 'exactly one email across both instances');
  assert.strictEqual([first, second].filter(function (r) { return r && r.sent === true; }).length, 1,
    'one instance reports the delivery, the other reports nothing to do');
  assert.strictEqual(store.rows('withdrawal_email_log')[0].status, 'sent', 'and the claim is terminal');
});

test('7b. the queue claim is exclusive, and a crashed holder is recovered after the lease', async function () {
  const store = createStore(queuedScenario());
  let clock = new Date('2026-12-05T10:00:00.000Z');
  function instance() {
    return createWithdrawalEmailService({
      admin: store.client,
      sendEmail: async function () { return { data: { id: 'mail_1' }, error: null }; },
      configFor: function () { return { configured: true, from: 'Kalderix <noreply@example.test>', environment: PRODUCTION_ENV }; },
      logger: { log: function () {}, warn: function () {}, error: function () {} },
      now: function () { return clock; }
    });
  }

  const a = instance();
  const b = instance();
  const firstClaim = await a._internals.takeQueuedForDelivery('withdrawal:907:rejected');
  assert.ok(firstClaim, 'the first worker takes the queue row');
  assert.ok(firstClaim.attempts >= 1);

  const blocked = await b._internals.takeQueuedForDelivery('withdrawal:907:rejected');
  assert.strictEqual(blocked, null, 'a live claim is not stolen');

  // The holder "crash": its lease expires 5 minutes later.
  clock = new Date('2026-12-05T10:06:00.000Z');
  const recovered = await b._internals.takeQueuedForDelivery('withdrawal:907:rejected');
  assert.ok(recovered, 'the abandoned claim is recovered');
  assert.strictEqual(recovered.attempts, firstClaim.attempts + 1, 'the attempt counter advances');
});
