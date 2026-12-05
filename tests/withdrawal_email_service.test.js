'use strict';

/**
 * Withdrawal notification service - unit contract.
 *
 * The HTTP suite (tests/sandbox_withdrawal_email.test.js) proves the flow end to
 * end; this file pins the decisions that must hold in ANY caller:
 *   - the recipient is the account's own address and is never rewritten;
 *   - exactly one email per withdrawal, even if everything is retried;
 *   - a provider error (thrown OR resolved as { error }) is never "sent";
 *   - nothing here can throw into a withdrawal request;
 *   - the sandbox and production resolve their transport separately.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { readLf } = require('./helpers/text');
const {
  resolveWithdrawalEmailConfig,
  createWithdrawalEmailService,
  isMissingTableError,
  safeErrorReason,
  SANDBOX_ENV,
  PRODUCTION_ENV
} = require('../services/WithdrawalEmailService');
const {
  buildWithdrawalEmail,
  formatAmount,
  withdrawalReference,
  formatUtcDateTime,
  maskAddress,
  statusLabel
} = require('../services/withdrawalEmails');

const ROOT = path.resolve(__dirname, '..');
const SERVER = readLf(path.join(ROOT, 'server.js'));
const MIGRATION = readLf(path.join(ROOT, 'supabase', 'migrations', '066_withdrawal_email_log.sql'));

const USER = { id: 7, name: 'Unit Fixture', email: 'unit@example.test' };
const WITHDRAWAL = {
  id: 321,
  amount: 73.4,
  status: 'pending',
  address: 'TXyzExampleAddress000000000000000001',
  createdAt: '2026-12-05T09:15:00Z'
};

function makeAdmin(options) {
  const opts = options || {};
  const calls = { inserts: [], updates: [], selects: [] };
  const admin = {
    from: function (table) {
      return {
        insert: function (row) {
          calls.inserts.push({ table: table, row: row });
          if (opts.insertError) return Promise.resolve({ error: opts.insertError });
          return Promise.resolve({ error: null });
        },
        update: function (patch) {
          return {
            eq: function (column, value) {
              calls.updates.push({ table: table, patch: patch, column: column, value: value });
              return Promise.resolve({ error: null });
            }
          };
        },
        select: function () {
          return {
            eq: function () {
              return {
                single: function () {
                  calls.selects.push({ table: table });
                  if (opts.userError) return Promise.resolve({ data: null, error: opts.userError });
                  return Promise.resolve({ data: opts.user === undefined ? USER : opts.user, error: null });
                }
              };
            }
          };
        }
      };
    }
  };
  return { admin: admin, calls: calls };
}

function makeService(options) {
  const opts = options || {};
  const adminBundle = makeAdmin(opts);
  const sends = [];
  const logLines = [];
  const logger = {
    log: function (line) { logLines.push(line); },
    warn: function (line) { logLines.push(line); },
    error: function (line) { logLines.push(line); }
  };
  const service = createWithdrawalEmailService({
    admin: opts.admin === null ? null : adminBundle.admin,
    sendEmail: async function (payload, sendOptions, environment) {
      sends.push({ payload: payload, options: sendOptions, environment: environment });
      if (opts.sendThrows) throw new Error('socket hang up');
      if (opts.providerError) return { data: null, error: opts.providerError };
      return { data: { id: 'mail_1' }, error: null };
    },
    configFor: function (environment) {
      return { configured: opts.configured !== false, from: 'Kalderix <noreply@example.test>', environment: environment };
    },
    logger: logger,
    now: function () { return new Date('2026-12-05T09:15:30Z'); }
  });
  return { service: service, sends: sends, logLines: logLines, calls: adminBundle.calls };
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

test('2b. the timestamp is UTC and deterministic', function () {
  assert.strictEqual(formatUtcDateTime('2026-12-05T09:15:00Z'), '05 Dec 2026 09:15 UTC');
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
  assert.match(mail.html, /05 Dec 2026 09:15 UTC/);
  assert.match(mail.html, /USDT \(TRC20\)/);
  assert.match(mail.html, /TXyzEx\.\.\.0001/);
  assert.match(mail.html, /Unit &lt;b&gt;User&lt;\/b&gt;/, 'the name is escaped');
  assert.match(mail.text, /Amount: 73\.40 USDT/);
  assert.match(mail.text, /Reference: WD-321/);
});

test('2e. the template claims no processing time and no guaranteed outcome', function () {
  const mail = buildWithdrawalEmail(WITHDRAWAL);
  assert.ok(!/guarantee|guaranteed/i.test(mail.text));
  assert.ok(!/\bminutes\b/i.test(mail.text));
});

// ===========================================================================
// 3. Notification behaviour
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
  assert.strictEqual(h.calls.inserts[0].row.event_key, 'sandbox_withdrawal:321');
  assert.strictEqual(h.calls.inserts[0].row.environment, 'MARKETING_SANDBOX');
  assert.strictEqual(h.calls.updates.at(-1).patch.status, 'sent');
});

test('3b. production uses its own scope so the same id cannot collide', async function () {
  const h = makeService({});
  await h.service.notifyWithdrawal({ userId: USER.id, environment: PRODUCTION_ENV, withdrawal: WITHDRAWAL });
  assert.strictEqual(h.calls.inserts[0].row.event_key, 'withdrawal:321');
  assert.strictEqual(h.sends[0].environment, PRODUCTION_ENV);
});

test('3c. an existing claim means no second email', async function () {
  const h = makeService({ insertError: { code: '23505', message: 'duplicate key value' } });
  const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
  assert.deepStrictEqual(result, { sent: false, reason: 'duplicate' });
  assert.strictEqual(h.sends.length, 0);
});

test('3d. a provider error resolved as { error } is never treated as sent', async function () {
  const h = makeService({ providerError: { statusCode: 500, name: 'internal_server_error', message: 'nope' } });
  const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
  assert.deepStrictEqual(result, { sent: false, reason: 'send-failed' });
  assert.strictEqual(h.calls.updates.at(-1).patch.status, 'failed');
  assert.match(String(h.calls.updates.at(-1).patch.reason), /internal_server_error:500/);
});

test('3e. a thrown send is contained and recorded', async function () {
  const h = makeService({ sendThrows: true });
  const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
  assert.deepStrictEqual(result, { sent: false, reason: 'send-failed' });
  assert.strictEqual(h.calls.updates.at(-1).patch.status, 'failed');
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
});

test('3i. a failed user lookup sends nothing and does not throw', async function () {
  const h = makeService({ userError: { message: 'boom' } });
  const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
  assert.deepStrictEqual(result, { sent: false, reason: 'no-recipient' });
  assert.strictEqual(h.sends.length, 0);
});

test('3j. no API key means skip, never a console-only "sent"', async function () {
  const h = makeService({ configured: false });
  const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
  assert.deepStrictEqual(result, { sent: false, reason: 'not-configured' });
  assert.strictEqual(h.sends.length, 0);
  assert.strictEqual(h.calls.updates.at(-1).patch.status, 'skipped');
});

test('3k. a withdrawal without an id is never emailed', async function () {
  const h = makeService({});
  const result = await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: { amount: 10 } });
  assert.deepStrictEqual(result, { sent: false, reason: 'no-reference' });
  assert.strictEqual(h.sends.length, 0);
  assert.strictEqual(h.calls.inserts.length, 0);
});

test('3l. no log line contains the recipient address or the wallet address', async function () {
  const h = makeService({ providerError: { statusCode: 500, name: 'internal_server_error', message: 'x' } });
  await h.service.notifyWithdrawal({ userId: USER.id, environment: SANDBOX_ENV, withdrawal: WITHDRAWAL });
  const joined = h.logLines.join('\n');
  assert.ok(!joined.includes(USER.email));
  assert.ok(!joined.includes(WITHDRAWAL.address));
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
  assert.strictEqual(result.reason, 'no-recipient');
});

// ===========================================================================
// 4. Helpers + wiring + migration
// ===========================================================================
test('4a. missing-table detection and safe error reasons', function () {
  assert.strictEqual(isMissingTableError({ code: '42P01' }), true);
  assert.strictEqual(isMissingTableError({ code: 'PGRST205', message: 'schema cache' }), true);
  assert.strictEqual(isMissingTableError({ code: '23505', message: 'duplicate' }), false);
  assert.strictEqual(safeErrorReason({ name: 'TypeError', statusCode: 429 }), 'TypeError:429');
  assert.strictEqual(safeErrorReason({ name: '<script>', message: 'x' }), 'Error');
});

test('4b. the sandbox handler notifies only after the RPC reported success', function () {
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

test('4c. the notification is invoked from exactly one place', function () {
  const count = (SERVER.match(/withdrawalEmailService\.notifyWithdrawal\(/g) || []).length;
  assert.strictEqual(count, 1, 'no duplicate call sites');
});

test('4d. the recipient is never overridden anywhere in the server', function () {
  assert.ok(!/to:\s*(process\.env|EMAIL_OVERRIDE|TEST_EMAIL)/.test(SERVER));
  assert.ok(!/onboarding@resend\.dev|delivered@resend\.dev/.test(SERVER), 'no Resend test recipients');
});

test('4e. migration 066 stores ids only and guards duplicates', function () {
  assert.match(MIGRATION, /event_key TEXT NOT NULL UNIQUE/);
  assert.match(MIGRATION, /ENABLE ROW LEVEL SECURITY/);
  assert.match(MIGRATION, /TO service_role/);
  assert.match(MIGRATION, /REVOKE ALL ON public\.withdrawal_email_log FROM PUBLIC, anon, authenticated/);
  assert.ok(!/\b(email|recipient|address|amount)\s+(TEXT|VARCHAR|DECIMAL|NUMERIC)/i.test(MIGRATION),
    'the audit table must not store customer data');
  assert.match(MIGRATION, /status IN \('claimed', 'sent', 'failed', 'skipped'\)/);
});

test('4f. the env documentation covers the sandbox override', function () {
  const env = readLf(path.join(ROOT, '.env.example'));
  assert.match(env, /SANDBOX_RESEND_API_KEY/);
  assert.match(env, /SANDBOX_EMAIL_FROM/);
  assert.match(env, /recipient is[\s\S]{0,60}always the sandbox account's own registered email/i);
});
