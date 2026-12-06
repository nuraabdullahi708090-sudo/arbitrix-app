'use strict';

/**
 * Receipt/email consistency - the two corrections the owner asked for.
 *
 * 1. The withdrawal emails greet every recipient the same way. The account's
 *    display name is never printed: for a marketing-sandbox account it is
 *    "Marketing Demo", and an email is the most forwarded surface we have.
 *
 * 2. The receipt shows the SAME instant as Transaction History. History renders
 *    the row's created_at with toLocaleTimeString() in the device's own zone, so
 *    the receipt page and the in-app viewer/PDF use that identical formatting -
 *    the public page ships a <time datetime> attribute plus a CSP-hashed script
 *    that rewrites the text locally (the UTC form stays as the no-script path).
 *
 * Everything here runs the REAL modules; only the DOM is faked where needed.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const Emails = require('../services/withdrawalEmails');
const Receipts = require('../services/WithdrawalReceipts');
const { BRAND } = require('../services/brand');

const INSTANT = '2026-12-06T14:07:04.751Z';

/* ------------------------------------------------------------------ *
 * 1. The greeting
 * ------------------------------------------------------------------ */

test('1. both withdrawal emails greet every recipient neutrally', function () {
  const status = Emails.buildWithdrawalStatusEmail({
    userName: 'Marketing Demo', amount: 150, id: 61, status: 'completed',
    address: 'gghjjlloooooo', createdAt: INSTANT
  });
  const request = Emails.buildWithdrawalEmail({
    userName: 'Marketing Demo', amount: 150, id: 61, status: 'pending',
    address: 'gghjjlloooooo', createdAt: INSTANT
  });
  for (const mail of [status, request]) {
    assert.match(mail.html, /Dear Kalderix User,/, 'the neutral greeting in the HTML part');
    assert.match(mail.text, /^Dear Kalderix User,$/m, 'and in the plain-text part');
  }
  // The default the owner asked for, brand-derived so a rename follows.
  assert.strictEqual(Emails.greeting(), 'Dear ' + BRAND.name + ' User,');
  assert.strictEqual(Emails.greeting(), 'Dear Kalderix User,');
});

test('2. no account name, and in particular no sandbox name, reaches the email', function () {
  const names = ['Marketing Demo', 'Sandbox Account', 'Trader', 'ericvisser', 'Ana'];
  for (const userName of names) {
    const status = Emails.buildWithdrawalStatusEmail({
      userName, amount: 150, id: 61, status: 'completed', address: 'gghjjlloooooo', createdAt: INSTANT
    });
    const request = Emails.buildWithdrawalEmail({
      userName, amount: 150, id: 61, status: 'pending', address: 'gghjjlloooooo', createdAt: INSTANT
    });
    for (const mail of [status, request]) {
      assert.ok(!mail.html.includes(userName), 'html must not print ' + userName);
      assert.ok(!mail.text.includes(userName), 'text must not print ' + userName);
      assert.ok(!/Dear\s+[^<\n]*Marketing/.test(mail.html), 'no "Dear Marketing ..."');
    }
  }
});

test('3. the greeting is identical for a sandbox address and a production one', function () {
  const open = (address) => Emails.buildWithdrawalStatusEmail({
    userName: 'Marketing Demo', amount: 20, id: 9, status: 'completed', address, createdAt: INSTANT
  }).html.match(/Dear [^<]+</)[0];
  assert.strictEqual(open('gghjjlloooooo'), open('TXyz1234567890abcdef'));
});

test('4. the emails still carry their real content (no collateral loss)', function () {
  const mail = Emails.buildWithdrawalStatusEmail({
    userName: 'Marketing Demo', amount: 150, id: 61, status: 'completed',
    address: 'gghjjlloooooo', createdAt: INSTANT,
    receiptUrl: BRAND.origin + '/receipt/' + 'x'.repeat(32), receiptReference: 'RCPT-DDD0F9E4F1'
  });
  assert.match(mail.subject, /Withdrawal completed/);
  assert.match(mail.html, /\$150\.00|150\.00/, 'the amount is still there');
  assert.match(mail.html, /RCPT-DDD0F9E4F1/, 'the receipt reference is still there');
  assert.match(mail.html, /View Receipt/);
  assert.match(mail.html, /Share Receipt/);
  assert.match(mail.text, /^Dear Kalderix User,$/m);
});

/* ------------------------------------------------------------------ *
 * 2. The instant, on every surface
 * ------------------------------------------------------------------ */

test('5. the public page exposes the WITHDRAWAL instant in a <time> element', function () {
  const html = Receipts.renderReceiptPage({
    amount: 150, currency: 'USDT', network: 'TRC20',
    reference: 'RCPT-DDD0F9E4F1', recordedAt: INSTANT
  });
  assert.match(html, /<time id="kxReceiptTime" datetime="2026-12-06T14:07:04\.751Z">/);
  // Rendered on the SERVER in the one customer-facing zone, so the page reads the
  // same with or without scripts and whatever the reader's device is set to.
  assert.match(html, />06 Dec 2026, 3:07:04 PM WAT<\/time>/);
});

test('6. the page script never rewrites the date', function () {
  const html = Receipts.renderReceiptPage({ amount: 10, reference: 'RCPT-AAAAAAAAAA', recordedAt: INSTANT });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.strictEqual(script, Receipts.RECEIPT_PAGE_SCRIPT, 'the document runs exactly the hashed script');
  assert.ok(!/kxReceiptTime/.test(script), 'the reader\'s device clock must not change a receipt');
  assert.ok(!/toLocale/.test(script), 'no device-zone formatting is left in the page');

  const element = { textContent: '06 Dec 2026, 3:07:04 PM WAT', getAttribute: () => INSTANT };
  const sandbox = {
    document: {
      title: 'Kalderix - Withdrawal receipt',
      getElementById: (id) => (id === 'kxReceiptTime' ? element : null),
      createElement: () => ({ style: {}, setAttribute() {}, select() {} }),
      body: { appendChild() {}, removeChild() {} },
      execCommand: () => false
    },
    location: { origin: 'https://kalderix.co', pathname: '/receipt/tok', hash: '' },
    navigator: {},
    Promise
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  assert.strictEqual(element.textContent, '06 Dec 2026, 3:07:04 PM WAT', 'the server text survives the script');
});

test('7. the in-app viewer and the PDF use the same function as History', function () {
  const start = INDEX.indexOf('function receiptDateLabel(value) {');
  assert.ok(start > 0, 'receiptDateLabel exists');
  const end = INDEX.indexOf('\n}', start) + 2;
  const source = INDEX.slice(start, end);
  const sandbox = { displayDateTime: (v) => require('../services/KxTime').formatDisplayDateTime(v) };
  vm.createContext(sandbox);
  vm.runInContext(source + '\n;receiptDateLabel;', sandbox);
  assert.strictEqual(sandbox.receiptDateLabel(INSTANT), '06 Dec 2026, 3:07:04 PM WAT');
  assert.match(source, /displayDateTime\(/, 'the viewer delegates to the one formatter');
  assert.ok(!/toLocale/.test(source), 'no device-zone formatting remains');
});

test('8. the four surfaces agree on the owner\'s own numbers', function () {
  const { formatDisplayDateTime } = require('../services/KxTime');
  const expected = '06 Dec 2026, 3:07:04 PM WAT';

  const mail = Emails.buildWithdrawalStatusEmail({
    amount: 150, id: 61, status: 'completed', address: 'TXyzExample000000000000000000000001',
    createdAt: INSTANT, receiptUrl: 'https://kalderix.co/receipt/tok', receiptReference: 'RCPT-DDD0F9E4F1'
  });
  const page = Receipts.renderReceiptPage({
    amount: 150, currency: 'USDT', network: 'TRC20',
    reference: 'RCPT-DDD0F9E4F1', recordedAt: INSTANT
  });

  assert.strictEqual(formatDisplayDateTime(INSTANT), expected, 'the shared clock');
  assert.ok(mail.html.includes(expected), 'the email prints it');
  assert.ok(mail.text.includes(expected), 'the plain-text part prints it');
  assert.ok(page.includes(expected), 'the receipt page prints it');
});

test('9. the instant is the withdrawal row, never the receipt or the page load', function () {
  const source = fs.readFileSync(path.join(ROOT, 'services', 'WithdrawalReceipts.js'), 'utf8');
  // The stored receipt copies the withdrawal's created_at (migration 068)...
  const migration = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '068_withdrawal_receipts.sql'), 'utf8');
  assert.match(migration, /'recorded_at',\s*v_row\.created_at/, 'recorded_at = the withdrawal row');
  // ...and the sandbox branch maps its own withdrawal row the same way.
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const sandbox = server.slice(server.indexOf('async function loadSandboxWithdrawalReceipt'));
  const body = sandbox.slice(0, sandbox.indexOf('\n}'));
  assert.match(body, /from\('sandbox_withdrawals'\)/, 'reads the sandbox withdrawal');
  assert.match(body, /completed_at/, 'reads the recorded completion instant');
  assert.match(body, /recordedAt: data\.completed_at \|\| data\.created_at \|\| null/,
    'the completion instant, falling back to the request instant (never "now")');
  assert.ok(!/new Date\(\)/.test(body), 'never "now"');
  assert.match(source, /recordedAt: row\.recorded_at \|\| null/);
  // Nothing on the page may fall back to "now".
  assert.ok(!/new Date\(\)\.toISOString\(\)/.test(source), 'no page-time fallback');
});

test('10. production and sandbox receipts share the one template and the one instant field', function () {
  const source = fs.readFileSync(path.join(ROOT, 'services', 'WithdrawalReceipts.js'), 'utf8');
  assert.strictEqual((source.match(/function renderReceiptPage/g) || []).length, 1, 'one page template');
  assert.ok(!/simulated[\s\S]{0,80}formatRecordedAt\(/.test(source), 'the date is not branched per environment');
  const sandboxHtml = Receipts.renderReceiptPage({
    amount: 150, reference: 'RCPT-1111111111', recordedAt: INSTANT, simulated: true
  });
  const prodHtml = Receipts.renderReceiptPage({
    amount: 150, reference: 'RCPT-1111111111', recordedAt: INSTANT
  });
  assert.strictEqual(sandboxHtml.replace('  <meta name="x-kalderix-simulated" content="1">\n', ''), prodHtml,
    'identical apart from the invisible marker');
});

test('11. the CSP pins the script by hash and never allows blanket inline script', function () {
  const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const route = source.slice(source.indexOf("app.get('/receipt/:token'"), source.indexOf("app.get('/receipt/:token'") + 1200);
  assert.match(route, /WithdrawalReceipts\.receiptScriptHash\(\)/, 'the header uses the module hash');
  assert.ok(!/script-src[^;]*unsafe-inline/.test(route), 'no unsafe-inline for scripts');
  const hash = crypto.createHash('sha256').update(Receipts.RECEIPT_PAGE_SCRIPT, 'utf8').digest('base64');
  assert.strictEqual(Receipts.receiptScriptHash(), "'sha256-" + hash + "'");
});

test('12. the script cannot be poisoned by the page content', function () {
  // The hash only matches the constant, so a value injected into the markup (which
  // is escaped anyway) can never become script.
  assert.ok(!/[<>&]/.test(Receipts.RECEIPT_PAGE_SCRIPT), 'the script contains no HTML-significant character');
  const evil = Receipts.renderReceiptPage({
    amount: 10, reference: '"><script>alert(1)</script>', recordedAt: INSTANT
  });
  assert.ok(!/alert\(1\)<\/script>/.test(evil), 'the reference is escaped inside the attribute/text');
  assert.strictEqual((evil.match(/<script>/g) || []).length, 1, 'exactly one script element');
});
