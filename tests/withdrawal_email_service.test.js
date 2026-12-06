'use strict';

/**
 * Withdrawal notification service - unit contract.
 *
 * The HTTP suite (tests/sandbox_withdrawal_email.test.js) proves the flow end to
 * end; this file pins the decisions that must hold in ANY caller:
 *   - the recipient is the account's own address and is never rewritten;
 *   - exactly one SUCCESSFUL email per withdrawal, even across retries;
 *   - a provider error (thrown OR resolved as { error }) is never "sent";
 *   - a failure is retried after a backoff, a crashed claim is reclaimed after
 *     its lease, and a delivered claim is never retried;
 *   - nothing here can throw into a withdrawal request;
 *   - the sandbox and production resolve their transport separately.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { readLf } = require('./helpers/text');
const { createStore } = require('./helpers/fake-withdrawal-email-db');
const {
  resolveWithdrawalEmailConfig,
  createWithdrawalEmailService,
  isMissingTableError,
  isMissingRetryColumnError,
  safeErrorReason,
  retryDelayMs,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RETRY_BASE_MS,
  DEFAULT_CLAIM_LEASE_MS,
  SANDBOX_ENV,
  PRODUCTION_ENV
} = require('../services/WithdrawalEmailService');
const {
  buildWithdrawalEmail,
  formatAmount,
  withdrawalReference,
  maskAddress,
  statusLabel
} = require('../services/withdrawalEmails');

const ROOT = path.resolve(__dirname, '..');
const SERVER = readLf(path.join(ROOT, 'server.js'));
const MIGRATION = readLf(path.join(ROOT, 'supabase', 'migrations', '066_withdrawal_email_log.sql'));
const TABLE = 'withdrawal_email_log';

const USER = { id: 7, name: 'Unit Fixture', email: 'unit@example.test' };
const ADDRESS = 'TXyzExampleAddress000000000000000001';
const WITHDRAWAL = {
    id: 321,
    amount: 73.4,
    status: 'pending',
    address: ADDRESS,
    createdAt: '2026-12-05T09:15:00Z'
};
const WITHDRAWAL_ROW = {
    id: 321,
    user_id: USER.id,
    amount: 73.4,
    status: 'pending',
    address: ADDRESS,
    created_at: '2026-12-05T09:15:00Z'
};
const START = '2026-12-05T10:00:00.000Z';

/**
 * @param {object} options
 *  - user / users: recipient fixture
 *  - sandboxWithdrawals: rows the retry path re-reads
 *  - sendError: 'provider' (resolved { error }), 'throw', or absent
 *  - configured: false to simulate a missing API key
 *  - insertError: forced claim-store failure
 *  - userLookupError: forced non-PGRST116 user error
 *  - maxAttempts / retryBaseMs / claimLeaseMs: service knobs
 */
function makeService(options) {
    const opts = options || {};
    const store = createStore({
        users: opts.users || [opts.user || USER],
        sandbox_withdrawals: opts.sandboxWithdrawals || [WITHDRAWAL_ROW],
        withdrawals: opts.withdrawals || [],
        withdrawal_email_log: opts.log || []
    });

    const calls = { sends: [], logs: [] };
    let currentTime = new Date(opts.startTime || START);

    const baseClient = store.client;
    const admin = {
        from: function (name) {
            if (opts.insertError && name === TABLE) {
                return {
                    insert: async function () { return { data: null, error: opts.insertError }; },
                    update: baseClient.from(name).update,
                    select: baseClient.from(name).select
                };
            }
            if (opts.userLookupError && name === 'users') {
                return {
                    select: function () {
                        return {
                            eq: function () {
                                return {
                                    single: async function () { return { data: null, error: opts.userLookupError }; }
                                };
                            }
                        };
                    }
                };
            }
            return baseClient.from(name);
        }
    };

    const logger = {
        log: function (line) { calls.logs.push(line); },
        warn: function (line) { calls.logs.push(line); },
        error: function (line) { calls.logs.push(line); }
    };

    const service = createWithdrawalEmailService({
        admin: admin,
        sendEmail: async function (payload, sendOptions, environment) {
            calls.sends.push({ payload: payload, options: sendOptions, environment: environment });
            if (opts.sendError === 'throw') throw new Error('socket hang up');
            if (opts.sendError === 'provider') {
                return { data: null, error: { statusCode: 500, name: 'internal_server_error', message: 'nope' } };
            }
            return { data: { id: 'mail_1' }, error: null };
        },
        configFor: function (environment) {
            return { configured: opts.configured !== false, from: 'Kalderix <noreply@example.test>', environment: environment };
        },
        logger: logger,
        now: function () { return currentTime; },
        maxAttempts: opts.maxAttempts,
        retryBaseMs: opts.retryBaseMs,
        claimLeaseMs: opts.claimLeaseMs
    });

    return {
        service: service,
        store: store,
        sends: calls.sends,
        logLines: calls.logs,
        advance: function (ms) { currentTime = new Date(currentTime.getTime() + ms); },
        now: function () { return currentTime; }
    };
}

function logRow(handle, id) {
    return handle.store.log('sandbox_withdrawal:' + id);
}

// ===========================================================================
// 1. Transport configuration: real credentials, separated per environment
// ===========================================================================
test('1a. production reads only the platform credentials', function () {
    const cfg = resolveWithdrawalEmailConfig({
        RESEND_API_KEY: 're_platform',
        EMAIL_FROM: 'Kalderix <noreply@example.test>',
        SANDBOX_RESEND_API_KEY: 're_sandbox',
        SANDBOX_EMAIL_FROM: 'Sandbox <sandbox@example.test>'
    }, PRODUCTION_ENV);
    assert.strictEqual(cfg.apiKey, 're_platform');
    assert.match(cfg.from, /Kalderix <noreply@example\.test>/);
    assert.strictEqual(cfg.sandboxCredentials, false);
});

test('1b. the sandbox prefers its own credentials and never simulates', function () {
    const cfg = resolveWithdrawalEmailConfig({
        RESEND_API_KEY: 're_platform',
        EMAIL_FROM: 'Kalderix <noreply@example.test>',
        SANDBOX_RESEND_API_KEY: 're_sandbox',
        SANDBOX_EMAIL_FROM: 'Kalderix Sandbox <sandbox@example.test>'
    }, SANDBOX_ENV);
    assert.strictEqual(cfg.apiKey, 're_sandbox');
    assert.match(cfg.from, /Kalderix Sandbox <sandbox@example\.test>/);
    assert.strictEqual(cfg.sandboxCredentials, true);
});

test('1c. the sandbox falls back to the platform pair (real delivery, no test mode)', function () {
    const cfg = resolveWithdrawalEmailConfig({
        RESEND_API_KEY: 're_platform',
        EMAIL_FROM: 'Kalderix <noreply@example.test>'
    }, SANDBOX_ENV);
    assert.strictEqual(cfg.apiKey, 're_platform');
    assert.strictEqual(cfg.configured, true);
    assert.strictEqual(cfg.sandboxCredentials, false);
});

test('1d. no key means not configured (the caller then skips, never pretends)', function () {
    const cfg = resolveWithdrawalEmailConfig({}, SANDBOX_ENV);
    assert.strictEqual(cfg.configured, false);
    assert.strictEqual(cfg.apiKey, '');
});

test('1e. the sender display name follows the brand even when EMAIL_FROM is stale', function () {
    const cfg = resolveWithdrawalEmailConfig({ RESEND_API_KEY: 'k', EMAIL_FROM: 'Arbitrix AI <noreply@example.test>' }, PRODUCTION_ENV);
    assert.match(cfg.from, /^Kalderix </);
});

// ===========================================================================
// 2. Template
// ===========================================================================
test('2a. amounts, references and statuses use the real record values', function () {
    assert.strictEqual(formatAmount(50), '50.00');
    assert.strictEqual(formatAmount('12.345'), '12.35');
    assert.strictEqual(formatAmount(null), '0.00');
    assert.strictEqual(withdrawalReference(321), 'WD-321');
    assert.strictEqual(withdrawalReference(null), 'WD');
    assert.strictEqual(statusLabel('pending'), 'Pending review');
    assert.strictEqual(statusLabel('processing'), 'Processing');
    assert.strictEqual(statusLabel('completed'), 'Completed');
    assert.strictEqual(statusLabel('rejected'), 'Rejected');
    assert.strictEqual(statusLabel('made-up'), 'Pending review');
});

test('2b. the timestamp is WAT (Africa/Lagos) and deterministic', function () {
    const { formatDisplayDateTime } = require('../services/KxTime');
    const formatUtcDateTime = (v) => formatDisplayDateTime(v) || 'Not available';
    // The ONE customer-facing clock: UTC in the database, West Africa Time on every
    // surface (email, History, receipt page, PDF). 14:07:04Z prints as 3:07:04 PM.
    assert.strictEqual(formatUtcDateTime('2026-12-05T09:15:00Z'), '05 Dec 2026, 10:15:00 AM WAT');
    assert.strictEqual(formatUtcDateTime('2026-12-06T14:07:04.751Z'), '06 Dec 2026, 3:07:04 PM WAT');
    assert.strictEqual(formatUtcDateTime('2026-12-06T23:30:00Z'), '07 Dec 2026, 12:30:00 AM WAT',
        'the date rolls over with the zone, not with UTC');
    assert.strictEqual(formatUtcDateTime('invalid'), 'Not available');
});

test('2c. the wallet address is masked and escaped', function () {
    assert.strictEqual(maskAddress('TXyzExampleAddress000000000000000001'), 'TXyzEx...0001');
    assert.strictEqual(maskAddress('short'), 'short');
    assert.strictEqual(maskAddress(''), 'Not provided');
    const mail = buildWithdrawalEmail(Object.assign({}, WITHDRAWAL, { address: 'TX<script>x</script>123456' }));
    assert.ok(!/<script>x/.test(mail.html));
    assert.match(mail.html, /&lt;scr/);
});

test('2d. the email carries every required detail and the brand', function () {
    const mail = buildWithdrawalEmail(Object.assign({ userName: 'Unit <b>User</b>' }, WITHDRAWAL));
    assert.match(mail.subject, /^Withdrawal request received \(WD-321\) - Kalderix$/);
    assert.match(mail.html, /73\.40 USDT/);
    assert.match(mail.html, /WD-321/);
    assert.match(mail.html, /Pending review/);
    assert.match(mail.html, /05 Dec 2026, 10:15:00 AM WAT/);
    assert.match(mail.html, /USDT \(TRC20\)/);
    assert.match(mail.html, /TXyzEx\.\.\.0001/);
    // The greeting is neutral by design: the account's display name is never printed
    // (a sandbox account is called "Marketing Demo"), so it cannot be escaped - it
    // is simply absent.
    assert.match(mail.html, /Dear Kalderix User,/, 'the neutral greeting');
    assert.ok(!/Unit/.test(mail.html), 'the display name is not printed at all');
    assert.ok(!/Unit/.test(mail.text), 'and not in the plain-text part either');
    assert.match(mail.text, /Amount: 73\.40 USDT/);
    assert.match(mail.text, /Reference: WD-321/);
});

test('2e. the template claims no processing time and no guaranteed outcome', function () {
    const mail = buildWithdrawalEmail(WITHDRAWAL);
    assert.ok(!/guarantee|guaranteed/i.test(mail.text));
    assert.ok(!/\bminutes\b/i.test(mail.text));
});

// ===========================================================================
// 3. First attempt
// ===========================================================================
test('3a. sends once to the account owner, with the claim key as idempotency key', async function () {
    const h = makeService({});
    const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    assert.deepStrictEqual(result, { sent: true, reason: null });
    assert.strictEqual(h.sends.length, 1);
    assert.strictEqual(h.sends[0].payload.to, USER.email);
    assert.strictEqual(h.sends[0].payload.from, 'Kalderix <noreply@example.test>');
    assert.deepStrictEqual(h.sends[0].options, { idempotencyKey: 'sandbox_withdrawal:321' });
    assert.strictEqual(h.sends[0].environment, SANDBOX_ENV);

    const row = logRow(h, 321);
    assert.strictEqual(row.environment, 'MARKETING_SANDBOX');
    assert.strictEqual(row.attempts, 1);
    assert.strictEqual(row.status, 'sent');
    assert.strictEqual(row.next_attempt_at, null);
});

test('3b. production uses its own scope so the same id cannot collide', async function () {
    const h = makeService({ sandboxWithdrawals: [], withdrawals: [{ id: 321, amount: 73.4, status: 'pending', address: ADDRESS, created_at: START }] });
    await h.service.notifyWithdrawal({ userId: USER.id, environment: PRODUCTION_ENV, withdrawal: WITHDRAWAL });
    assert.ok(h.store.log('withdrawal:321'), 'production claim key');
    assert.strictEqual(h.sends[0].environment, PRODUCTION_ENV);
});

test('3c. an existing claim means no second email', async function () {
    const h = makeService({
        log: [{ event_key: 'sandbox_withdrawal:321', user_id: USER.id, environment: 'MARKETING_SANDBOX', withdrawal_id: 321, status: 'sent', attempts: 1 }]
    });
    const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    assert.deepStrictEqual(result, { sent: false, reason: 'duplicate' });
    assert.strictEqual(h.sends.length, 0);
});

test('3d. a provider error resolved as { error } is never treated as sent', async function () {
    const h = makeService({ sendError: 'provider' });
    const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    assert.deepStrictEqual(result, { sent: false, reason: 'send-failed' });
    const row = logRow(h, 321);
    assert.strictEqual(row.status, 'failed');
    assert.match(String(row.reason), /internal_server_error:500/);
    assert.ok(row.next_attempt_at, 'a retry is scheduled');
    assert.match(h.logLines.join('\n'), /withdrawal_email_retry_scheduled/);
});

test('3e. a thrown send is contained and recorded', async function () {
    const h = makeService({ sendError: 'throw' });
    const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    assert.deepStrictEqual(result, { sent: false, reason: 'send-failed' });
    assert.strictEqual(logRow(h, 321).status, 'failed');
});

test('3f. the claim table being missing degrades to the provider key, once logged', async function () {
    const h = makeService({ insertError: { code: 'PGRST205', message: "Could not find the table 'public.withdrawal_email_log'" } });
    const first = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    const second = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: Object.assign({}, WITHDRAWAL, { id: 322 }) });
    assert.deepStrictEqual(first, { sent: true, reason: null });
    assert.deepStrictEqual(second, { sent: true, reason: null });
    assert.strictEqual(h.sends.length, 2);
    const warnings = h.logLines.filter(function (line) { return /claim store unavailable/.test(line); });
    assert.strictEqual(warnings.length, 1, 'the degradation is logged once per process');
});

test('3g. a transient claim-store error still delivers (the provider key protects)', async function () {
    const h = makeService({ insertError: { code: '08006', message: 'connection failure' } });
    const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    assert.deepStrictEqual(result, { sent: true, reason: null });
    assert.match(h.logLines.join('\n'), /claim store error/);
});

test('3h. an account without an email sends nothing', async function () {
    const h = makeService({ user: { id: USER.id, name: 'No Mail', email: '' } });
    const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    assert.deepStrictEqual(result, { sent: false, reason: 'no-recipient' });
    assert.strictEqual(h.sends.length, 0);
    assert.strictEqual(logRow(h, 321).status, 'skipped');
});

test('3i. a transient user-lookup failure is retryable, not a silent skip', async function () {
    const h = makeService({ userLookupError: { code: '08006', message: 'connection failure' } });
    const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    assert.deepStrictEqual(result, { sent: false, reason: 'send-failed' });
    const row = logRow(h, 321);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.reason, 'lookup-failed');
    assert.ok(row.next_attempt_at);
});

test('3j. no API key means skip, never a console-only "sent"', async function () {
    const h = makeService({ configured: false });
    const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    assert.deepStrictEqual(result, { sent: false, reason: 'not-configured' });
    assert.strictEqual(h.sends.length, 0);
    assert.strictEqual(logRow(h, 321).status, 'skipped');
});

test('3k. a withdrawal without an id is never emailed', async function () {
    const h = makeService({});
    const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: { amount: 10 } });
    assert.deepStrictEqual(result, { sent: false, reason: 'no-reference' });
    assert.strictEqual(h.sends.length, 0);
    assert.strictEqual(h.store.rows(TABLE).length, 0);
});

test('3l. no log line contains the recipient address or the wallet address', async function () {
    const h = makeService({ sendError: 'provider' });
    await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    const joined = h.logLines.join('\n');
    assert.ok(!joined.includes(USER.email));
    assert.ok(!joined.includes(ADDRESS));
});

test('3m. the caller is never broken by a store that throws synchronously', async function () {
    const admin = {
        from: function () {
            return {
                insert: function () { throw new Error('exploded'); },
                select: function () { throw new Error('exploded'); }
            };
        }
    };
    const service = createWithdrawalEmailService({
        admin: admin,
        sendEmail: async function () { return { data: { id: 'x' }, error: null }; },
        configFor: function () { return { configured: true, from: 'Kalderix <noreply@example.test>' }; },
        logger: { log: function () {}, warn: function () {}, error: function () {} }
    });
    const result = await service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    assert.strictEqual(result.sent, false);
    // A broken store is a RETRYABLE condition now (it used to be reported as a
    // silent skip, which could lose the notification for good).
    assert.strictEqual(result.reason, 'send-failed');
});

// ===========================================================================
// 4. Retry: provider failure -> backoff -> success
// ===========================================================================
test('4a. a failed send schedules a retry at the documented backoff', async function () {
    const h = makeService({ sendError: 'provider' });
    await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    const row = logRow(h, 321);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.attempts, 1);
    assert.strictEqual(row.next_attempt_at, new Date(new Date(START).getTime() + DEFAULT_RETRY_BASE_MS).toISOString());
    assert.match(h.logLines.join('\n'), /"retryInMs":60000/);
});

test('4b. the sweeper does nothing before the backoff elapses', async function () {
    const h = makeService({ sendError: 'provider' });
    await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    const pass = await h.service.retryDue();
    assert.deepStrictEqual(pass, { scanned: 0, attempted: 0, sent: 0, failed: 0, timedOut: 0, skipped: 0 });
    assert.strictEqual(h.sends.length, 1, 'only the first attempt happened');
});

test('4c. after the backoff the same withdrawal is retried and succeeds', async function () {
    let failing = true;
    const h = makeService({});
    // First attempt fails, the retry succeeds.
    h.service = createWithdrawalEmailService({
        admin: h.store.client,
        sendEmail: async function (payload, options, environment) {
            h.sends.push({ payload: payload, options: options, environment: environment });
            if (failing) return { data: null, error: { statusCode: 503, name: 'service_unavailable', message: 'try later' } };
            return { data: { id: 'mail_2' }, error: null };
        },
        configFor: function () { return { configured: true, from: 'Kalderix <noreply@example.test>' }; },
        logger: { log: function (l) { h.logLines.push(l); }, warn: function (l) { h.logLines.push(l); }, error: function (l) { h.logLines.push(l); } },
        now: function () { return h.now(); },
        maxAttempts: 5,
        retryBaseMs: 1000
    });

    const first = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    assert.deepStrictEqual(first, { sent: false, reason: 'send-failed' });

    h.advance(1001);
    failing = false;
    const pass = await h.service.retryDue();
    assert.strictEqual(pass.attempted, 1);
    assert.strictEqual(pass.sent, 1);
    assert.strictEqual(h.sends.length, 2);

    const row = logRow(h, 321);
    assert.strictEqual(row.status, 'sent');
    assert.strictEqual(row.attempts, 2);
    assert.strictEqual(row.next_attempt_at, null);
    assert.strictEqual(h.sends[1].options.idempotencyKey, h.sends[0].options.idempotencyKey,
        'the retry reuses the same provider idempotency key');

    // And it is never retried again.
    h.advance(10 * 60 * 1000);
    const after = await h.service.retryDue();
    assert.strictEqual(after.attempted, 0);
    assert.strictEqual(h.sends.length, 2);
});

test('4d. the backoff doubles after each failure and stops at the attempt cap', async function () {
    const h = makeService({ sendError: 'provider', maxAttempts: 3, retryBaseMs: 1000 });
    await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    assert.strictEqual(logRow(h, 321).next_attempt_at, new Date(new Date(START).getTime() + 1000).toISOString());

    h.advance(1001);
    await h.service.retryDue();                       // attempt 2 fails
    assert.strictEqual(logRow(h, 321).attempts, 2);
    assert.strictEqual(logRow(h, 321).next_attempt_at, new Date(new Date(START).getTime() + 1001 + 2000).toISOString());

    h.advance(2001);
    await h.service.retryDue();                       // attempt 3 fails -> terminal
    const row = logRow(h, 321);
    assert.strictEqual(row.attempts, 3);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.next_attempt_at, null, 'no further retry is scheduled');
    assert.match(h.logLines.join('\n'), /withdrawal_email_abandoned/);

    h.advance(60 * 60 * 1000);
    const after = await h.service.retryDue();
    assert.strictEqual(after.attempted, 0);
    assert.strictEqual(h.sends.length, 3);
});

test('4e. a delivered notification is never retried, even with a stale schedule', async function () {
    const h = makeService({
        log: [{
            event_key: 'sandbox_withdrawal:321', user_id: USER.id, environment: 'MARKETING_SANDBOX',
            withdrawal_id: 321, status: 'sent', attempts: 1, updated_at: '2026-01-01T00:00:00.000Z',
            next_attempt_at: '2026-01-01T00:00:01.000Z'
        }]
    });
    h.advance(60 * 60 * 1000);
    const pass = await h.service.retryDue();
    assert.strictEqual(pass.attempted, 0);
    assert.strictEqual(h.sends.length, 0);
});

// ===========================================================================
// 5. Retry: abandoned claims (crash recovery)
// ===========================================================================
test('5a. a claim abandoned past the lease is reclaimed and delivered', async function () {
    const h = makeService({
        log: [{
            event_key: 'sandbox_withdrawal:321', user_id: USER.id, environment: 'MARKETING_SANDBOX',
            withdrawal_id: 321, status: 'claimed', attempts: 1,
            updated_at: new Date(new Date(START).getTime() - DEFAULT_CLAIM_LEASE_MS - 1000).toISOString()
        }]
    });
    const pass = await h.service.retryDue();
    assert.strictEqual(pass.attempted, 1);
    assert.strictEqual(pass.sent, 1);
    assert.strictEqual(h.sends.length, 1);
    const row = logRow(h, 321);
    assert.strictEqual(row.status, 'sent');
    assert.strictEqual(row.attempts, 2, 'the reclaimed send counted as an attempt');
});

test('5b. a claim still inside its lease is left alone', async function () {
    const h = makeService({
        log: [{
            event_key: 'sandbox_withdrawal:321', user_id: USER.id, environment: 'MARKETING_SANDBOX',
            withdrawal_id: 321, status: 'claimed', attempts: 1,
            updated_at: new Date(new Date(START).getTime() - 60 * 1000).toISOString()
        }]
    });
    const pass = await h.service.retryDue();
    assert.strictEqual(pass.scanned, 0);
    assert.strictEqual(h.sends.length, 0);
});

test('5c. two concurrent sweeps send at most one email', async function () {
    const h = makeService({
        log: [{
            event_key: 'sandbox_withdrawal:321', user_id: USER.id, environment: 'MARKETING_SANDBOX',
            withdrawal_id: 321, status: 'failed', attempts: 1,
            updated_at: new Date(new Date(START).getTime() - 10 * 60 * 1000).toISOString(),
            next_attempt_at: new Date(new Date(START).getTime() - 1000).toISOString()
        }]
    });
    const [a, b] = await Promise.all([h.service.retryDue(), h.service.retryDue()]);
    assert.strictEqual(a.sent + b.sent, 1, 'exactly one send');
    assert.strictEqual(h.sends.length, 1);
});

// ===========================================================================
// 6. Retry correctness details
// ===========================================================================
test('6a. a retry reports the CURRENT state of the withdrawal record', async function () {
    const h = makeService({
        sandboxWithdrawals: [{
            id: 321, user_id: USER.id, amount: 55, status: 'completed', address: ADDRESS,
            created_at: '2026-12-04T08:00:00.000Z'
        }],
        log: [{
            event_key: 'sandbox_withdrawal:321', user_id: USER.id, environment: 'MARKETING_SANDBOX',
            withdrawal_id: 321, status: 'failed', attempts: 1,
            updated_at: START, next_attempt_at: START
        }]
    });
    await h.service.retryDue();
    assert.strictEqual(h.sends.length, 1);
    assert.match(h.sends[0].payload.html, /55\.00 USDT/);
    assert.match(h.sends[0].payload.html, /Completed/);
    // Sandbox clock: Europe/Amsterdam (08:00Z -> 09:00 winter), no zone label.
    assert.match(h.sends[0].payload.html, /04 Dec 2026, 9:00:00 AM</);
    assert.ok(!/9:00:00 AM (WAT|UTC|CET)/.test(h.sends[0].payload.html));
});

test('6b. a retry whose withdrawal row no longer exists is skipped, not sent', async function () {
    const h = makeService({
        sandboxWithdrawals: [],
        log: [{
            event_key: 'sandbox_withdrawal:321', user_id: USER.id, environment: 'MARKETING_SANDBOX',
            withdrawal_id: 321, status: 'failed', attempts: 1,
            updated_at: START, next_attempt_at: START
        }]
    });
    const pass = await h.service.retryDue();
    assert.strictEqual(h.sends.length, 0);
    assert.strictEqual(pass.failed, 1);
    const row = logRow(h, 321);
    assert.strictEqual(row.status, 'skipped');
    assert.strictEqual(row.reason, 'withdrawal-missing');
});

test('6c. a retry whose send fails again reschedules with a longer delay', async function () {
    const h = makeService({
        sendError: 'provider',
        log: [{
            event_key: 'sandbox_withdrawal:321', user_id: USER.id, environment: 'MARKETING_SANDBOX',
            withdrawal_id: 321, status: 'failed', attempts: 1,
            updated_at: START, next_attempt_at: START
        }]
    });
    await h.service.retryDue();
    const row = logRow(h, 321);
    assert.strictEqual(row.attempts, 2);
    assert.strictEqual(row.status, 'failed');
    assert.strictEqual(row.next_attempt_at, new Date(new Date(START).getTime() + DEFAULT_RETRY_BASE_MS * 2).toISOString());
});

test('6d. retry logging keeps ids and codes only', async function () {
    const h = makeService({ sendError: 'provider' });
    await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
    h.advance(DEFAULT_RETRY_BASE_MS + 1);
    await h.service.retryDue();
    const joined = h.logLines.join('\n');
    assert.ok(!joined.includes(USER.email));
    assert.ok(!joined.includes(ADDRESS));
    assert.match(joined, /withdrawal_email_retry_pass/);
});

// ===========================================================================
// 7. Loop lifecycle
// ===========================================================================
test('7a. the retry loop recovers an abandoned claim and can be stopped', async function () {
    const h = makeService({
        log: [{
            event_key: 'sandbox_withdrawal:321', user_id: USER.id, environment: 'MARKETING_SANDBOX',
            withdrawal_id: 321, status: 'claimed', attempts: 1,
            updated_at: new Date(new Date(START).getTime() - DEFAULT_CLAIM_LEASE_MS - 1000).toISOString()
        }]
    });
    assert.strictEqual(h.service.startRetryLoop({ startDelayMs: 5, intervalMs: 20 }), true);
    assert.strictEqual(h.service.startRetryLoop({ startDelayMs: 5 }), false, 'only one loop');
    const deadline = Date.now() + 3000;
    while (h.sends.length === 0 && Date.now() < deadline) {
        await new Promise(function (r) { setTimeout(r, 20); });
    }
    h.service.stopRetryLoop();
    assert.strictEqual(h.sends.length, 1, 'the boot pass delivered the abandoned claim');
});

// ===========================================================================
// 8. Helpers + wiring + migration
// ===========================================================================
test('8a. missing-table detection and safe error reasons', function () {
    assert.strictEqual(isMissingTableError({ code: '42P01' }), true);
    assert.strictEqual(isMissingTableError({ code: 'PGRST205', message: 'schema cache' }), true);
    assert.strictEqual(isMissingTableError({ code: '23505', message: 'duplicate' }), false);
    assert.strictEqual(isMissingRetryColumnError({ code: '42703', message: 'column attempts does not exist' }), true);
    assert.strictEqual(isMissingRetryColumnError({ code: '23505' }), false);
    assert.strictEqual(safeErrorReason({ name: 'TypeError', statusCode: 429 }), 'TypeError:429');
    assert.strictEqual(safeErrorReason({ name: '<script>', message: 'x' }), 'Error');
});

test('8b. backoff grows and is capped', function () {
    assert.strictEqual(retryDelayMs(1, 1000), 1000);
    assert.strictEqual(retryDelayMs(2, 1000), 2000);
    assert.strictEqual(retryDelayMs(5, 1000), 16000);
    assert.strictEqual(retryDelayMs(10, 1000), 512000, 'attempt 10 is still below the cap');
    assert.strictEqual(retryDelayMs(30, 1000), 6 * 60 * 60 * 1000, 'capped at 6h');
    assert.strictEqual(retryDelayMs(1, undefined), DEFAULT_RETRY_BASE_MS);
});

test('8c. the sandbox handler notifies only after the RPC reported success', function () {
    const start = SERVER.indexOf('async function handleSandboxWithdrawRequest');
    const end = SERVER.indexOf('async function handleSandboxWithdrawHistory');
    const body = SERVER.slice(start, end);
    const guardIndex = body.indexOf("if (!result.success) return res.status(400)");
    const notifyIndex = body.indexOf('withdrawalEmailService.notifyWithdrawal(');
    assert.ok(guardIndex > -1 && notifyIndex > guardIndex, 'a refused withdrawal returns before any notification');
    assert.match(body, /environment: ENV_MARKETING_SANDBOX/);
    assert.ok(!/await withdrawalEmailService\.notifyWithdrawal/.test(body), 'the response never waits on the email');
    assert.match(body, /\.catch\(function \(\) \{/);
});

test('8d. the notification is invoked from exactly one place and the sweeper is started once', function () {
    assert.strictEqual((SERVER.match(/withdrawalEmailService\.notifyWithdrawal\(/g) || []).length, 1);
    assert.strictEqual((SERVER.match(/withdrawalEmailService\.startRetryLoop\(/g) || []).length, 1);
});

test('8e. the recipient is never overridden anywhere in the server', function () {
    assert.ok(!/to:\s*(process\.env|EMAIL_OVERRIDE|TEST_EMAIL)/.test(SERVER));
    assert.ok(!/onboarding@resend\.dev|delivered@resend\.dev/.test(SERVER), 'no Resend test recipients');
});

test('8f. migration 066 stores ids only, guards duplicates and carries retry bookkeeping', function () {
    assert.match(MIGRATION, /event_key TEXT NOT NULL UNIQUE/);
    assert.match(MIGRATION, /ENABLE ROW LEVEL SECURITY/);
    assert.match(MIGRATION, /TO service_role/);
    assert.match(MIGRATION, /REVOKE ALL ON public\.withdrawal_email_log FROM PUBLIC, anon, authenticated/);
    assert.ok(!/\b(email|recipient|address|amount)\s+(TEXT|VARCHAR|DECIMAL|NUMERIC)/i.test(MIGRATION),
        'the audit table must not store customer data');
    assert.match(MIGRATION, /status IN \('claimed', 'sent', 'failed', 'skipped'\)/);
    assert.match(MIGRATION, /attempts INTEGER NOT NULL DEFAULT 0/);
    assert.match(MIGRATION, /last_attempt_at TIMESTAMPTZ/);
    assert.match(MIGRATION, /next_attempt_at TIMESTAMPTZ/);
    assert.match(MIGRATION, /ADD COLUMN IF NOT EXISTS attempts/);
    assert.match(MIGRATION, /ADD COLUMN IF NOT EXISTS next_attempt_at/);
    assert.match(MIGRATION, /idx_withdrawal_email_log_retry/);
});

test('8g. the env documentation covers the sandbox override', function () {
    const env = readLf(path.join(ROOT, '.env.example'));
    assert.match(env, /SANDBOX_RESEND_API_KEY/);
    assert.match(env, /SANDBOX_EMAIL_FROM/);
    assert.match(env, /recipient is[\s\S]{0,60}always the sandbox account's own registered email/i);
});
