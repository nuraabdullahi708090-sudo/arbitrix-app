'use strict';

/**
 * Withdrawal payout completion (migration 069) and the shareable receipt it unlocks.
 *
 * THE DEFECT THIS PINS: production had no state past `approved`, so a customer was
 * never told the payout had actually left - and because a receipt may only exist for
 * a COMPLETED withdrawal (migration 068), the share control could never appear for a
 * real withdrawal. Relabelling `approved` as paid was rejected: approval authorises a
 * payout, it does not confirm one.
 *
 * What is pinned here:
 *   - the terminal transition is approved -> completed, with a required reference,
 *     atomic in one locked function, and it moves no money;
 *   - the approval email and the completion email are TWO events with TWO keys, so
 *     the completion is not deduped against the approval that preceded it;
 *   - a repeated completion (same reference) sends nothing a second time; a different
 *     reference is refused instead of overwriting the audit trail;
 *   - the completion email carries the amount, the reference and the final status,
 *     and goes to the account's CURRENT registered address;
 *   - the customer can then share the receipt, and the public page shows the safe
 *     fields only.
 *
 * Every fixture below is invented.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers/withdrawal-server');
const { createWithdrawalEmailService, eventKeyFor, KIND_PAID, PRODUCTION_ENV } = require('../services/WithdrawalEmailService');
const { terminalOutcome } = require('../services/withdrawalEmails');
const { createStore } = require('./helpers/fake-withdrawal-email-db');

const ROOT = h.ROOT;
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const SQL = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '069_withdrawal_payout_completion.sql'), 'utf8');

const START = '2026-12-05T10:00:00.000Z';
const PENDING = {
  id: 9401,
  user_id: h.BUYER.id,
  amount: 725.5,
  address: h.ADDRESS,
  status: 'pending',
  created_at: START
};

// ===========================================================================
// 1. The migration: additive, idempotent, no money
// ===========================================================================
test('1a. migration 069 adds the completion columns idempotently', function () {
  assert.match(SQL, /ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ/);
  assert.match(SQL, /ADD COLUMN IF NOT EXISTS payout_reference TEXT/);
  assert.match(SQL, /ADD COLUMN IF NOT EXISTS completed_by BIGINT/);
  assert.match(SQL, /CREATE INDEX IF NOT EXISTS idx_withdrawals_completed/);
  assert.strictEqual((SQL.match(/^BEGIN;$/gm) || []).length, 1);
  assert.strictEqual((SQL.match(/^COMMIT;$/gm) || []).length, 1);
});

test('1b. the transition is a locked, idempotent, state-guarded function', function () {
  assert.match(SQL, /CREATE OR REPLACE FUNCTION public\.complete_withdrawal_safe/);
  assert.match(SQL, /FOR UPDATE;/);
  assert.match(SQL, /IF v_withdrawal\.status = 'completed' THEN/);
  assert.match(SQL, /IS NOT DISTINCT FROM v_reference/, 'same reference is a duplicate');
  assert.match(SQL, /reason', 'already-completed'/, 'a different reference is refused');
  assert.match(SQL, /reason', 'already-rejected'/);
  assert.match(SQL, /reason', 'not-approved'/, 'pending cannot jump to completed');
  assert.match(SQL, /SET status\s+= 'completed',/);
  assert.match(SQL, /completed_at\s+= NOW\(\)/);
});

test('1c. the migration moves no money and is service-role only', function () {
  const executable = SQL.split('\n').filter(function (line) { return !line.trim().startsWith('--'); }).join('\n');
  assert.strictEqual(/UPDATE public\.wallets/i.test(executable), false, 'no wallet write');
  assert.strictEqual(/INSERT INTO public\.transactions/i.test(executable), false, 'no ledger write');
  assert.strictEqual(/INSERT INTO public\.withdrawals/i.test(executable), false, 'no withdrawal is created');
  assert.match(SQL, /REVOKE ALL ON FUNCTION public\.complete_withdrawal_safe\(BIGINT, TEXT, BIGINT\) FROM PUBLIC/);
  assert.match(SQL, /GRANT EXECUTE ON FUNCTION public\.complete_withdrawal_safe\(BIGINT, TEXT, BIGINT\) TO service_role/);
  assert.match(SQL, /RAISE EXCEPTION '069 self-check failed/, 'the migration verifies its own objects');
  assert.match(SQL, /ROLLBACK:/, 'the rollback is documented');
});

// ===========================================================================
// 1d. The self-check identifies the function by SIGNATURE, not by a rendered
//     argument list. This is the exact failure that stopped 069 in production:
//     pg_get_function_identity_arguments() includes the DECLARED argument names,
//     so `... = 'bigint, text, bigint'` is always false and the migration raised
//     "069 self-check failed, missing: complete_withdrawal_safe(...)" on a
//     database where the function had been created correctly.
// ===========================================================================
test('1d. the self-check resolves the function with to_regprocedure', function () {
  assert.match(SQL,
    /to_regprocedure\('public\.complete_withdrawal_safe\(bigint,text,bigint\)'\) IS NULL/,
    'the existence test is to_regprocedure() on the fully-qualified signature');
  // The comment above the check names the helper on purpose, so only EXECUTABLE
  // text is inspected (comment lines start with --).
  const executable = SQL.split('\n')
    .filter(function (line) { return !line.trim().startsWith('--'); })
    .join('\n');
  assert.strictEqual(/pg_get_function_identity_arguments/.test(executable), false,
    '069 must not use pg_get_function_identity_arguments - it renders names');
  assert.strictEqual(/'bigint, text, bigint'/.test(executable), false,
    'the exact string that never matches must not come back');
  // The failure mode is documented next to the check, with the observed value.
  assert.match(SQL, /p_withdrawal_id bigint, p_payout_reference text, p_admin_id bigint/,
    'the comment records what the helper actually returns');
});

test('1e. the signature in the check cannot drift from the CREATE signature', function () {
  // Parse the declared parameter types out of the function definition and require
  // the to_regprocedure() literal to describe EXACTLY them.
  const create = SQL.slice(SQL.indexOf('CREATE OR REPLACE FUNCTION public.complete_withdrawal_safe('));
  const open = create.indexOf('(');
  const close = create.indexOf(')', open);
  const declared = create.slice(open + 1, close)
    .split(',')
    .map(function (line) { return line.trim(); })
    .filter(Boolean)
    .map(function (line) {
      // drop the parameter name, any DEFAULT, and normalise the type
      return line.replace(/\s+DEFAULT[\s\S]*$/i, '')
        .trim()
        .split(/\s+/)
        .slice(1)
        .join(' ')
        .toLowerCase()
        .replace(/\s+/g, '');
    });
  assert.deepStrictEqual(declared, ['bigint', 'text', 'bigint'], 'the function declares three arguments');

  const literal = SQL.match(/to_regprocedure\('public\.complete_withdrawal_safe\(([^)]+)\)'\)/);
  assert.ok(literal, 'to_regprocedure literal present');
  assert.deepStrictEqual(literal[1].toLowerCase().replace(/\s+/g, '').split(','), declared,
    'the check and the definition must describe the same signature');
});

test('1f. no migration compares a rendered argument list to a quoted literal', function () {
  // The fragile pattern is `pg_get_function_identity_arguments(...) = '<types>'`:
  // it fails whenever the function declares argument names (which every function
  // in this schema does). 069 was the only offender and is fixed; this pin keeps a
  // future migration from copying it. Comparisons against a VARIABLE (052/053 use
  // the helper for before/after state capture) are a different, safe use.
  const dir = path.join(ROOT, 'supabase', 'migrations');
  const offenders = fs.readdirSync(dir)
    .filter(function (f) { return f.endsWith('.sql'); })
    .filter(function (f) {
      // Comment lines are stripped: 069 and 070 DOCUMENT the broken pattern in
      // their headers (that is how the next reader learns why not to use it).
      const body = fs.readFileSync(path.join(dir, f), 'utf8')
        .split('\n')
        .filter(function (line) { return !line.trim().startsWith('--'); })
        .join('\n');
      return /pg_get_function_identity_arguments\([^)]*\)\s*=\s*'/.test(body);
    });
  assert.deepStrictEqual(offenders, [], 'use to_regprocedure(<signature>) instead');
});

// ===========================================================================
// 2. The route: admin only, after the committed transition, never on duplicate
// ===========================================================================
test('2a. the route is admin-gated and validates the reference before any call', function () {
  const start = SERVER.indexOf("app.post('/api/admin/withdrawals/:id/complete'");
  assert.ok(start > 0, 'route exists');
  const end = SERVER.indexOf("app.get('/api/admin/transactions'", start);
  const code = SERVER.slice(start, end);

  assert.match(code, /authMiddleware, adminMiddleware/);
  assert.match(code, /PAYOUT_REFERENCE_REQUIRED/);
  assert.ok(code.indexOf('PAYOUT_REFERENCE_REQUIRED') < code.indexOf('completeWithdrawalAtomic('),
    'the reference is checked before the database is asked');
});

test('2b. a missing function (069 not applied) is reported, not faked', function () {
  const start = SERVER.indexOf("app.post('/api/admin/withdrawals/:id/complete'");
  const code = SERVER.slice(start, SERVER.indexOf("app.get('/api/admin/transactions'", start));
  assert.match(code, /COMPLETION_ENGINE_UNAVAILABLE/);
  assert.match(code, /503/);
  assert.ok(code.indexOf('COMPLETION_ENGINE_UNAVAILABLE') < code.indexOf('notifyWithdrawalStatusChange({'),
    'nothing is announced before the transition succeeded');
});

test('2c. the completion email is a DISTINCT event from the approval email', function () {
  // `approved` has always claimed `<id>:completed`; the real payout must not reuse
  // that key or it would be deduped away.
  assert.strictEqual(terminalOutcome('approved'), 'completed');
  assert.strictEqual(terminalOutcome('completed'), 'paid');
  assert.strictEqual(eventKeyFor('withdrawal', 42, terminalOutcome('approved')), 'withdrawal:42:completed');
  assert.strictEqual(eventKeyFor('withdrawal', 42, terminalOutcome('completed')), 'withdrawal:42:paid');
  assert.strictEqual(KIND_PAID, 'paid');
});

// ===========================================================================
// 3. Service level: pending still sends; the payout sends its own email
// ===========================================================================
function makeService(options) {
  const opts = options || {};
  const user = { id: 7, name: 'Unit Fixture', email: 'unit@example.test' };
  const store = createStore({
    users: [user],
    withdrawals: [{ id: 42, user_id: 7, amount: 725.5, status: opts.status || 'pending', address: h.ADDRESS, created_at: START }],
    sandbox_withdrawals: [],
    withdrawal_email_log: []
  });
  const sends = [];
  const service = createWithdrawalEmailService({
    admin: store.client,
    sendEmail: async function (payload, sendOptions, environment) {
      sends.push({ payload: payload, options: sendOptions, environment: environment });
      return { data: { id: 'mail_' + sends.length }, error: null };
    },
    configFor: function (environment) {
      return { configured: true, from: 'Kalderix <noreply@example.test>', environment: environment };
    },
    logger: { log: function () {}, warn: function () {}, error: function () {} },
    now: function () { return new Date(START); }
  });
  return { service: service, store: store, sends: sends, user: user };
}

test('3a. the pending request email still works, and is a separate event', async function () {
  const s = makeService({ status: 'pending' });
  // The request email has its own entry point (notifyWithdrawal); the status
  // path is terminal-only by design.
  const res = await s.service.notifyWithdrawal({
    userId: 7,
    environment: PRODUCTION_ENV,
    withdrawal: { id: 42, amount: 725.5, status: 'pending', address: h.ADDRESS, createdAt: START }
  });
  assert.strictEqual(res.sent, true);
  assert.strictEqual(s.sends.length, 1);
  assert.strictEqual(s.sends[0].options.idempotencyKey, 'withdrawal:42');
  assert.match(s.sends[0].payload.subject, /received|request/i);
});

test('3b. the completion email carries amount, reference and final status', async function () {
  const s = makeService({ status: 'completed' });
  const res = await s.service.notifyWithdrawalStatus({
    userId: 7, environment: PRODUCTION_ENV, withdrawalId: 42, status: 'completed'
  });
  assert.strictEqual(res.sent, true);
  const mail = s.sends[0];
  assert.strictEqual(mail.options.idempotencyKey, 'withdrawal:42:paid');
  assert.match(mail.payload.subject, /Withdrawal completed \(WD-42\)/);
  assert.match(mail.payload.html, /725\.50 USDT/);
  assert.match(mail.payload.html, /WD-42/);
  assert.match(mail.payload.html, /Final status/);
  assert.match(mail.payload.html, /Completed/);
  // The outcome kind is 'paid', NOT 'completed': a template that only treats
  // 'completed' as success would render a real payout as a failure.
  assert.doesNotMatch(mail.payload.subject, /not completed/i);
  assert.doesNotMatch(mail.payload.text, /no funds were sent/i);
});

test('3c. a repeated completion is not sent twice', async function () {
  const s = makeService({ status: 'completed' });
  const input = { userId: 7, environment: PRODUCTION_ENV, withdrawalId: 42, status: 'completed' };
  const first = await s.service.notifyWithdrawalStatus(input);
  const second = await s.service.notifyWithdrawalStatus(input);
  assert.strictEqual(first.sent, true);
  assert.strictEqual(second.sent, false);
  assert.strictEqual(second.reason, 'duplicate');
  assert.strictEqual(s.sends.length, 1);
});

// ===========================================================================
// 4. End to end: approve -> complete -> completion email -> receipt
// ===========================================================================
test('4a. the full lifecycle: approval email, then ONE completion email', async function () {
  const server = await h.boot({ scenario: { withdrawals: [PENDING] } });
  try {
    const approve = await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/approve', { method: 'PUT' });
    assert.strictEqual(approve.status, 200);

    let mails = await h.waitForCapture(server.captureFile, 1);
    assert.ok(mails.length >= 1, 'the approval email is sent');
    assert.match(mails[0].subject, /Withdrawal approved/);

    const complete = await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference: '0xabc123def456' })
    });
    assert.strictEqual(complete.status, 200);
    const body = await complete.json();
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.duplicate, false);
    assert.strictEqual(body.status, 'completed');

    mails = await h.waitForCapture(server.captureFile, 2);
    const completion = mails.find(function (m) { return /Withdrawal completed/.test(m.subject); });
    assert.ok(completion, 'the completion email is sent');
    assert.strictEqual(h.recipientOf(completion), h.BUYER.email, 'the registered address');
    assert.match(completion.html, /725\.50 USDT/);
    assert.match(completion.html, new RegExp('WD-' + PENDING.id));
    assert.match(completion.html, /Completed/);
    assert.strictEqual(completion.idempotencyKey, 'withdrawal:' + PENDING.id + ':paid');
  } finally {
    await server.stop();
  }
});

test('4b. no completion email exists before the payout is recorded', async function () {
  const server = await h.boot({ scenario: { withdrawals: [PENDING] } });
  try {
    const approve = await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/approve', { method: 'PUT' });
    assert.strictEqual(approve.status, 200);
    await h.waitForCapture(server.captureFile, 1);
    await h.sleep(800);
    const mails = h.readCapture(server.captureFile);
    assert.strictEqual(mails.filter(function (m) { return /Withdrawal completed/.test(m.subject); }).length, 0,
      'approval alone never claims the payout completed');
  } finally {
    await server.stop();
  }
});

test('4c. a repeated completion is idempotent at the API and sends no second email', async function () {
  const server = await h.boot({ scenario: { withdrawals: [PENDING] } });
  try {
    await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/approve', { method: 'PUT' });
    await h.waitForCapture(server.captureFile, 1);

    const payload = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: '0xdeadbeef01' }) };
    const first = await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/complete', payload);
    assert.strictEqual(first.status, 200);
    await h.waitForCapture(server.captureFile, 2);

    const second = await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/complete', payload);
    assert.strictEqual(second.status, 200);
    assert.strictEqual((await second.json()).duplicate, true);
    await h.sleep(900);

    const mails = h.readCapture(server.captureFile);
    assert.strictEqual(mails.filter(function (m) { return /Withdrawal completed/.test(m.subject); }).length, 1,
      'exactly one completion email');

    const third = await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/complete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: '0xdifferenthash' })
    });
    assert.strictEqual(third.status, 409);
    assert.strictEqual((await third.json()).code, 'WITHDRAWAL_ALREADY_COMPLETED');
  } finally {
    await server.stop();
  }
});

test('4d. the completion goes to the CURRENT registered address', async function () {
  const server = await h.boot({
    scenario: {
      withdrawals: [PENDING],
      users: [
        Object.assign({}, h.BUYER, { email: 'moved@example.test' }),
        h.ADMIN,
        h.OWNER
      ]
    }
  });
  try {
    await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/approve', { method: 'PUT' });
    await h.waitForCapture(server.captureFile, 1);
    await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/complete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: '0xchange0001' })
    });
    const mails = await h.waitForCapture(server.captureFile, 2);
    const completion = mails.find(function (m) { return /Withdrawal completed/.test(m.subject); });
    assert.ok(completion);
    assert.strictEqual(h.recipientOf(completion), 'moved@example.test');
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 5. Guards and refusals
// ===========================================================================
test('5a. a pending withdrawal cannot be marked paid directly', async function () {
  const server = await h.boot({ scenario: { withdrawals: [PENDING] } });
  try {
    const res = await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/complete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: '0xattempt01' })
    });
    assert.strictEqual(res.status, 409);
    assert.strictEqual((await res.json()).code, 'WITHDRAWAL_NOT_APPROVED');
  } finally {
    await server.stop();
  }
});

test('5b. a rejected withdrawal can never complete, and a short reference is refused', async function () {
  const rejected = Object.assign({}, PENDING, { id: 9402, status: 'rejected' });
  const server = await h.boot({ scenario: { withdrawals: [rejected] } });
  try {
    const short = await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + rejected.id + '/complete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: 'abc' })
    });
    assert.strictEqual(short.status, 400);
    assert.strictEqual((await short.json()).code, 'PAYOUT_REFERENCE_REQUIRED');

    const res = await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + rejected.id + '/complete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: '0xrejected01' })
    });
    assert.strictEqual(res.status, 409);
    assert.strictEqual((await res.json()).code, 'WITHDRAWAL_ALREADY_REJECTED');
  } finally {
    await server.stop();
  }
});

test('5c. a customer cannot record a payout', async function () {
  const server = await h.boot({ scenario: { withdrawals: [PENDING] } });
  try {
    const res = await h.authFetch(server, h.BUYER, '/api/admin/withdrawals/' + PENDING.id + '/complete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: '0xnope00001' })
    });
    assert.ok(res.status === 403 || res.status === 401, 'admin only, got ' + res.status);
  } finally {
    await server.stop();
  }
});

test('5d. a missing migration answers 503 and claims nothing', async function () {
  const server = await h.boot({ scenario: { withdrawals: [PENDING], completionRpcMissing: true } });
  try {
    await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/approve', { method: 'PUT' });
    await h.waitForCapture(server.captureFile, 1);
    const res = await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/complete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: '0xmissing01' })
    });
    assert.strictEqual(res.status, 503);
    assert.strictEqual((await res.json()).code, 'COMPLETION_ENGINE_UNAVAILABLE');
    await h.sleep(600);
    const mails = h.readCapture(server.captureFile);
    assert.strictEqual(mails.filter(function (m) { return /Withdrawal completed/.test(m.subject); }).length, 0);
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 6. Completion unlocks the shareable receipt
// ===========================================================================
test('6a. a completed payout becomes shareable, and the public page shows the safe fields', async function () {
  const server = await h.boot({ scenario: { withdrawals: [PENDING] } });
  try {
    await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/approve', { method: 'PUT' });
    await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/complete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: '0xreceipt001' })
    });

    const history = await h.authFetch(server, h.BUYER, '/api/withdraw/history');
    assert.strictEqual(history.status, 200);
    const rows = await history.json();
    const row = rows.find(function (r) { return Number(r.id) === PENDING.id; });
    assert.strictEqual(row.status, 'completed');
    assert.strictEqual(row.receiptAvailable, true);

    const mint = await h.authFetch(server, h.BUYER, '/api/withdrawals/' + PENDING.id + '/receipt', { method: 'POST' });
    assert.strictEqual(mint.status, 200);
    const link = await mint.json();
    assert.match(link.url, /\/receipt\/[A-Za-z0-9_-]{32,}$/);

    // The link is built on the public origin (the brand), which is not this test
    // server, so the PAGE is exercised on the server that owns the row.
    const receiptPath = new URL(link.url).pathname;
    assert.match(receiptPath, /^\/receipt\//);
    const page = await fetch(server.base + receiptPath);
    assert.strictEqual(page.status, 200);
    const html = await page.text();
    assert.match(html, /725\.50/);
    assert.match(html, /USDT/);
    assert.match(html, /Completed/);
    assert.match(html, new RegExp(link.reference), 'the public receipt reference is shown');
    assert.strictEqual(html.includes(h.BUYER.email), false, 'never the customer email');
    assert.strictEqual(html.includes(h.ADDRESS), false, 'never the destination address');
  } finally {
    await server.stop();
  }
});

test('6b. another customer cannot mint a receipt for this withdrawal', async function () {
  const server = await h.boot({ scenario: { withdrawals: [PENDING] } });
  try {
    await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/approve', { method: 'PUT' });
    await h.authFetch(server, h.ADMIN, '/api/admin/withdrawals/' + PENDING.id + '/complete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: '0xreceipt002' })
    });
    const res = await h.authFetch(server, h.OWNER, '/api/withdrawals/' + PENDING.id + '/receipt', { method: 'POST' });
    assert.strictEqual(res.status, 404);
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 7. The admin UI offers the action only where it is valid
// ===========================================================================
test('7a. the admin table shows "Mark paid" for approved rows and never for terminals', function () {
  const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(INDEX, /w\.status === 'approved'/, 'approved rows get the action');
  assert.match(INDEX, /completeWithdrawal\(/, 'handler exists');
  const renderer = INDEX.slice(INDEX.indexOf('function renderAdminWithdrawals'), INDEX.indexOf('// ============ ADMIN SUBSCRIPTIONS'));
  assert.match(renderer, /admin\.withdrawal\.markPaid/);
  const pendingBranch = renderer.slice(renderer.indexOf("w.status === 'pending'"));
  assert.strictEqual(pendingBranch.slice(0, 400).includes('completeWithdrawal('), false,
    'a pending row is approved first, never marked paid');
});

test('7b. the customer sees the share controls on the Activity view too', function () {
  const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(INDEX, /id="activityReceiptsSection"/);
  assert.match(INDEX, /RECEIPT_HOSTS/);
  assert.match(INDEX, /shareWithdrawalReceipt\(/);
  assert.match(INDEX, /copyWithdrawalReceiptLink\(/);
  const hook = INDEX.indexOf("if (view === 'activity' && typeof loadWithdrawalReceipts");
  assert.ok(hook > 0, 'the Activity view refreshes the receipts');
});
