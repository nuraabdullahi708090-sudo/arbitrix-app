'use strict';

/**
 * "Share Receipt" - the email button, the page actions and the wiring between them.
 *
 * The owner's requirement: the completion email offers View AND Share; the Share
 * button opens the SAME secure receipt page for THAT withdrawal, where the reader
 * taps Share and the device offers WhatsApp, Telegram or anything else installed.
 *
 * Everything here runs the shipped templates and the shipped script; only the DOM,
 * the clipboard and the share sheet are fakes.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const Emails = require('../services/withdrawalEmails');
const Receipts = require('../services/WithdrawalReceipts');
const { BRAND } = require('../services/brand');

const TOKEN = 'sbx1.61.' + 'j'.repeat(32);
const RECEIPT_URL = BRAND.origin + '/receipt/' + TOKEN;

function completedEmail(extra) {
  return Emails.buildWithdrawalStatusEmail(Object.assign({
    amount: 150, id: 61, status: 'completed', address: 'gghjjlloooooo',
    createdAt: '2026-12-06T14:07:04.751Z',
    receiptUrl: RECEIPT_URL, receiptReference: 'RCPT-DDD0F9E4F1'
  }, extra || {}));
}

/* ------------------------------------------------------------------ *
 * 1. The email carries both buttons, pointing at the same receipt
 * ------------------------------------------------------------------ */

test('1. the completion email offers View Receipt and Share Receipt', function () {
  const mail = completedEmail();
  assert.match(mail.html, />\s*View Receipt\s*</);
  assert.match(mail.html, />\s*Share Receipt\s*</);
  // Both are real links, opened safely.
  const anchors = [...mail.html.matchAll(/<a href="([^"]+)"([^>]*)>\s*(View Receipt|Share Receipt)\s*</g)];
  assert.strictEqual(anchors.length, 2, 'exactly two receipt buttons');
  for (const [, href, attrs] of anchors) {
    assert.match(href, /^https:\/\/kalderix\.co\/receipt\/sbx1\.61\.j{32}/, 'the live receipt origin and token');
    assert.match(attrs, /target="_blank"/);
    assert.match(attrs, /rel="noopener noreferrer"/);
  }
});

test('2. Share points at the SAME receipt with the #share hint, View at the bare URL', function () {
  const mail = completedEmail();
  assert.ok(mail.html.includes('href="' + RECEIPT_URL + '"'), 'View -> the receipt');
  assert.ok(mail.html.includes('href="' + RECEIPT_URL + '#share"'), 'Share -> the same receipt + hint');
  assert.ok(mail.text.includes('View your receipt: ' + RECEIPT_URL));
  assert.ok(mail.text.includes('Share your receipt: ' + RECEIPT_URL + '#share'));
});

test('3. the hint is a fragment: it never becomes a query or a second endpoint', function () {
  const mail = completedEmail();
  assert.ok(!/receipt\/[^"'\s]*\?/.test(mail.html), 'no query string on either link');
  assert.ok(!mail.html.includes('?share'), 'never a query parameter');
  // The page derives the shareable URL from origin + pathname, so the fragment is
  // dropped automatically (pinned again in test 6).
  assert.match(Receipts.RECEIPT_PAGE_SCRIPT, /location\.origin\+location\.pathname/);
});

test('4. no receipt buttons at all for approved, rejected or pending', function () {
  for (const status of ['approved', 'rejected', 'pending']) {
    const mail = Emails.buildWithdrawalStatusEmail({
      amount: 150, id: 61, status, address: 'gghjjlloooooo', createdAt: '2026-12-06T14:07:04.751Z',
      receiptUrl: RECEIPT_URL, receiptReference: 'RCPT-DDD0F9E4F1'
    });
    assert.ok(!/Share Receipt/.test(mail.html), status + ' must not offer Share');
    assert.ok(!/View Receipt/.test(mail.html), status + ' must not offer View');
    assert.ok(!mail.html.includes(TOKEN), status + ' must not leak the token');
  }
});

test('5. the email stays mobile-friendly and leaks nothing beyond the link', function () {
  const mail = completedEmail();
  // Full-width, stacked buttons: one <tr> each, `display:block`, no 50% columns.
  // That is the layout every client (including Gmail mobile) renders identically and
  // the one that cannot overflow at 320px.
  const rows = mail.html.split('<tr');
  const viewRow = rows.findIndex((r) => /\bView Receipt\b/.test(r));
  const shareRow = rows.findIndex((r) => /\bShare Receipt\b/.test(r));
  assert.ok(viewRow > 0 && shareRow > 0, 'both buttons are in the receipt table');
  assert.notStrictEqual(viewRow, shareRow, 'stacked, each in its own row');
  for (const [, style] of mail.html.matchAll(/<a href="[^"]+" target="_blank" rel="noopener noreferrer"\s*style="([^"]+)"/g)) {
    assert.match(style, /display: block/);
    assert.ok(!/width:\s*50%/.test(style), 'never a two-column button');
    assert.ok(!/position:\s*absolute/.test(style));
  }
  // The token appears only inside the two hrefs - never in visible text.
  const textOnly = mail.html.replace(/<a [^>]*>/g, '').replace(/<[^>]+>/g, ' ');
  assert.ok(!textOnly.includes(TOKEN), 'the token is not printed as text');
  const plain = mail.text.split('\n').filter((line) => !/^View your receipt: |^Share your receipt: /.test(line)).join('\n');
  assert.ok(!plain.includes(TOKEN), 'nor in the plain-text body outside the two URL lines');
  // No name, address beyond the existing masked one.
  assert.ok(!/Marketing Demo/.test(mail.html));
});

/* ------------------------------------------------------------------ *
 * 2. The receipt page offers Share (and Copy)
 * ------------------------------------------------------------------ */

test('6. the page renders a Share button plus a Copy fallback', function () {
  const html = Receipts.renderReceiptPage({
    amount: 150, reference: 'RCPT-DDD0F9E4F1', recordedAt: '2026-12-06T14:07:04.751Z'
  });
  assert.match(html, /<div class="actions" id="kxReceiptActions">/);
  assert.match(html, /<button type="button" class="action action-primary" id="kxReceiptShare">Share receipt<\/button>/);
  assert.match(html, /<button type="button" class="action action-secondary" id="kxReceiptCopy">Copy link<\/button>/);
  assert.match(html, /id="kxReceiptNote" role="status" aria-live="polite"/, 'the result is announced');
  // Whole-card actions: 48px tap target, full width (mobile first).
  assert.match(html, /\.action \{[^}]*min-height: 48px/);
  assert.match(html, /\.action \{[^}]*width: 100%/);
});

test('7. the not-found page stays quiet - no share affordance for a bad token', function () {
  const html = Receipts.renderReceiptNotFoundPage();
  assert.ok(!/kxReceiptShare/.test(html));
  assert.ok(!/<script/.test(html));
});

test('8. tapping Share hands the CANONICAL url to the device share sheet', function () {
  const calls = [];
  const sandbox = pageSandbox({
    location: { origin: 'https://kalderix.co', pathname: '/receipt/' + TOKEN, hash: '#share' },
    navigator: {
      share: (payload) => { calls.push(payload); return Promise.resolve(); },
      clipboard: { writeText: () => Promise.resolve() }
    }
  });
  runScript(sandbox);
  assert.strictEqual(calls.length, 0, 'nothing is shared on load - a tap is required');
  sandbox.__buttons.share.handlers.click();
  assert.strictEqual(calls.length, 1);
  // WhatsApp / Telegram are chosen by the OS from this payload; the URL is the
  // receipt WITHOUT the email's #share hint.
  assert.strictEqual(calls[0].url, 'https://kalderix.co/receipt/' + TOKEN);
  assert.ok(!calls[0].url.includes('#'), 'the fragment is dropped');
  assert.match(calls[0].title, /Withdrawal receipt/);
});

test('9. without the Web Share API the button copies the link and says so', async function () {
  let copied = '';
  const sandbox = pageSandbox({
    navigator: { clipboard: { writeText: (t) => { copied = t; return Promise.resolve(); } } }
  });
  runScript(sandbox);
  sandbox.__buttons.share.handlers.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(copied, 'https://kalderix.co/receipt/' + TOKEN);
  assert.match(sandbox.__note.textContent, /Link copied/);
  assert.match(sandbox.__note.textContent, /WhatsApp|Telegram/, 'tells the reader where to paste it');
});

test('10. a cancelled share sheet does nothing; a failed one falls back to copy', async function () {
  let copied = '';
  const abort = pageSandbox({
    navigator: {
      share: () => Promise.reject(Object.assign(new Error('cancel'), { name: 'AbortError' })),
      clipboard: { writeText: (t) => { copied = t; return Promise.resolve(); } }
    }
  });
  runScript(abort);
  abort.__buttons.share.handlers.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(copied, '', 'a cancellation must not silently copy');
  assert.strictEqual(abort.__note.textContent, '');

  copied = '';
  const broken = pageSandbox({
    navigator: {
      share: () => Promise.reject(new Error('not supported')),
      clipboard: { writeText: (t) => { copied = t; return Promise.resolve(); } }
    }
  });
  runScript(broken);
  broken.__buttons.share.handlers.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(copied, 'https://kalderix.co/receipt/' + TOKEN);
  assert.match(broken.__note.textContent, /Link copied/);
});

test('11. Copy link copies the canonical URL and works without the Clipboard API', async function () {
  let copied = '';
  const modern = pageSandbox({ navigator: { clipboard: { writeText: (t) => { copied = t; return Promise.resolve(); } } } });
  runScript(modern);
  modern.__buttons.copy.handlers.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(copied, 'https://kalderix.co/receipt/' + TOKEN);

  // Old/vendor browsers: execCommand on a temporary textarea.
  let legacyValue = '';
  const legacy = pageSandbox({ navigator: {} });
  legacy.document.createElement = () => {
    const ta = { style: {}, setAttribute() {}, select() {}, remove() {} };
    Object.defineProperty(ta, 'value', { set(v) { legacyValue = v; }, get() { return legacyValue; } });
    return ta;
  };
  legacy.document.execCommand = () => true;
  runScript(legacy);
  legacy.__buttons.copy.handlers.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(legacyValue, 'https://kalderix.co/receipt/' + TOKEN);
  assert.match(legacy.__note.textContent, /Link copied/);
});

test('12. arriving from the email (#share) points the reader at the Share button', function () {
  const focused = [];
  const sandbox = pageSandbox({ location: { origin: 'https://kalderix.co', pathname: '/receipt/x', hash: '#share' } });
  sandbox.__buttons.share.focus = (opts) => focused.push(opts || true);
  runScript(sandbox);
  assert.strictEqual(focused.length, 1, 'the Share button receives focus');
  assert.strictEqual(sandbox.__scrolled, 1, 'and the action block is brought into view');

  // A plain visit does not steal focus or scroll.
  const plain = pageSandbox({ location: { origin: 'https://kalderix.co', pathname: '/receipt/x', hash: '' } });
  plain.__buttons.share.focus = () => { throw new Error('should not focus'); };
  runScript(plain);
  assert.strictEqual(plain.__scrolled, 0);
});

test('13. the page still runs exactly ONE script, pinned by its hash', function () {
  const html = Receipts.renderReceiptPage({ amount: 1, reference: 'RCPT-1', recordedAt: '2026-12-06T14:07:04.751Z' });
  assert.strictEqual((html.match(/<script/gi) || []).length, 1);
  assert.ok(html.includes('<script>' + Receipts.RECEIPT_PAGE_SCRIPT + '</script>'));
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(server, /script-src ' \+ WithdrawalReceipts\.receiptScriptHash\(\)/);
  assert.ok(!/script-src[^;]*unsafe-inline/.test(server));
});

test('14. sharing never exposes more than the receipt URL', function () {
  const sandbox = pageSandbox();
  runScript(sandbox);
  const payload = Receipts.RECEIPT_PAGE_SCRIPT;
  assert.ok(!/jwt_token|localStorage|document\.cookie/.test(payload), 'no session or cookie access');
  assert.ok(!/innerHTML/.test(payload), 'no HTML injection surface');
  // The visible page must not print the token either (it is only in the address bar).
  const html = Receipts.renderReceiptPage({ amount: 1, reference: 'RCPT-DDD0F9E4F1', recordedAt: '2026-12-06T14:07:04.751Z' });
  assert.ok(!html.includes(TOKEN));
  assert.strictEqual(sandbox.__shared, undefined);
});

/* ------------------------------------------------------------------ *
 * Helpers: a small fake DOM that executes the SHIPPED script
 * ------------------------------------------------------------------ */

function pageSandbox(overrides) {
  const opts = overrides || {};
  const buttons = {
    share: { handlers: {}, focus() {}, addEventListener(type, fn) { this.handlers[type] = fn; } },
    copy: { handlers: {}, addEventListener(type, fn) { this.handlers[type] = fn; } }
  };
  const note = { textContent: '' };
  const state = { __scrolled: 0 };
  const sandbox = {
    __buttons: buttons,
    __note: note,
    __scrolled: 0,
    Promise,
    location: opts.location || { origin: 'https://kalderix.co', pathname: '/receipt/' + TOKEN, hash: '' },
    navigator: opts.navigator || {},
    document: {
      title: 'Kalderix - Withdrawal receipt RCPT-DDD0F9E4F1',
      getElementById(id) {
        if (id === 'kxReceiptShare') return buttons.share;
        if (id === 'kxReceiptCopy') return buttons.copy;
        if (id === 'kxReceiptNote') return note;
        if (id === 'kxReceiptActions') return { scrollIntoView() { state.__scrolled += 1; } };
        if (id === 'kxReceiptTime') return { textContent: '', getAttribute: () => null };
        return null;
      },
      createElement: () => ({ style: {}, setAttribute() {}, select() {}, remove() {} }),
      body: { appendChild() {}, removeChild() {} },
      execCommand: () => false
    }
  };
  Object.defineProperty(sandbox, '__scrolled', { get: () => state.__scrolled });
  sandbox.__state = state;
  return sandbox;
}

function runScript(sandbox) {
  vm.createContext(sandbox);
  vm.runInContext(Receipts.RECEIPT_PAGE_SCRIPT, sandbox);
}
