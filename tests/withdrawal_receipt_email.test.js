'use strict';

/**
 * Withdrawal receipt in the completion email + the legal footer removal.
 *
 * Part 1 (receipt): "View Receipt" / "Share Receipt" buttons and the receipt reference
 * belong to the COMPLETED email only - never to pending, approved-only or
 * rejected ones. The service resolves the link at build time, so the first send
 * and every retry embed the same URL; a receipt failure never blocks the email.
 *
 * Part 2 (footer): the statement "Kalderix is a trading name of Arbitrix Trading,
 * registered with the Netherlands Chamber of Commerce (KVK ...)" was removed from
 * every withdrawal template, HTML and text, and nothing replaced it. The rest of
 * the footer (the automated-message line and the support links) is untouched.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildWithdrawalEmail,
  buildWithdrawalStatusEmail
} = require('../services/withdrawalEmails');
const { createWithdrawalEmailService, PRODUCTION_ENV, SANDBOX_ENV } = require('../services/WithdrawalEmailService');
const { createStore } = require('./helpers/fake-withdrawal-email-db');
const { BRAND } = require('../services/brand');

const TOKEN = 'K'.repeat(31) + 'k';
const RECEIPT_URL = BRAND.origin + '/receipt/' + TOKEN;
const RECEIPT_REF = 'RCPT-0123456789';

const BASE = {
  id: 4127,
  amount: 750,
  address: 'TXyzExampleAddress000000000000000001',
  createdAt: '2026-12-04T10:00:00Z'
};

function statusMail(status, extra) {
  return buildWithdrawalStatusEmail(Object.assign({}, BASE, { userName: 'Customer', status: status }, extra || {}));
}

describe('the receipt link belongs to the completed email only', function () {
  test('completed: button, reference row and plain-text URL', function () {
    const mail = statusMail('completed', { receiptUrl: RECEIPT_URL, receiptReference: RECEIPT_REF });
    assert.match(mail.html, /View Receipt/);
    assert.match(mail.html, /Share Receipt/);
    assert.ok(mail.html.includes(RECEIPT_URL), 'the button links to the public receipt');
    assert.match(mail.html, /Receipt reference/);
    assert.ok(mail.html.includes(RECEIPT_REF));
    assert.match(mail.text, /Receipt reference: RCPT-0123456789/);
    assert.match(mail.text, /View your receipt: https:\/\//);
    assert.match(mail.text, /Share your receipt: https:\/\/.*#share/);
    assert.ok(mail.text.includes(RECEIPT_URL));
    assert.match(mail.html, /never your account or wallet details/);
  });

  test('approved: no receipt button, reference or URL even when supplied', function () {
    const mail = statusMail('approved', { receiptUrl: RECEIPT_URL, receiptReference: RECEIPT_REF });
    assert.ok(!/View Receipt/.test(mail.html));
    assert.ok(!/Share Receipt/.test(mail.html));
    assert.ok(!mail.html.includes(RECEIPT_URL));
    assert.ok(!mail.text.includes(RECEIPT_URL));
    assert.ok(!mail.html.includes(RECEIPT_REF));
    assert.ok(!/Receipt reference/.test(mail.text));
  });

  test('rejected: no receipt button, reference or URL even when supplied', function () {
    const mail = statusMail('rejected', { receiptUrl: RECEIPT_URL, receiptReference: RECEIPT_REF });
    assert.ok(!mail.html.includes(RECEIPT_URL));
    assert.ok(!mail.text.includes(RECEIPT_URL));
    assert.ok(!mail.html.includes(RECEIPT_REF));
  });

  test('a pending request email never carries a receipt', function () {
    const mail = buildWithdrawalEmail(Object.assign({}, BASE, {
      userName: 'Customer', status: 'pending', receiptUrl: RECEIPT_URL, receiptReference: RECEIPT_REF
    }));
    assert.ok(!mail.html.includes(RECEIPT_URL));
    assert.ok(!mail.text.includes(RECEIPT_URL));
  });

  test('an off-origin or plain-http URL is refused (no open redirect in the template)', function () {
    const foreign = statusMail('completed', { receiptUrl: 'https://evil.example/receipt/' + TOKEN, receiptReference: 'X' });
    const insecure = statusMail('completed', { receiptUrl: RECEIPT_URL.replace('https:', 'http:'), receiptReference: 'X' });
    [foreign, insecure].forEach(function (mail) {
      assert.ok(!/View Receipt/.test(mail.html));
    assert.ok(!/Share Receipt/.test(mail.html));
      assert.ok(!/evil\.example|http:\/\//.test(mail.html));
    });
  });

  test('a missing reference still renders a working button', function () {
    const mail = statusMail('completed', { receiptUrl: RECEIPT_URL });
    assert.match(mail.html, /View Receipt/);
    assert.match(mail.html, /Share Receipt/);
    assert.ok(!/Receipt reference/.test(mail.html));
  });
});

describe('the legal footer statement is gone from every withdrawal email', function () {
  const STATEMENT = /trading name of|Chamber of Commerce|KVK ?\d{8}|72923513/i;

  const templates = {
    'request (html)': buildWithdrawalEmail(Object.assign({}, BASE, { userName: 'Customer' })).html,
    'request (text)': buildWithdrawalEmail(Object.assign({}, BASE, { userName: 'Customer' })).text,
    'approved (html)': statusMail('approved').html,
    'approved (text)': statusMail('approved').text,
    'completed (html)': statusMail('completed', { receiptUrl: RECEIPT_URL, receiptReference: RECEIPT_REF }).html,
    'completed (text)': statusMail('completed', { receiptUrl: RECEIPT_URL, receiptReference: RECEIPT_REF }).text,
    'rejected (html)': statusMail('rejected').html,
    'rejected (text)': statusMail('rejected').text
  };

  Object.keys(templates).forEach(function (name) {
    test(name + ': states no registration or legal footer', function () {
      assert.ok(!STATEMENT.test(templates[name]), 'statement still present in ' + name);
    });
  });

  test('nothing replaced it: no legal wording was substituted', function () {
    const html = statusMail('completed').html;
    assert.ok(!/registered with|registration number|company number|incorporated|Chamber/i.test(html));
  });

  test('the rest of the footer survives: automated-message line and support link', function () {
    ['approved', 'completed', 'rejected'].forEach(function (status) {
      const mail = statusMail(status);
      assert.match(mail.html, /This is an automated message about your own account\./);
      assert.match(mail.html, /support=1/);
      assert.match(mail.text, /support=1/);
    });
    const request = buildWithdrawalEmail(Object.assign({}, BASE, { userName: 'Customer' }));
    assert.match(request.html, /This is an automated message about your own account\./);
    assert.match(request.html, /support=1/);
    assert.match(request.text, /support=1/);
  });

  test('branding and formatting are intact', function () {
    const mail = statusMail('completed');
    assert.ok(mail.html.includes(BRAND.name), 'wordmark');
    assert.match(mail.html, /Multi-Asset Arbitrage Platform/);
    // Neutral greeting for every recipient (the account name is never printed).
    assert.match(mail.html, /Dear Kalderix User,/);
    assert.match(mail.html, /<title>/);
  });

  test('no other customer-facing template carries the statement', function () {
    // Reported, not fixed here: this suite asserts the WITHDRAWAL templates. The
    // scan below keeps the repo honest if the statement is copied elsewhere.
    const servicesDir = path.join(__dirname, '..', 'services');
    const offenders = [];
    fs.readdirSync(servicesDir).filter(function (f) { return f.endsWith('.js'); }).forEach(function (file) {
      const body = fs.readFileSync(path.join(servicesDir, file), 'utf8');
      if (/trading name of/.test(body)) offenders.push(file);
    });
    assert.deepStrictEqual(offenders, [], 'statement found in: ' + offenders.join(', '));
  });
});

/* ------------------------------------------------------------------ *
 * Service integration: resolution, retries, failures
 * ------------------------------------------------------------------ */

const USER = { id: 5151, name: 'Receipt Customer', email: 'receipt@example.test' };
const START = '2026-12-04T10:00:00.000Z';

function completedWithdrawal() {
  return { id: 4127, user_id: USER.id, amount: 750, status: 'completed', address: 'TXyzExampleAddress000000000000000001', created_at: START };
}

function makeService(options) {
  const opts = options || {};
  const store = createStore({
    users: [USER],
    withdrawals: [opts.withdrawal || completedWithdrawal()],
    withdrawal_email_log: []
  });
  const sends = [];
  let clock = new Date(START).getTime();
  if (opts.status) {
    // The service re-reads the row on the status path; the store is authoritative.
    store.db.withdrawals[0].status = opts.status;
  }
  const service = createWithdrawalEmailService({
    admin: store.client,
    sendEmail: async function (payload, sendOptions, environment) {
      sends.push({ payload: payload, options: sendOptions, environment: environment });
      if (opts.failFirst && sends.length === 1) {
        const error = new Error('provider unavailable');
        error.statusCode = 500;
        throw error;
      }
      return { data: { id: 'mail-' + sends.length }, error: null };
    },
    configFor: function () { return { configured: true, from: 'Kalderix <noreply@example.test>' }; },
    logger: { log: function () {}, warn: function () {}, error: function () {} },
    now: function () { return new Date(clock); },
    retryBaseMs: 60000,
    resolveReceipt: opts.resolveReceipt
  });
  return { service, store, sends, advance: function (ms) { clock += ms; } };
}

describe('the email service resolves the receipt at build time', function () {
  test('completed: the resolver is called once and the link is embedded', async function () {
    const calls = [];
    const h = makeService({
      resolveReceipt: async function (input) {
        calls.push(input);
        return { url: RECEIPT_URL, reference: RECEIPT_REF };
      }
    });
    const result = await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 4127, status: 'completed' });
    assert.strictEqual(result.sent, true);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0], { environment: PRODUCTION_ENV, withdrawalId: 4127, status: 'completed' });
    assert.ok(h.sends[0].payload.html.includes(RECEIPT_URL));
    assert.ok(h.sends[0].payload.text.includes(RECEIPT_URL));
    assert.match(h.sends[0].payload.html, /View Receipt/);
    assert.match(h.sends[0].payload.html, /Share Receipt/);
  });

  test('approved: the resolver is never called and no link is embedded', async function () {
    let called = 0;
    const h = makeService({
      status: 'approved',
      resolveReceipt: async function () { called += 1; return { url: RECEIPT_URL, reference: RECEIPT_REF }; }
    });
    const result = await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 4127, status: 'approved' });
    assert.strictEqual(result.sent, true);
    assert.strictEqual(called, 0);
    assert.ok(!h.sends[0].payload.html.includes(RECEIPT_URL));
  });

  test('rejected: the resolver is never called', async function () {
    let called = 0;
    const h = makeService({
      status: 'rejected',
      resolveReceipt: async function () { called += 1; return { url: RECEIPT_URL, reference: RECEIPT_REF }; }
    });
    await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 4127, status: 'rejected' });
    assert.strictEqual(called, 0);
    assert.ok(!h.sends[0].payload.html.includes(RECEIPT_URL));
  });

  test('a throwing resolver never blocks the email', async function () {
    const h = makeService({
      resolveReceipt: async function () { throw new Error('receipt store down'); }
    });
    const result = await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 4127, status: 'completed' });
    assert.strictEqual(result.sent, true, 'the customer is still told the withdrawal completed');
    assert.ok(!h.sends[0].payload.html.includes(RECEIPT_URL));
    assert.ok(!/View Receipt/.test(h.sends[0].payload.html));
    assert.ok(!/Share Receipt/.test(h.sends[0].payload.html));
  });

  test('an unavailable receipt (null) still sends the email without a button', async function () {
    const h = makeService({ resolveReceipt: async function () { return null; } });
    const result = await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 4127, status: 'completed' });
    assert.strictEqual(result.sent, true);
    assert.ok(!/View Receipt/.test(h.sends[0].payload.html));
    assert.ok(!/Share Receipt/.test(h.sends[0].payload.html));
  });

  test('a retry embeds the SAME link and sends exactly one email', async function () {
    const tokens = [];
    const h = makeService({
      failFirst: true,
      resolveReceipt: async function () {
        // Models the database function: the first call mints, the rest return it.
        if (!tokens.length) tokens.push(TOKEN);
        return { url: BRAND.origin + '/receipt/' + tokens[0], reference: RECEIPT_REF };
      }
    });
    await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 4127, status: 'completed' });
    assert.strictEqual(h.sends.length, 1, 'first attempt failed at the provider');
    h.advance(60000);
    const pass = await h.service.retryDue();
    assert.strictEqual(pass.sent, 1);
    assert.strictEqual(h.sends.length, 2);
    assert.ok(h.sends[0].payload.html.includes(RECEIPT_URL), 'first attempt had the link');
    assert.ok(h.sends[1].payload.html.includes(RECEIPT_URL), 'the retry carries the same link');
    assert.strictEqual(tokens.length, 1, 'one token, reused');
  });

  test('a duplicate completion never sends a second email', async function () {
    const h = makeService({ resolveReceipt: async function () { return { url: RECEIPT_URL, reference: RECEIPT_REF }; } });
    const first = await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 4127, status: 'completed' });
    const second = await h.service.notifyWithdrawalStatus({ userId: USER.id, environment: PRODUCTION_ENV, withdrawalId: 4127, status: 'completed' });
    assert.strictEqual(first.sent, true);
    assert.strictEqual(second.sent, false);
    assert.strictEqual(second.reason, 'duplicate');
    assert.strictEqual(h.sends.length, 1);
  });

  test('a sandbox completion resolves no public receipt (the sandbox is simulated)', async function () {
    const store = createStore({
      users: [Object.assign({}, USER, { environment: 'MARKETING_SANDBOX' })],
      sandbox_withdrawals: [{ id: 8801, user_id: USER.id, amount: 50, status: 'completed', address: BASE.address, created_at: START }],
      withdrawal_email_log: []
    });
    const sends = [];
    const service = createWithdrawalEmailService({
      admin: store.client,
      sendEmail: async function (payload) { sends.push(payload); return { data: { id: 'x' }, error: null }; },
      configFor: function () { return { configured: true, from: 'Kalderix <noreply@example.test>' }; },
      logger: { log: function () {}, warn: function () {}, error: function () {} },
      // The server's resolver refuses the sandbox environment, which is what this
      // models; the service must then render no button.
      resolveReceipt: async function (input) {
        return input.environment === SANDBOX_ENV ? null : { url: RECEIPT_URL, reference: RECEIPT_REF };
      }
    });
    const result = await service.notifyWithdrawalStatus({ userId: USER.id, environment: SANDBOX_ENV, withdrawalId: 8801, status: 'completed' });
    assert.strictEqual(result.sent, true);
    assert.ok(!sends[0].html.includes(RECEIPT_URL));
  });
});
