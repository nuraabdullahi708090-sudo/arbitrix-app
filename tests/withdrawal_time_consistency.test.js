'use strict';

/**
 * ONE customer-facing clock for withdrawal records: West Africa Time.
 *
 * The owner reported the same completed withdrawal reading 3:07 PM in Transaction
 * History and 2:07 PM UTC on the receipt - the same instant in two zones, which
 * looks like two different events. Every customer surface now renders the SAME
 * STRING for the same instant, in Africa/Lagos (WAT, UTC+1), and the database
 * keeps UTC.
 *
 * The surfaces are: Transaction History (dashboard + memory), the withdrawal
 * emails, the public receipt page, and the in-app receipt viewer / PDF.
 *
 * Everything here runs the REAL modules; the client formatter is extracted from
 * public/index.html and executed in a sandbox.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const KxTime = require('../services/KxTime');
const Emails = require('../services/withdrawalEmails');
const Receipts = require('../services/WithdrawalReceipts');

const INSTANT = '2026-12-06T14:07:04.751Z';       // the owner's withdrawal 61
const EXPECTED = '06 Dec 2026, 3:07:04 PM WAT';

/** The client mirror, extracted from the page exactly as shipped. */
function loadClientFormatter() {
  const start = INDEX.indexOf('const DISPLAY_TIME_ZONE =');
  const end = INDEX.indexOf('function receiptDateLabel');
  assert.ok(start > 0 && end > start, 'the client formatter exists');
  const sandbox = { Intl, Date, Number, isNaN, String };
  vm.createContext(sandbox);
  vm.runInContext(INDEX.slice(start, end) + '\n;displayDateTime;', sandbox);
  return sandbox.displayDateTime;
}

test('1. the canonical string: 14:07:04Z is 3:07:04 PM in Lagos, labelled WAT', function () {
  assert.strictEqual(KxTime.DISPLAY_TIME_ZONE, 'Africa/Lagos');
  assert.strictEqual(KxTime.DISPLAY_TIME_ZONE_LABEL, 'WAT');
  assert.strictEqual(KxTime.formatDisplayDateTime(INSTANT), EXPECTED);
});

test('2. the conversion comes from the timezone database, not from arithmetic', function () {
  // 23:30 UTC is already the NEXT DAY in Lagos; an offset added to a display value
  // would get the date wrong, and so would a UTC form with a "+1" label.
  assert.strictEqual(KxTime.formatDisplayDateTime('2026-12-06T23:30:00Z'), '07 Dec 2026, 12:30:00 AM WAT');
  assert.strictEqual(KxTime.formatDisplayDateTime('2026-12-06T00:00:00Z'), '06 Dec 2026, 1:00:00 AM WAT');
  assert.strictEqual(KxTime.formatDisplayDateTime('2026-12-06T11:59:59Z'), '06 Dec 2026, 12:59:59 PM WAT');
  assert.strictEqual(KxTime.formatDisplayDateTime('2026-12-06T12:00:00Z'), '06 Dec 2026, 1:00:00 PM WAT');
  const source = fs.readFileSync(path.join(ROOT, 'services', 'KxTime.js'), 'utf8');
  // The zone reaches Intl by NAME (a resolved zone object), never as a number:
  // a hand-rolled offset cannot know about a DST transition.
  assert.match(source, /timeZone: (timeZone|resolved\.timeZone)/, 'the zone is handed to Intl');
  assert.match(source, /const SANDBOX_TIME_ZONE = 'Europe\/Amsterdam';/, 'the sandbox zone is a real IANA zone');
  assert.ok(!/3600|60 \* 60|\+\s*1\s*\*\s*60/.test(source), 'no hand-rolled +1 offset');
});

test('3. the process timezone cannot change the output', function () {
  const saved = process.env.TZ;
  const outputs = [];
  try {
    ['UTC', 'America/New_York', 'Asia/Tokyo', 'Africa/Lagos'].forEach(function (zone) {
      process.env.TZ = zone;
      // A fresh require cache entry is not needed: Intl resolves the zone per call,
      // but the process env is what a naive implementation would have used.
      outputs.push(require('../services/KxTime').formatDisplayDateTime(INSTANT));
    });
  } finally {
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
  }
  outputs.forEach(function (value) { assert.strictEqual(value, EXPECTED); });
});

test('4. the client formatter is byte-for-byte equivalent to the server one', function () {
  const client = loadClientFormatter();
  [
    INSTANT, '2026-12-06T23:30:00Z', '2026-12-06T00:00:00Z', '2026-12-06T11:59:59Z',
    '2026-12-06T12:00:00Z', '2026-06-01T23:59:59Z', '2026-01-02T03:04:05Z'
  ].forEach(function (instant) {
    assert.strictEqual(client(instant), KxTime.formatDisplayDateTime(instant), instant);
  });
  assert.strictEqual(client(INSTANT), EXPECTED);
  assert.strictEqual(client(null), '');
  assert.strictEqual(client('not a date'), '');
});

test('5. the withdrawal email prints the canonical instant (HTML and plain text)', function () {
  const mail = Emails.buildWithdrawalStatusEmail({
    amount: 150, id: 61, status: 'completed', address: 'TXyzExample000000000000000000000001',
    createdAt: INSTANT, receiptUrl: 'https://kalderix.co/receipt/tok', receiptReference: 'RCPT-DDD0F9E4F1'
  });
  assert.ok(mail.html.includes(EXPECTED), 'the HTML part');
  assert.ok(mail.text.includes(EXPECTED), 'the text part');
  assert.ok(!/\bUTC\b/.test(mail.html), 'no UTC left on a customer surface');
  assert.ok(!/\bUTC\b/.test(mail.text));
});

test('6. the public receipt page prints the canonical instant, server-rendered', function () {
  const html = Receipts.renderReceiptPage({
    amount: 150, currency: 'USDT', network: 'TRC20',
    reference: 'RCPT-DDD0F9E4F1', recordedAt: INSTANT
  });
  assert.ok(html.includes('>' + EXPECTED + '</time>'), 'the visible text');
  assert.match(html, /datetime="2026-12-06T14:07:04\.751Z"/, 'the machine-readable instant is untouched');
  assert.ok(!/\bUTC\b/.test(html), 'no UTC on the page');
  // The page must be correct WITHOUT scripts: the text is in the markup.
  const withoutScript = html.replace(/<script>[\s\S]*?<\/script>/g, '');
  assert.ok(withoutScript.includes(EXPECTED), 'readable with JavaScript disabled');
});

test('7. the in-app viewer / PDF label uses the same function', function () {
  const start = INDEX.indexOf('function receiptDateLabel(value) {');
  const end = INDEX.indexOf('\n}', start) + 2;
  const source = INDEX.slice(start, end);
  const sandbox = { displayDateTime: KxTime.formatDisplayDateTime };
  vm.createContext(sandbox);
  vm.runInContext(source + '\n;receiptDateLabel;', sandbox);
  assert.strictEqual(sandbox.receiptDateLabel(INSTANT), EXPECTED);
});

test('8. Transaction History renders server timestamps with the same function', function () {
  // The transaction log adopts the server row strictly through displayDateTime();
  // the old call printed the DEVICE zone, which is what made History and the
  // receipt disagree.
  // Server rows are adopted through displayDateTime() on the ONE instant helper
  // (completion when the withdrawal completed, otherwise the request time).
  assert.match(INDEX, /h\.time = withdrawalDisplayInstant\(tx\) \? displayDateTime\(withdrawalDisplayInstant\(tx\)\) : h\.time;/);
  assert.match(INDEX, /time: displayDateTime\(withdrawalDisplayInstant\(tx\) \|\| new Date\(\)\),/);
  // The sandbox withdrawal list too.
  assert.match(INDEX, /time: displayDateTime\(withdrawalDisplayInstant\(w\) \|\| new Date\(\)\)/);
  // No customer-facing record timestamp may fall back to the device zone.
  // Record stamps are the `time:` fields of history entries (and the `h.time =`
  // rewrite when a server row is adopted). None may use the device zone. The
  // admin console's own readouts (`t('admin.*', { time: ... })`) are not customer
  // record stamps and are out of scope.
  const deviceTimeFields = INDEX.split('\n').filter(function (line) {
    return /time:\s*new Date\(/.test(line) && !/admin\./.test(line);
  });
  assert.deepStrictEqual(deviceTimeFields, [], 'a history time: still formats locally');
  assert.ok(!/time:\s*tx\.created_at \? new Date/.test(INDEX), 'a server time: still formats locally');
  assert.ok(!/h\.time\s*=\s*[^;\n]*toLocale/.test(INDEX), 'the adoption rewrite still formats locally');
});

test('9. the receipt list shows the same clock (not a date-only device value)', function () {
  assert.match(INDEX, /const when = displayDateTime\(withdrawalDisplayInstant\(w\)\);/);
  const start = INDEX.indexOf('function renderWithdrawalReceipts()');
  const list = INDEX.slice(start, INDEX.indexOf('\n}', start));
  assert.ok(!/toLocaleDateString|toLocaleTimeString|toLocaleString/.test(list),
    'the receipts list carries no device-zone formatting');
});

test('10. the drawer of time never comes from the receipt or the page load', function () {
  const services = fs.readFileSync(path.join(ROOT, 'services', 'WithdrawalReceipts.js'), 'utf8');
  assert.match(services, /function formatRecordedAt\(value, zone\) \{\s*return formatDisplayDateTime\(value, zone\);/);
  const migration = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '068_withdrawal_receipts.sql'), 'utf8');
  assert.match(migration, /'recorded_at',\s*v_row\.created_at/, 'recorded_at is the withdrawal row');
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const sandboxBranch = server.slice(server.indexOf('async function loadSandboxWithdrawalReceipt'));
  assert.ok(!/new Date\(\)\.toISOString\(\)/.test(sandboxBranch.slice(0, 4000)),
    'the sandbox receipt does not stamp the request time');
  assert.match(sandboxBranch.slice(0, 4000), /recordedAt: data\.completed_at \|\| data\.created_at \|\| null/,
    'the sandbox receipt is dated by the completion, falling back to the request');
});

test('11. nothing in the withdrawal surfaces gained a hardcoded hour shift', function () {
  ['services/KxTime.js', 'services/withdrawalEmails.js', 'services/WithdrawalReceipts.js'].forEach(function (rel) {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/getTime\(\)\s*\+\s*\d{4,}/.test(source), rel + ' adds milliseconds to a time');
    assert.ok(!/setHours\(/.test(source), rel + ' mutates an hour');
  });
});

test('12. the transaction-log merge stamps server rows with the same clock', function () {
  // Execute the REAL merge block (the part of syncWalletFromServer that ingests
  // /api/transactions) and read the rendered string back: this is History.
  const fn = INDEX.slice(INDEX.indexOf('async function syncWalletFromServer()'));
  const fromMerge = fn.slice(fn.indexOf('const depositTxs ='));
  const body = fromMerge.split('if (depositTxs.length) {')[0];

  const APP = { liveData: { history: [] }, depositHistory: [], hasRealDeposit: false };
  const code = 'var APP = scope.APP; var txs = scope.txs;\n' +
    'if (Array.isArray(txs)) {\n' + body + '}\n' +
    ';({ history: APP.liveData.history, depHist: APP.depositHistory });';
  const completed = '2026-12-06T14:07:04.751Z';
  const out = vm.runInNewContext(code, {
    scope: {
      txs: [{ id: 901, type: 'Withdraw', amount: -150, detail: 'To TRJdD9...', created_at: INSTANT, completed_at: completed }],
      APP
    },
    displayDateTime: KxTime.formatDisplayDateTime,
    withdrawalDisplayInstant: function (row) {
      return row.completed_at || row.created_at || row.createdAt || '';
    }
  });
  assert.strictEqual(out.history.length, 1);
  assert.strictEqual(out.history[0].type, 'Withdraw');
  assert.strictEqual(out.history[0].time, EXPECTED, 'History prints the canonical string');

  // Without a completion instant (a row that never completed) it falls back to
  // created_at - the pre-existing behaviour.
  const APP2 = { liveData: { history: [] }, depositHistory: [], hasRealDeposit: false };
  const out2 = vm.runInNewContext(code, {
    scope: { txs: [{ id: 902, type: 'Withdraw', amount: -10, detail: 'To TRJdD9...', created_at: INSTANT }], APP: APP2 },
    displayDateTime: KxTime.formatDisplayDateTime,
    withdrawalDisplayInstant: function (row) {
      return row.completed_at || row.created_at || row.createdAt || '';
    }
  });
  assert.strictEqual(out2.history[0].time, EXPECTED);
});

test('13. the sandbox withdrawal list prints the canonical string', function () {
  const start = INDEX.indexOf('async function syncSandboxWithdrawHistory()');
  const end = INDEX.indexOf('\n}', start) + 2;
  const source = INDEX.slice(start, end);
  const APP = { environment: 'MARKETING_SANDBOX', withdrawHistory: [] };
  const sandbox = {
    APP,
    localStorage: { getItem: () => 'tok' },
    fetch: async () => ({
      ok: true,
      json: async () => [{ amount: 150, address: 'TRJdD9x53p6jHGBSb8hUi5yu9xVPkCxicb', status: 'completed', created_at: INSTANT }]
    }),
    saveData: () => {},
    updateUI: () => {},
    console,
    Date,
    Number,
    displayDateTime: KxTime.formatDisplayDateTime,
    withdrawalDisplayInstant: function (row) {
      return row.completed_at || row.created_at || row.createdAt || '';
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(source + '\n;syncSandboxWithdrawHistory;', sandbox);
  return sandbox.syncSandboxWithdrawHistory().then(function () {
    assert.strictEqual(APP.withdrawHistory[0].time, EXPECTED);
  });
});
