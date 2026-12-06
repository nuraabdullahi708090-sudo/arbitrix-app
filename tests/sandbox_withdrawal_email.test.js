'use strict';

/**
 * Sandbox withdrawal notification email - end-to-end regression tests.
 *
 * The REAL server boots (spawned child) and the REAL Resend SDK is used; only
 * the network is replaced by tests/helpers/fake-sandbox-email.js, which models
 * the PostgREST tables the flow touches and captures every Resend request.
 *
 * What is pinned here:
 *   - a successfully created withdrawal emails the account's OWN registered
 *     address, with the real amount/reference/status;
 *   - a rejected creation (insufficient balance) sends nothing;
 *   - a Resend failure never alters the withdrawal or the balance;
 *   - a withdrawal that was already notified is not notified again;
 *   - the sandbox uses REAL delivery configuration (no test recipient, no
 *     simulated address) and can be separated with SANDBOX_* credentials;
 *   - the API key and the customer's email address never reach the logs.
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

const ROOT = path.resolve(__dirname, '..');
const PRELOAD = path.join(__dirname, 'helpers', 'fake-sandbox-email.js');
const JWT_SECRET = 'sandbox-withdrawal-email-secret';

const OWNER = { id: 4242, name: 'Sandbox Owner', email: 'owner@example.test', is_admin: 0, environment: 'MARKETING_SANDBOX' };
const OTHER = { id: 4343, name: 'Other Sandbox', email: 'other@example.test', is_admin: 0, environment: 'MARKETING_SANDBOX' };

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

function recipientOf(mail) {
  return Array.isArray(mail.to) ? mail.to[0] : mail.to;
}

function readCapture(file) {
  try {
    return fs.readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(function (line) { return JSON.parse(line); });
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

/**
 * Boot the real server against the offline substitute.
 * @param {object} options { scenario, env }
 */
async function boot(options) {
  const opts = options || {};
  const port = await freePort();
  const stamp = process.pid + '-' + port;
  const scenarioFile = path.join(os.tmpdir(), 'sandbox-email-scenario-' + stamp + '.json');
  const captureFile = path.join(os.tmpdir(), 'sandbox-email-capture-' + stamp + '.jsonl');
  const scenario = Object.assign({
    users: [OWNER, OTHER],
    sandbox_wallets: [{ user_id: OWNER.id, balance: 500 }, { user_id: OTHER.id, balance: 500 }]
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
      SUPABASE_ANON_KEY: 'sandbox-email-anon',
      SUPABASE_SERVICE_KEY: 'sandbox-email-service',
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

  return { base: base, child: child, captureFile: captureFile, output: function () { return output; }, stop: stop };
}

async function withdraw(server, user, body) {
  return fetch(server.base + '/api/withdraw/request', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + tokenFor(user)
    },
    body: JSON.stringify(body)
  });
}

// ===========================================================================
// 1. A successful sandbox withdrawal emails the account owner
// ===========================================================================
test('1. a created sandbox withdrawal emails the registered address with the real details', async function () {
  const server = await boot({});
  try {
    const res = await withdraw(server, OWNER, { amount: 125.5, address: 'TXyzExampleAddress000000000000000001' });
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.ok(body.id > 0, 'the withdrawal id is returned');
    assert.strictEqual(body.status, 'pending');

    const emails = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(emails.length, 1, 'exactly one email for one withdrawal');
    const mail = emails[0];

    assert.strictEqual(recipientOf(mail), OWNER.email, 'the owner of the account receives it');
    assert.match(mail.from, /Kalderix/, 'branded sender name');
    assert.match(mail.from, /noreply@example\.test/, 'configured sender address');
    assert.match(mail.subject, new RegExp('WD-' + body.id), 'reference in the subject');
    assert.match(mail.subject, /Kalderix/);

    assert.match(mail.html, /125\.50 USDT/, 'the real amount');
    assert.match(mail.html, new RegExp('WD-' + body.id), 'the real reference');
    assert.match(mail.html, /Pending review/, 'the real status');
    // MARKETING_SANDBOX prints Europe/Amsterdam with NO zone label (management
    // decision): the sandbox customer UI must not name a timezone.
    assert.match(mail.html, /\d{2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2}:\d{2} [AP]M</,
        'the single customer-facing clock (Europe/Amsterdam, unlabelled)');
    assert.ok(!/WAT|UTC|CET/.test(/Requested at<\/td>[\s\S]{0,260}/.exec(mail.html)[0]),
        'no zone label in the sandbox email');
    assert.match(mail.html, /TXyzEx/, 'masked destination wallet');
    assert.match(mail.text, /125\.50 USDT/);
    assert.strictEqual(mail.idempotencyKey, 'sandbox_withdrawal:' + body.id, 'claim key doubles as the Resend idempotency key');
    assert.strictEqual(mail.outcome, 'ok');
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 2. A failed creation sends nothing
// ===========================================================================
test('2. a withdrawal that is refused sends no email', async function () {
  const server = await boot({});
  try {
    const res = await withdraw(server, OWNER, { amount: 9000, address: 'TXyzExampleAddress000000000000000001' });
    assert.strictEqual(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /Insufficient balance/);

    await sleep(1200);
    assert.deepStrictEqual(readCapture(server.captureFile), [], 'no email for a refusal');
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 3. A Resend failure cannot corrupt the withdrawal
// ===========================================================================
test('3. a Resend failure leaves the withdrawal and the balance intact', async function () {
  const server = await boot({ scenario: { resend: 'fail' } });
  try {
    const res = await withdraw(server, OWNER, { amount: 100, address: 'TXyzExampleAddress000000000000000001' });
    assert.strictEqual(res.status, 200, 'the withdrawal still succeeds');
    const body = await res.json();
    assert.strictEqual(body.newBalance, 400, 'the balance was debited exactly once');

    const attempts = await waitForCapture(server.captureFile, 1);
    assert.ok(attempts.length >= 1, 'the send was attempted');
    assert.ok(attempts.every(function (row) { return row.outcome === 'fail'; }));

    // The withdrawal is persisted and still pending; the balance is not restored.
    const history = await fetch(server.base + '/api/withdraw/history', {
      headers: { Authorization: 'Bearer ' + tokenFor(OWNER) }
    });
    assert.strictEqual(history.status, 200);
    const rows = await history.json();
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(Number(rows[0].amount), 100);
    assert.strictEqual(rows[0].status, 'pending');

    // A provider failure is no longer terminal: it is logged with a safe reason
    // and a retry is scheduled (the sweeper reuses the same idempotency key).
    assert.match(server.output(), /withdrawal_email_retry_scheduled/, 'the failure is logged');
    assert.match(server.output(), /"reason":"[A-Za-z_]+:[0-9]+"/, 'with a safe reason code');
    assert.match(server.output(), /"retryInMs":60000/, 'and the backoff');
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 4. Duplicate notification for the same withdrawal
// ===========================================================================
test('4. a withdrawal that was already notified is never emailed twice', async function () {
  // The claim row exists for withdrawal id 1, which is the id this request will get.
  const server = await boot({
    scenario: {
      withdrawal_email_log: [{
        id: 1,
        event_key: 'sandbox_withdrawal:1',
        user_id: OWNER.id,
        environment: 'MARKETING_SANDBOX',
        withdrawal_id: 1,
        status: 'sent'
      }]
    }
  });
  try {
    const res = await withdraw(server, OWNER, { amount: 50, address: 'TXyzExampleAddress000000000000000001' });
    assert.strictEqual(res.status, 200, 'the withdrawal itself still succeeds');
    const body = await res.json();
    assert.strictEqual(body.id, 1);

    await sleep(1200);
    assert.deepStrictEqual(readCapture(server.captureFile), [], 'the duplicate notification is suppressed');
    assert.match(server.output(), /withdrawal_email_duplicate/);
  } finally {
    await server.stop();
  }
});

test('4b. without the claim table the email still sends, keyed for provider dedupe', async function () {
  const server = await boot({ scenario: { emailLogTable: 'missing' } });
  try {
    const res = await withdraw(server, OWNER, { amount: 75, address: 'TXyzExampleAddress000000000000000001' });
    assert.strictEqual(res.status, 200);
    const body = await res.json();

    const emails = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(emails.length, 1);
    assert.strictEqual(emails[0].idempotencyKey, 'sandbox_withdrawal:' + body.id);
    // The warning is written on the server's stderr AFTER the provider call
    // returns, so reading the buffer once races the capture file under load.
    // Poll it (bounded) instead of asserting on a single sample - the intent is
    // unchanged: the outage must be reported.
    let output = server.output();
    const logDeadline = Date.now() + 3000;
    while (!/claim store unavailable/.test(output) && Date.now() < logDeadline) {
      await new Promise(function (resolve) { setTimeout(resolve, 50); });
      output = server.output();
    }
    assert.match(output, /claim store unavailable/);
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 5. Real delivery configuration, and separation from production
// ===========================================================================
test('5. the sandbox sends from the real configured transport, never a test recipient', async function () {
  const server = await boot({});
  try {
    const res = await withdraw(server, OWNER, { amount: 60, address: 'TXyzExampleAddress000000000000000001' });
    assert.strictEqual(res.status, 200);
    const emails = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(emails.length, 1);

    assert.strictEqual(recipientOf(emails[0]), OWNER.email);
    assert.ok(!/resend\.dev/i.test(String(recipientOf(emails[0]))), 'no Resend test recipient');
    assert.ok(!/@gmail\.com$/i.test(String(recipientOf(emails[0]))), 'not routed to a developer mailbox');
    assert.match(emails[0].from, /Kalderix <noreply@example\.test>/);
    assert.match(server.output(), /Withdrawal notifications: production=on, sandbox=on \(platform credentials\)/);
  } finally {
    await server.stop();
  }
});

test('5b. SANDBOX_* credentials give the sandbox its own sender', async function () {
  const server = await boot({
    env: {
      SANDBOX_RESEND_API_KEY: 're_sandbox_only_key',
      SANDBOX_EMAIL_FROM: 'Kalderix Sandbox <sandbox@example.test>'
    }
  });
  try {
    const res = await withdraw(server, OWNER, { amount: 60, address: 'TXyzExampleAddress000000000000000001' });
    assert.strictEqual(res.status, 200);
    const emails = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(emails.length, 1);
    assert.match(emails[0].from, /Kalderix Sandbox <sandbox@example\.test>/, 'sandbox sender wins');
    assert.strictEqual(recipientOf(emails[0]), OWNER.email);
    assert.match(server.output(), /sandbox=on \(sandbox credentials\)/);
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 6. Isolation, escaping and log hygiene
// ===========================================================================
test('6. another account never receives the notification', async function () {
  const server = await boot({});
  try {
    const res = await withdraw(server, OTHER, { amount: 40, address: 'TXyzExampleAddress000000000000000001' });
    assert.strictEqual(res.status, 200);
    const emails = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(emails.length, 1);
    assert.strictEqual(recipientOf(emails[0]), OTHER.email);
    assert.notStrictEqual(recipientOf(emails[0]), OWNER.email);
  } finally {
    await server.stop();
  }
});

test('6b. a hostile wallet address is escaped in the email body', async function () {
  const server = await boot({});
  try {
    const hostile = 'TX<script>alert("x")</script>000000000001';
    const res = await withdraw(server, OWNER, { amount: 30, address: hostile });
    assert.strictEqual(res.status, 200);
    const emails = await waitForCapture(server.captureFile, 1);
    assert.strictEqual(emails.length, 1);
    assert.ok(!/<script>alert/.test(emails[0].html), 'the address cannot inject markup');
    assert.match(emails[0].html, /&lt;scr/, 'the angle bracket is escaped');
  } finally {
    await server.stop();
  }
});

test('7. the API key and the recipient address never appear in the logs', async function () {
  const server = await boot({});
  try {
    const res = await withdraw(server, OWNER, { amount: 45, address: 'TXyzExampleAddress000000000000000001' });
    assert.strictEqual(res.status, 200);
    await waitForCapture(server.captureFile, 1);
    const logs = server.output();
    assert.ok(!logs.includes('re_platform_test_key'), 'the API key is never logged');
    assert.ok(!logs.includes(OWNER.email), 'the recipient address is never logged');
    assert.ok(!logs.includes('TXyzExampleAddress'), 'the wallet address is never logged');
    assert.match(logs, /withdrawal_email_sent/);
  } finally {
    await server.stop();
  }
});

test('8. an unauthenticated request sends no email', async function () {
  const server = await boot({});
  try {
    const res = await fetch(server.base + '/api/withdraw/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 40, address: 'TXyzExampleAddress000000000000000001' })
    });
    assert.strictEqual(res.status, 401);
    await sleep(900);
    assert.deepStrictEqual(readCapture(server.captureFile), []);
  } finally {
    await server.stop();
  }
});

// ===========================================================================
// 9. Retry and crash recovery through the real sweeper
// ===========================================================================
function minutesAgo(minutes) {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

async function waitFor(captureFile, count, timeoutMs) {
  return waitForCapture(captureFile, count, timeoutMs || 15000);
}

test('9. a claim abandoned by a crash is reclaimed by the boot sweep and delivered', async function () {
  const stale = minutesAgo(10);
  const server = await boot({
    scenario: {
      sandbox_withdrawals: [{
        id: 77, user_id: OWNER.id, amount: 55, status: 'processing',
        address: 'TXyzExampleAddress000000000000000001', created_at: stale
      }],
      withdrawal_email_log: [{
        id: 1, event_key: 'sandbox_withdrawal:77', user_id: OWNER.id,
        environment: 'MARKETING_SANDBOX', withdrawal_id: 77, status: 'claimed',
        attempts: 1, updated_at: stale, created_at: stale
      }]
    }
  });
  try {
    const emails = await waitFor(server.captureFile, 1);
    assert.strictEqual(emails.length, 1, 'the abandoned claim is delivered after its lease expires');
    assert.strictEqual(recipientOf(emails[0]), OWNER.email);
    assert.match(emails[0].subject, /WD-77/);
    assert.match(emails[0].html, /55\.00 USDT/);
    assert.match(emails[0].html, /Processing/, 'the retry reports the current status');
    assert.strictEqual(emails[0].idempotencyKey, 'sandbox_withdrawal:77');
    assert.match(server.output(), /withdrawal_email_retry_pass/);
  } finally {
    await server.stop();
  }
});

test('10. a failed notification past its backoff is retried once', async function () {
  const past = minutesAgo(10);
  const server = await boot({
    scenario: {
      sandbox_withdrawals: [{
        id: 88, user_id: OWNER.id, amount: 30, status: 'pending',
        address: 'TXyzExampleAddress000000000000000001', created_at: past
      }],
      withdrawal_email_log: [{
        id: 1, event_key: 'sandbox_withdrawal:88', user_id: OWNER.id,
        environment: 'MARKETING_SANDBOX', withdrawal_id: 88, status: 'failed',
        attempts: 2, reason: 'internal_server_error:500',
        updated_at: past, created_at: past, next_attempt_at: past
      }]
    }
  });
  try {
    const emails = await waitFor(server.captureFile, 1);
    assert.strictEqual(emails.length, 1);
    assert.match(emails[0].subject, /WD-88/);
    assert.strictEqual(recipientOf(emails[0]), OWNER.email);
  } finally {
    await server.stop();
  }
});

test('11. a delivered notification and a not-yet-due failure are never retried', async function () {
  const past = minutesAgo(30);
  const future = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const server = await boot({
    scenario: {
      sandbox_withdrawals: [
        { id: 91, user_id: OWNER.id, amount: 10, status: 'completed', address: 'TXyzExampleAddress000000000000000001', created_at: past },
        { id: 92, user_id: OWNER.id, amount: 20, status: 'pending', address: 'TXyzExampleAddress000000000000000001', created_at: past }
      ],
      withdrawal_email_log: [
        {
          id: 1, event_key: 'sandbox_withdrawal:91', user_id: OWNER.id,
          environment: 'MARKETING_SANDBOX', withdrawal_id: 91, status: 'sent',
          attempts: 1, updated_at: past, created_at: past
        },
        {
          id: 2, event_key: 'sandbox_withdrawal:92', user_id: OWNER.id,
          environment: 'MARKETING_SANDBOX', withdrawal_id: 92, status: 'failed',
          attempts: 1, reason: 'Error:500', updated_at: past, created_at: past,
          next_attempt_at: future
        }
      ]
    }
  });
  try {
    await sleep(7000);
    assert.deepStrictEqual(readCapture(server.captureFile), [],
      'a sent row and a row still inside its backoff must not be re-sent');
    const logs = server.output();
    assert.ok(!/withdrawal_email_sent/.test(logs), 'nothing was delivered');
  } finally {
    await server.stop();
  }
});

test('12. a retry never emails twice after it succeeds', async function () {
  const past = minutesAgo(10);
  const server = await boot({
    scenario: {
      sandbox_withdrawals: [{
        id: 99, user_id: OWNER.id, amount: 15, status: 'pending',
        address: 'TXyzExampleAddress000000000000000001', created_at: past
      }],
      withdrawal_email_log: [{
        id: 1, event_key: 'sandbox_withdrawal:99', user_id: OWNER.id,
        environment: 'MARKETING_SANDBOX', withdrawal_id: 99, status: 'failed',
        attempts: 1, reason: 'Error:500', updated_at: past, created_at: past, next_attempt_at: past
      }]
    }
  });
  try {
    const emails = await waitFor(server.captureFile, 1);
    assert.strictEqual(emails.length, 1);
    // The next sweep interval is one minute away; within this window nothing
    // else can be sent, and the claim is now `sent`.
    await sleep(4000);
    assert.strictEqual(readCapture(server.captureFile).length, 1, 'still exactly one email');
    assert.match(server.output(), /withdrawal_email_sent/);
  } finally {
    await server.stop();
  }
});
