'use strict';

/**
 * COMPLETED-WITHDRAWAL RECEIPT ACCESS - regression suite.
 *
 * The flow has two halves and this file pins the client half, because the server
 * half (completed-only eligibility, unguessable token, no money movement) was
 * already correct and is re-asserted at the bottom.
 *
 * Failure modes this suite exists for (each assertion below is written so it
 * fails against the code that shipped before this change):
 *   1. The controls were only populated by the withdraw dialog's LAST step or by
 *      navigating to the Activity view, so a payout the platform had already
 *      completed stayed invisible for the whole session;
 *   2. they lived INSIDE #withdrawForm, so a customer who opens the dialog and
 *      gets the withdrawal-security-verification screen saw no receipt at all -
 *      exactly the customer who "cannot currently open the withdrawal dialog";
 *   3. the client trusted a single boolean, so a completed row that arrived
 *      without the flag (an instance that predates it during a rolling deploy,
 *      or a proxied response) was filtered away;
 *   4. the buttons were 32px tall, under the 44px tap target the rest of the
 *      app enforces.
 *
 * The functions under test are the REAL ones extracted from public/index.html
 * and executed in a vm, not a re-implementation.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

/** The whole receipts block: its banner through the sandbox sync helper. */
function receiptsSource() {
  const start = INDEX.indexOf('// ============ WITHDRAWAL RECEIPTS ============');
  assert.ok(start > 0, 'the receipts block must exist');
  const end = INDEX.indexOf('async function syncSandboxWithdrawHistory()', start);
  assert.ok(end > start, 'the block must end at syncSandboxWithdrawHistory');
  return INDEX.slice(start, end);
}

function makeNode(id) {
  return { id: id, innerHTML: '', style: { display: 'none' }, textContent: '' };
}

/**
 * Build the sandbox with the REAL block evaluated in it. `fetchImpl` stands in
 * for the network only - the filtering, rendering and error handling are the
 * shipped code.
 */
function loadReceipts(options) {
  const opts = options || {};
  const nodes = {};
  ['withdrawReceiptsSection', 'withdrawReceiptsList', 'activityReceiptsSection', 'activityReceiptsList']
    .forEach(function (id) { nodes[id] = makeNode(id); });
  const toasts = [];
  const calls = [];
  const sandbox = {
    APP: { receiptRows: [], environment: opts.environment || 'PRODUCTION' },
    localStorage: { getItem: function (k) { return k === 'jwt_token' ? 'test-token' : null; } },
    document: { getElementById: function (id) { return nodes[id] || null; } },
    t: function (key, vars) { return vars ? key + ' ' + JSON.stringify(vars) : key; },
    appLocale: function () { return 'en-US'; },
    escapeHtml: function (v) {
      return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    },
    showToast: function (msg, type) { toasts.push({ msg: msg, type: type }); },
    console: { warn: function () {} },
    fetch: function (url, init) {
      calls.push({ url: url, init: init || null });
      return (opts.fetchImpl || function () {
        return Promise.resolve({ ok: true, json: function () { return Promise.resolve([]); } });
      })(url, init);
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(receiptsSource() + '\n;this.__api = { withdrawalHasReceipt, renderWithdrawalReceipts, loadWithdrawalReceipts };', sandbox);
  return { api: sandbox.__api, sandbox: sandbox, nodes: nodes, toasts: toasts, calls: calls };
}

function historyResponse(rows) {
  return function () {
    return Promise.resolve({ ok: true, json: function () { return Promise.resolve(rows); } });
  };
}

// ---------------------------------------------------------------------------
// The eligibility decision
// ---------------------------------------------------------------------------

test('1. the server flag is authoritative when it is present', function () {
  const api = loadReceipts().api;
  assert.strictEqual(api.withdrawalHasReceipt({ id: 1, status: 'completed', receiptAvailable: true }), true);
  // An explicit false is never overridden - a pending/approved/rejected/sandbox
  // row must never show a button the API would refuse.
  assert.strictEqual(api.withdrawalHasReceipt({ id: 2, status: 'completed', receiptAvailable: false }), false);
  assert.strictEqual(api.withdrawalHasReceipt({ id: 3, status: 'approved', receiptAvailable: false }), false);
});

test('2. a completed row still qualifies when the flag is absent (rolling deploy / proxy)', function () {
  const api = loadReceipts().api;
  assert.strictEqual(api.withdrawalHasReceipt({ id: 1, status: 'completed' }), true);
  assert.strictEqual(api.withdrawalHasReceipt({ id: 1, status: 'COMPLETED ' }), true);
  assert.strictEqual(api.withdrawalHasReceipt({ id: 1, status: 'completed', receiptAvailable: null }), true);
  assert.strictEqual(api.withdrawalHasReceipt({ id: 1, status: 'completed', receiptAvailable: undefined }), true);
});

test('3. nothing else ever qualifies', function () {
  const api = loadReceipts().api;
  ['pending', 'approved', 'rejected', 'processing', ''].forEach(function (status) {
    assert.strictEqual(api.withdrawalHasReceipt({ id: 1, status: status }), false, status);
  });
  assert.strictEqual(api.withdrawalHasReceipt(null), false);
  assert.strictEqual(api.withdrawalHasReceipt(undefined), false);
  assert.strictEqual(api.withdrawalHasReceipt({}), false);
});

// ---------------------------------------------------------------------------
// Loading + rendering
// ---------------------------------------------------------------------------

test('4. a completed row without the flag still renders the receipt control in BOTH hosts', async function () {
  const ctx = loadReceipts({ fetchImpl: historyResponse([
    { id: 9101, amount: 750.5, status: 'completed', created_at: '2026-12-04T10:00:00.000Z' },
    { id: 9102, amount: 300, status: 'approved', created_at: '2026-12-04T11:00:00.000Z', receiptAvailable: false }
  ]) });
  await ctx.api.loadWithdrawalReceipts();
  assert.strictEqual(ctx.sandbox.APP.receiptRows.length, 1, 'only the completed row');
  assert.strictEqual(ctx.sandbox.APP.receiptRows[0].id, 9101);
  ['withdrawReceiptsSection', 'activityReceiptsSection'].forEach(function (id) {
    assert.strictEqual(ctx.nodes[id].style.display, 'block', id + ' must be shown');
  });
  ['withdrawReceiptsList', 'activityReceiptsList'].forEach(function (id) {
    const html = ctx.nodes[id].innerHTML;
    assert.match(html, /750\.50/, id + ' renders the amount');
    assert.match(html, /openWithdrawalReceipt\(9101\)/, id + ' renders View Receipt');
    assert.ok(!/shareWithdrawalReceipt|copyWithdrawalReceiptLink/.test(html), id + ' has no per-row share/copy');
    assert.strictEqual((html.match(/<button/g) || []).length, 1, id + ' renders exactly one action');
    assert.ok(!/9102/.test(html), id + ' never renders the approved row');
  });
});

test('5. a pending-only history leaves both hosts hidden (no dead button)', async function () {
  const ctx = loadReceipts({ fetchImpl: historyResponse([
    { id: 1, amount: 100, status: 'pending', created_at: '2026-12-04T10:00:00.000Z', receiptAvailable: false }
  ]) });
  await ctx.api.loadWithdrawalReceipts();
  assert.strictEqual(ctx.sandbox.APP.receiptRows.length, 0);
  assert.strictEqual(ctx.nodes.withdrawReceiptsSection.style.display, 'none');
  assert.strictEqual(ctx.nodes.activityReceiptsSection.style.display, 'none');
});

test('6. a failed read never leaves stale buttons behind', async function () {
  const ctx = loadReceipts({
    fetchImpl: function () { return Promise.resolve({ ok: false, json: function () { return Promise.resolve({}); } }); }
  });
  ctx.sandbox.APP.receiptRows = [{ id: 9101 }];
  await ctx.api.loadWithdrawalReceipts();
  assert.strictEqual(ctx.sandbox.APP.receiptRows.length, 0);
  assert.strictEqual(ctx.nodes.activityReceiptsList.innerHTML, '');
});

test('7. the row action is a 44px tap target and the row carries no large buttons', function () {
  const block = receiptsSource();
  const buttons = block.match(/<button[^>]*onclick="openWithdrawalReceipt\([^>]*>/g) || [];
  assert.strictEqual(buttons.length, 1, 'ONE action per rendered row');
  // The size lives in the stylesheet now (the row needs no inline style).
  const css = INDEX.slice(INDEX.indexOf('.receipt-item-view{'), INDEX.indexOf('.receipt-item-view{') + 400);
  assert.match(css, /min-height:44px/, 'the row action is a 44px target');
  assert.ok(!/shareWithdrawalReceipt|copyWithdrawalReceiptLink/.test(block), 'no per-row share/copy markup');
});

// ---------------------------------------------------------------------------
// Where it is reachable from
// ---------------------------------------------------------------------------

test('8. the dialog section is a sibling of the form, so the verification screen carries it', function () {
  const modalStart = INDEX.indexOf('id="withdrawModal"');
  const formStart = INDEX.indexOf('id="withdrawForm"');
  const sectionStart = INDEX.indexOf('id="withdrawReceiptsSection"');
  const kycStart = INDEX.indexOf('id="withdrawKycRequired"');
  assert.ok(modalStart > 0 && formStart > modalStart && sectionStart > formStart && kycStart > sectionStart,
    'the dialog, the form, the receipts and the verification screen are in document order');
  // The form closes before the receipts section begins: the section is NOT a
  // descendant, so hiding the form cannot hide an already-completed payout.
  const formAndSection = INDEX.slice(formStart, sectionStart);
  const opens = (formAndSection.match(/<div\b/g) || []).length;
  const closes = (formAndSection.match(/<\/div>/g) || []).length;
  assert.strictEqual(opens, closes, 'every div opened inside the form slice is closed before the receipts section');
});

test('9. opening the withdraw dialog loads the receipts BEFORE any gate can return', function () {
  const start = INDEX.indexOf('async function openWithdrawModal()');
  const end = INDEX.indexOf('function closeWithdrawModal()');
  assert.ok(start > 0 && end > start);
  const fn = INDEX.slice(start, end);
  const loadAt = fn.indexOf('loadWithdrawalReceipts');
  const firstGateAt = fn.indexOf('FIRST-DEPOSIT PRIORITY');
  const kycAt = fn.indexOf("kycRes");
  assert.ok(loadAt > 0, 'the dialog still loads receipts');
  assert.ok(firstGateAt > loadAt, 'the load precedes the first-deposit gate');
  assert.ok(kycAt > loadAt, 'the load precedes the verification capability check');
  // And the section is no longer only populated on the success path: the old
  // call at the very end of the function must not be the ONLY one.
  const calls = fn.split('loadWithdrawalReceipts').length - 1;
  assert.ok(calls >= 2, 'loaded up-front as well as on the success path');
});

test('10. a production session loads receipts once the wallet sync lands', function () {
  const start = INDEX.indexOf('async function syncWalletFromServer');
  const end = INDEX.indexOf('// MARKETING_SANDBOX only: reconcile the withdraw-modal');
  assert.ok(start > 0 && end > start, 'syncWalletFromServer bounds');
  const fn = INDEX.slice(start, INDEX.indexOf('async function initApp'));
  assert.match(fn, /loadWithdrawalReceipts/, 'the session sync populates the receipts');
  assert.match(fn, /typeof loadWithdrawalReceipts === 'function'/, 'guarded against block ordering');
});

test('11. the Activity view still refreshes them on navigation', function () {
  const start = INDEX.indexOf('function showView(');
  const fn = INDEX.slice(start, start + 6000);
  assert.match(fn, /view === 'activity'[\s\S]{0,120}loadWithdrawalReceipts/);
});

// ---------------------------------------------------------------------------
// Server contract unchanged (this change is display-only)
// ---------------------------------------------------------------------------

test('12. eligibility is still completed-only, server side', function () {
  const start = SERVER.indexOf('app.get(\'/api/withdraw/history\'');
  assert.ok(start > 0);
  const route = SERVER.slice(start, start + 1400);
  assert.match(route, /receiptAvailable:\s*WithdrawalReceipts\.isReceiptEligible\(row, ENV_PRODUCTION\)/);
  assert.match(route, /Cache-Control', 'no-store'/);
  assert.ok(!/token\s*:/.test(route), 'the public token is never a field of the list response');

  const module = fs.readFileSync(path.join(ROOT, 'services', 'WithdrawalReceipts.js'), 'utf8');
  assert.match(module, /String\(withdrawal\.status \|\| ''\)\.trim\(\)\.toLowerCase\(\) === 'completed'/,
    'the server still requires completed');
  assert.match(module, /isSandboxEnvironment/, 'sandbox withdrawals still never qualify');
});

test('13. minting is still scoped to the caller and refuses non-completed rows', function () {
  const start = SERVER.indexOf('app.post(\'/api/withdrawals/:id/receipt\'');
  assert.ok(start > 0);
  const route = SERVER.slice(start, start + 1800);
  assert.match(route, /\.eq\('user_id', req\.user\.id\)/, 'caller-scoped');
  assert.match(route, /!== 'completed'/, 'refuses a non-completed row before minting');
  assert.match(route, /RECEIPT_NOT_AVAILABLE/);
  // No financial call in the receipt path.
  assert.ok(!/updateWallet|rpc\('record_trade|credit_payment|withdrawals'\)\.update/.test(route),
    'minting a receipt moves no money and changes no withdrawal');
});

test('14. the receipt module writes no wallet, trade or withdrawal row', function () {
  const module = fs.readFileSync(path.join(ROOT, 'services', 'WithdrawalReceipts.js'), 'utf8');
  assert.ok(!/from\('wallets'\)|from\('trades'\)|live_balance|bonus_balance/.test(module));
  assert.ok(!/from\('withdrawals'\)\.(?:update|insert|delete)/.test(module),
    'the module only reads the withdrawal through the RPC');
  assert.match(module, /This module moves NO money/, 'the contract is documented in the module');
});
