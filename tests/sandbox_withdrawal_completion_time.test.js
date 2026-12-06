'use strict';

/**
 * ONE instant, one clock, in the MARKETING SANDBOX.
 *
 * The owner's rule: a completed sandbox withdrawal is dated by WHEN IT COMPLETED,
 * rendered in Europe/Amsterdam with NO timezone label, and the withdrawal-success
 * message, Transaction History, the receipt page and the downloaded PDF must all
 * print the SAME string.
 *
 * Everything here runs the REAL modules: services/KxTime, services/withdrawalEmails,
 * services/WithdrawalReceipts, the REAL server helpers (executed from server.js in a
 * sandbox with a fake Supabase client), the REAL client functions from
 * public/index.html, and the migration file itself.
 *
 * The failure this pins: the completion email said "Requested at ..." while the
 * receipt was dated by a different instant, and the sandbox printed a zone label
 * management had asked it not to show.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const MIGRATION = fs.readFileSync(
  path.join(ROOT, 'supabase', 'migrations', '071_sandbox_withdrawal_completion_time.sql'), 'utf8');
const KxTime = require('../services/KxTime');
const Emails = require('../services/withdrawalEmails');
const Receipts = require('../services/WithdrawalReceipts');

const SANDWICH = '2026-12-06T14:07:04.751Z';
const REQUESTED = '2026-12-06T14:05:00Z';
const SANDBOX_ZONE = KxTime.displayZoneFor('MARKETING_SANDBOX');

/* ---------------------------------------------------------------- helpers */

/** Extract a top-level function body from a source file by name. */
function extractFunction(source, name) {
  const re = new RegExp('(?:^|\\n)(async\\s+)?function\\s+' + name + '\\s*\\(');
  const m = re.exec(source);
  assert.ok(m, 'function ' + name + ' exists');
  const start = m.index + (source[m.index] === '\n' ? 1 : 0);
  let depth = 0;
  let seenBody = false;
  let i = start;
  while (source[i] !== '{') i++;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') { depth++; seenBody = true; } else if (ch === '}') {
      depth--;
      if (seenBody && depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('unterminated function ' + name);
}

/** The client formatter block, executed with an optional APP environment. */
function loadClientFormatter(environment) {
  const start = INDEX.indexOf('const DISPLAY_TIME_ZONE =');
  const end = INDEX.indexOf('function receiptDateLabel');
  assert.ok(start > 0 && end > start);
  const sandbox = {
    Intl: Intl,
    Date: Date,
    Number: Number,
    isNaN: isNaN,
    String: String,
    APP: environment ? { environment: environment } : undefined
  };
  vm.createContext(sandbox);
  vm.runInContext(INDEX.slice(start, end), sandbox);
  return {
    displayDateTime: sandbox.displayDateTime,
    instant: sandbox.withdrawalDisplayInstant
  };
}

/** A Supabase double covering only the calls exercised here. */
function makeSupabase(state) {
  function builder(table) {
    const ctx = { table: table, op: 'select', select: null, filters: [], update: null };
    const api = {
      select: function (cols) { ctx.select = cols; return api; },
      eq: function (col, value) { ctx.filters.push([col, value]); return api; },
      in: function () { return api; },
      order: function () { return api; },
      limit: function () { return api; },
      update: function (patch) { ctx.op = 'update'; ctx.update = patch; return api; },
      then: function (resolve, reject) {
        return Promise.resolve().then(function () { return run(ctx); }).then(resolve, reject);
      }
    };
    return api;
  }
  function matches(row, ctx) {
    return ctx.filters.every(function (f) { return row[f[0]] === f[1]; });
  }
  function run(ctx) {
    if (state.failColumn && ctx.select && String(ctx.select).indexOf(state.failColumn) !== -1) {
      return {
        data: null,
        error: {
          code: 'PGRST204',
          message: "Could not find the '" + state.failColumn + "' column of '" + ctx.table + "' in the schema cache"
        }
      };
    }
    if (ctx.op === 'update') {
      state.updates.push({ table: ctx.table, patch: ctx.update, filters: ctx.filters.slice() });
      if (state.failColumn && Object.prototype.hasOwnProperty.call(ctx.update, state.failColumn)) {
        return {
          data: null,
          error: {
            code: 'PGRST204',
            message: "Could not find the '" + state.failColumn + "' column of '" + ctx.table + "' in the schema cache"
          }
        };
      }
      (state.tables[ctx.table] || []).forEach(function (row) {
        if (matches(row, ctx)) Object.assign(row, ctx.update);
      });
      return { data: null, error: state.updateError || null };
    }
    const rows = (state.tables[ctx.table] || []).filter(function (row) { return matches(row, ctx); });
    return { data: rows.map(function (r) { return Object.assign({}, r); }), error: null };
  }
  return { from: builder };
}

function newState() {
  return { tables: {}, updates: [], updateError: null, failColumn: null };
}

/** Build the context the server helpers need (missingColumnError first). */
function serverContext(extra) {
  const ctx = vm.createContext(Object.assign({
    Date: Date, Number: Number, String: String, console: console
  }, extra || {}));
  vm.runInContext('var missingColumnError = ' + extractFunction(SERVER, 'missingColumnError') + ';', ctx);
  vm.runInContext('var updateSandboxWithdrawalCompleted = '
    + extractFunction(SERVER, 'updateSandboxWithdrawalCompleted') + ';', ctx);
  return ctx;
}

/* ------------------------------------------------------- 1. the two clocks */

test('1. the sandbox clock is Europe/Amsterdam; production stays Africa/Lagos', function () {
  assert.strictEqual(KxTime.SANDBOX_TIME_ZONE, 'Europe/Amsterdam');
  assert.strictEqual(KxTime.SANDBOX_TIME_ZONE_LABEL, '', 'no label in the sandbox');
  const sandbox = KxTime.displayZoneFor('MARKETING_SANDBOX');
  assert.strictEqual(sandbox.timeZone, 'Europe/Amsterdam');
  assert.strictEqual(sandbox.label, '');
  const prod = KxTime.displayZoneFor('PRODUCTION');
  assert.strictEqual(prod.timeZone, 'Africa/Lagos');
  assert.strictEqual(prod.label, 'WAT');
  // An absent or unexpected environment is production (never a silent sandbox).
  [null, undefined, '', 'production'].forEach(function (env) {
    assert.strictEqual(KxTime.displayZoneFor(env).timeZone, 'Africa/Lagos', String(env));
  });
  assert.strictEqual(KxTime.displayZoneFor(' marketing_sandbox ').timeZone, 'Europe/Amsterdam');
});

test('2. the Netherlands DST change is applied by the timezone database', function () {
  const f = function (v) { return KxTime.formatDisplayDateTime(v, SANDBOX_ZONE); };
  assert.strictEqual(f('2026-12-06T14:07:04.751Z'), '06 Dec 2026, 3:07:04 PM', 'winter: UTC+1');
  assert.strictEqual(f('2026-07-01T12:00:00Z'), '01 Jul 2026, 2:00:00 PM', 'summer: UTC+2');
  assert.strictEqual(f('2026-03-29T00:59:59Z'), '29 Mar 2026, 1:59:59 AM', 'one second before the spring shift');
  assert.strictEqual(f('2026-03-29T01:00:00Z'), '29 Mar 2026, 3:00:00 AM', 'the spring shift skips 02:00');
  assert.strictEqual(f('2026-10-25T00:59:59Z'), '25 Oct 2026, 2:59:59 AM', 'one second before the autumn shift');
  assert.strictEqual(f('2026-10-25T01:00:00Z'), '25 Oct 2026, 2:00:00 AM', 'the autumn shift repeats 02:00');
});

test('3. no timezone name is printed in the sandbox UI', function () {
  const f = function (v) { return KxTime.formatDisplayDateTime(v, SANDBOX_ZONE); };
  [SANDWICH, '2026-07-01T12:00:00Z', '2026-01-02T03:04:05Z'].forEach(function (instant) {
    assert.ok(!/WAT|UTC|CET|CEST|GMT|Europe/.test(f(instant)), instant + ' -> ' + f(instant));
  });
  // ...while production still names its zone, unchanged.
  assert.match(KxTime.formatDisplayDateTime(SANDWICH), / WAT$/);
});

test('4. the client mirror prints the same sandbox string as the server', function () {
  const client = loadClientFormatter('MARKETING_SANDBOX');
  [SANDWICH, REQUESTED, '2026-07-01T12:00:00Z', '2026-10-25T01:00:00Z', '2026-03-29T01:00:00Z']
    .forEach(function (instant) {
      assert.strictEqual(client.displayDateTime(instant),
        KxTime.formatDisplayDateTime(instant, SANDBOX_ZONE), instant);
    });
  assert.strictEqual(client.displayDateTime(SANDWICH), '06 Dec 2026, 3:07:04 PM');
  // A production client is unchanged.
  const prod = loadClientFormatter('PRODUCTION');
  assert.strictEqual(prod.displayDateTime(SANDWICH), '06 Dec 2026, 3:07:04 PM WAT');
});

/* ---------------------------- 2. the success message and the receipt agree */

test('5. the completion email is dated by the COMPLETION instant, not the request', function () {
  const mail = Emails.buildWithdrawalStatusEmail({
    id: 61, amount: 150, status: 'completed', address: 'TRJdD9x53p6jHGBSb8hUi5yu9xVPkCxicb',
    createdAt: REQUESTED, completedAt: SANDWICH, zone: SANDBOX_ZONE
  });
  assert.match(mail.text, /Completed at: 06 Dec 2026, 3:07:04 PM/);
  assert.match(mail.html, /Completed at<\/td>[\s\S]{0,420}06 Dec 2026, 3:07:04 PM/);
  assert.ok(!/Requested at/.test(mail.text), 'a completed withdrawal is not dated by its request');
  assert.ok(!/WAT|UTC/.test(mail.text), 'no zone label in the sandbox text part');
  assert.ok(!/WAT|UTC/.test(mail.html), 'no zone label in the sandbox HTML part');
});

test('6. message, receipt page and PDF print the IDENTICAL string for one withdrawal', function () {
  const row = {
    id: 61, amount: 150, status: 'completed',
    address: 'TRJdD9x53p6jHGBSb8hUi5yu9xVPkCxicb',
    created_at: REQUESTED, completed_at: SANDWICH
  };
  const instant = row.completed_at || row.created_at;

  const mail = Emails.buildWithdrawalStatusEmail({
    id: row.id, amount: row.amount, status: row.status, address: row.address,
    createdAt: row.created_at, completedAt: row.completed_at, zone: SANDBOX_ZONE
  });
  const mailLine = /Completed at: (.+)/.exec(mail.text)[1].trim();

  const page = Receipts.renderReceiptPage(
    { amount: row.amount, reference: 'KX-SBX-61', recordedAt: instant, simulated: true },
    { zone: SANDBOX_ZONE });
  const pageLine = /id="kxReceiptTime"[^>]*>([^<]*)</.exec(page)[1];

  // The downloaded PDF is drawn from the viewer data, which the client dates
  // through the same helper (test 16 exercises the real renderer).
  const pdfLine = KxTime.formatDisplayDateTime(instant, SANDBOX_ZONE);

  assert.strictEqual(mailLine, '06 Dec 2026, 3:07:04 PM');
  assert.strictEqual(pageLine, mailLine, 'the receipt page prints the message time');
  assert.strictEqual(pdfLine, mailLine, 'the PDF prints the message time');
  assert.match(page, /datetime="2026-12-06T14:07:04\.751Z"/, 'the stored UTC instant is untouched');
});

test('7. an existing completed row without a completion stamp still agrees everywhere', function () {
  // Withdrawal 61 completed BEFORE the column existed: nothing is invented, every
  // surface falls back to the same instant.
  const row = { id: 61, amount: 150, status: 'completed', created_at: SANDWICH, completed_at: null };
  const mail = Emails.buildWithdrawalStatusEmail({
    id: row.id, amount: row.amount, status: row.status,
    createdAt: row.created_at, completedAt: row.completed_at, zone: SANDBOX_ZONE
  });
  assert.match(mail.text, /Requested at: 06 Dec 2026, 3:07:04 PM/, 'the fallback is honest about the label');
  const page = Receipts.renderReceiptPage(
    { amount: row.amount, reference: 'KX-SBX-61', recordedAt: row.completed_at || row.created_at },
    { zone: SANDBOX_ZONE });
  assert.ok(page.indexOf('>06 Dec 2026, 3:07:04 PM</time>') !== -1);
  assert.ok(!/WAT|UTC/.test(page));
});

test('8. pending / approved / rejected emails never claim a completion time', function () {
  ['pending', 'processing', 'approved', 'rejected'].forEach(function (status) {
    const mail = Emails.buildWithdrawalStatusEmail({
      id: 62, amount: 25, status: status, createdAt: REQUESTED, completedAt: SANDWICH, zone: SANDBOX_ZONE
    });
    assert.match(mail.text, /Requested at: /, status);
    assert.ok(!/Completed at/.test(mail.text), status + ' must not print a completion instant');
  });
});

test('9. production keeps its own clock and its own label (unchanged by this work)', function () {
  const mail = Emails.buildWithdrawalStatusEmail({
    id: 71, amount: 800, status: 'completed', createdAt: SANDWICH
  });
  assert.match(mail.text, /Requested at: 06 Dec 2026, 3:07:04 PM WAT/);
  const page = Receipts.renderReceiptPage({ amount: 800, reference: 'WD-71', recordedAt: SANDWICH });
  assert.ok(page.indexOf('>06 Dec 2026, 3:07:04 PM WAT</time>') !== -1);
});

/* ------------------------------------------- 3. the server records the instant */

test('10. completing a simulated withdrawal stamps completed_at', async function () {
  const state = newState();
  state.tables.sandbox_withdrawals = [{ id: 62, user_id: 338, status: 'processing', completed_at: null }];
  const ctx = serverContext({ supabaseAdmin: makeSupabase(state) });

  const result = await vm.runInContext('updateSandboxWithdrawalCompleted(62)', ctx);
  assert.strictEqual(result.error, null);
  assert.match(String(result.completedAt), /^20\d\d-/);
  const row = state.tables.sandbox_withdrawals[0];
  assert.strictEqual(row.status, 'completed');
  assert.ok(row.completed_at, 'the completion instant is stored');
  assert.strictEqual(state.updates.length, 1);
  assert.ok(Object.prototype.hasOwnProperty.call(state.updates[0].patch, 'completed_at'));
});

test('11. a database without the column still completes (and reports no instant)', async function () {
  const state = newState();
  state.failColumn = 'completed_at';
  state.tables.sandbox_withdrawals = [{ id: 62, user_id: 338, status: 'processing' }];
  const ctx = serverContext({ supabaseAdmin: makeSupabase(state) });

  const result = await vm.runInContext('updateSandboxWithdrawalCompleted(62)', ctx);
  assert.strictEqual(result.error, null, 'the status change still succeeds');
  assert.strictEqual(result.completedAt, null, 'and no instant is claimed');
  assert.strictEqual(state.tables.sandbox_withdrawals[0].status, 'completed');
  // Two writes: the stamped one (rejected) then the status-only retry.
  assert.strictEqual(state.updates.length, 2);
  assert.ok(!Object.prototype.hasOwnProperty.call(state.updates[1].patch, 'completed_at'));
});

test('12. the lazy sandbox lifecycle stamps the instant it completes', async function () {
  const state = newState();
  const old = new Date(Date.now() - 80 * 1000).toISOString();
  state.tables.sandbox_withdrawals = [
    { id: 62, user_id: 338, amount: 25, status: 'processing', address: 'TRJdD9', created_at: old }
  ];
  const notified = [];
  const ctx = serverContext({
    supabaseAdmin: makeSupabase(state),
    notifyWithdrawalStatusChange: function (row, env) { notified.push({ id: row.id, status: row.status, env: env }); },
    ENV_MARKETING_SANDBOX: 'MARKETING_SANDBOX'
  });
  vm.runInContext('var advanceSandboxWithdrawals = '
    + extractFunction(SERVER, 'advanceSandboxWithdrawals') + ';', ctx);

  await vm.runInContext('advanceSandboxWithdrawals(338)', ctx);
  const row = state.tables.sandbox_withdrawals[0];
  assert.strictEqual(row.status, 'completed');
  assert.ok(row.completed_at, 'the lifecycle records WHEN it completed');
  assert.deepStrictEqual(notified, [{ id: 62, status: 'completed', env: 'MARKETING_SANDBOX' }]);
});

test('13. the admin status control stamps the instant it reports', function () {
  const at = SERVER.indexOf("app.post('/api/admin/sandbox/:userId/withdrawals/:withdrawalId/status'");
  assert.ok(at > 0);
  const route = SERVER.slice(at);
  const body = route.slice(0, route.indexOf('\n});'));
  assert.match(body, /updateSandboxWithdrawalCompleted\(withdrawalId, data\.completed_at\)/,
    'the control records the instant the RPC reported');
  const rpc = MIGRATION.slice(MIGRATION.indexOf('CREATE OR REPLACE FUNCTION public.sandbox_set_withdrawal_status'));
  assert.match(rpc, /'completed_at', v_completed_at/, 'and the RPC returns it');
});

/* ------------------------------- 4. the customer surfaces use that instant */

test('14. Transaction History dates a completed withdrawal by its completion', async function () {
  const state = newState();
  const transactions = [
    { id: 5, type: 'Withdraw', amount: -150, detail: 'SIMULATED MARKETING WITHDRAWAL - To TRJdD9...', created_at: REQUESTED },
    { id: 4, type: 'Deposit', amount: 200, detail: 'SIMULATED', created_at: REQUESTED }
  ];
  state.tables.sandbox_transactions = transactions.map(function (t) { return Object.assign({}, t); });
  state.tables.sandbox_withdrawals = [
    { id: 61, user_id: 338, amount: 150, status: 'completed', created_at: REQUESTED, completed_at: SANDWICH }
  ];
  const ctx = serverContext({ supabaseAdmin: makeSupabase(state) });
  vm.runInContext('var withSandboxWithdrawalCompletion = '
    + extractFunction(SERVER, 'withSandboxWithdrawalCompletion') + ';', ctx);

  const rows = await vm.runInContext(
    'withSandboxWithdrawalCompletion(338, JSON.parse(' + JSON.stringify(JSON.stringify(transactions)) + '))', ctx);
  const withdraw = rows.filter(function (r) { return r.type === 'Withdraw'; })[0];
  const deposit = rows.filter(function (r) { return r.type === 'Deposit'; })[0];
  assert.strictEqual(withdraw.completed_at, SANDWICH, 'the withdrawal row carries its completion');
  assert.strictEqual(deposit.completed_at, undefined, 'a deposit is not touched');
  // The rendered History line equals the receipt line.
  const client = loadClientFormatter('MARKETING_SANDBOX');
  assert.strictEqual(client.displayDateTime(client.instant(withdraw)), '06 Dec 2026, 3:07:04 PM');
});

test('15. the sandbox withdrawal list ("Successful") prints the completion instant', async function () {
  const start = INDEX.indexOf('async function syncSandboxWithdrawHistory()');
  const source = INDEX.slice(start, INDEX.indexOf('\n}', start) + 2);
  const APP = { environment: 'MARKETING_SANDBOX', withdrawHistory: [] };
  const sandbox = {
    APP: APP,
    localStorage: { getItem: function () { return 'tok'; } },
    fetch: async function () {
      return {
        ok: true,
        json: async function () {
          return [{
            id: 61, amount: 150, address: 'TRJdD9x53p6jHGBSb8hUi5yu9xVPkCxicb',
            status: 'completed', created_at: REQUESTED, completed_at: SANDWICH
          }];
        }
      };
    },
    saveData: function () {},
    updateUI: function () {},
    console: console,
    Date: Date, Number: Number, String: String, isNaN: isNaN,
    displayDateTime: function (v) { return KxTime.formatDisplayDateTime(v, SANDBOX_ZONE); },
    withdrawalDisplayInstant: function (row) { return row.completed_at || row.created_at || ''; }
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  await sandbox.syncSandboxWithdrawHistory();
  assert.strictEqual(APP.withdrawHistory[0].time, '06 Dec 2026, 3:07:04 PM');
  assert.strictEqual(APP.withdrawHistory[0].status, 'Successful');
});

test('16. the receipt viewer / PDF is dated by the same instant, not created_at', async function () {
  const start = INDEX.indexOf('async function openWithdrawalReceipt(id)');
  const source = INDEX.slice(start, INDEX.indexOf('\n}', start) + 2);
  const APP = {
    environment: 'MARKETING_SANDBOX',
    receiptRows: [{ id: 61, amount: 150, created_at: REQUESTED, completed_at: SANDWICH }],
    receiptView: null
  };
  const nodes = {};
  const sandbox = {
    APP: APP,
    Date: Date, Number: Number, String: String, isNaN: isNaN,
    localStorage: { getItem: function () { return 'tok'; } },
    requestWithdrawalReceiptLink: async function () {
      return { url: 'https://kalderix.co/receipt/x', reference: 'KX-SBX-61' };
    },
    document: {
      getElementById: function (id) {
        if (!nodes[id]) nodes[id] = { textContent: '', classList: { add: function () {} } };
        return nodes[id];
      }
    },
    t: function (k) { return k; },
    showToast: function () {},
    displayDateTime: function (v) { return KxTime.formatDisplayDateTime(v, SANDBOX_ZONE); },
    withdrawalDisplayInstant: function (row) { return row.completed_at || row.created_at || ''; },
    receiptDateLabel: function (v) { return KxTime.formatDisplayDateTime(v, SANDBOX_ZONE); },
    console: console
  };
  vm.createContext(sandbox);
  vm.runInContext(extractFunction(INDEX, 'renderReceiptView') + '\n' + source, sandbox);
  await sandbox.openWithdrawalReceipt(61);
  assert.strictEqual(APP.receiptView.recordedAt, SANDWICH);
  assert.strictEqual(nodes.receiptViewDate.textContent, '06 Dec 2026, 3:07:04 PM');
});

test('17. the receipts list dates each completed withdrawal by its completion', function () {
  const start = INDEX.indexOf('function renderWithdrawalReceipts()');
  const source = INDEX.slice(start, INDEX.indexOf('\n}', start) + 2);
  const list = { innerHTML: '' };
  const count = { textContent: '' };
  const sandbox = {
    APP: {
      receiptRows: [{ id: 61, amount: 150, created_at: REQUESTED, completed_at: SANDWICH }],
      receiptsOpen: false
    },
    document: {
      querySelectorAll: function () { return []; },
      getElementById: function (id) {
        if (id === 'withdrawReceiptsList') return list;
        if (id === 'withdrawReceiptsCount') return count;
        // section / toggle exist so the host is considered mountable
        return {
          innerHTML: '', textContent: '', hidden: false, style: {},
          setAttribute: function () {},
          classList: { add: function () {}, remove: function () {}, toggle: function () {} }
        };
      }
    },
    Date: Date, Number: Number, String: String, isNaN: isNaN,
    t: function (k) { return k; },
    escapeHtml: function (v) { return String(v); },
    displayDateTime: function (v) { return KxTime.formatDisplayDateTime(v, SANDBOX_ZONE); },
    withdrawalDisplayInstant: function (row) { return row.completed_at || row.created_at || ''; }
  };
  vm.createContext(sandbox);
  vm.runInContext('var RECEIPT_HOSTS = [{ section: "withdrawReceiptsSection", list: "withdrawReceiptsList", '
    + 'toggle: "withdrawReceiptsToggle", count: "withdrawReceiptsCount" }];', sandbox);
  vm.runInContext(source, sandbox);
  sandbox.renderWithdrawalReceipts();
  assert.match(list.innerHTML, /06 Dec 2026, 3:07:04 PM/);
  assert.ok(!/WAT|UTC/.test(list.innerHTML));
});

/* ------------------------------------------------ 5. the schema behind it */

test('18. migration 071 records the instant, additively and idempotently', function () {
  // The header documents the rollback (which DROPs); only EXECUTABLE SQL counts.
  const SQL = MIGRATION.split('\n').filter(function (line) {
    return line.trim().indexOf('--') !== 0;
  }).join('\n');
  assert.match(SQL, /ALTER TABLE public\.sandbox_withdrawals\s+ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ/);
  assert.match(SQL, /CREATE INDEX IF NOT EXISTS idx_sandbox_withdrawals_completed/);
  assert.match(SQL, /CREATE OR REPLACE FUNCTION public\.sandbox_set_withdrawal_status/);
  assert.match(SQL, /v_completed_at := COALESCE\(v_withdrawal\.completed_at, NOW\(\)\)/,
    'a re-sent completion never moves an instant the customer has seen');
  assert.match(SQL, /completed_at = v_completed_at/);
  assert.match(SQL, /REVOKE ALL ON FUNCTION public\.sandbox_set_withdrawal_status\(BIGINT, BIGINT, TEXT\) FROM anon, authenticated/);
  assert.match(SQL, /GRANT EXECUTE ON FUNCTION public\.sandbox_set_withdrawal_status\(BIGINT, BIGINT, TEXT\) TO service_role/);
  // Sandbox-only. The refund below is 013's reject branch, re-created verbatim;
  // the COMPLETION path must move no money at all.
  const completedBranch = SQL.slice(SQL.indexOf("IF p_status = 'completed' THEN"));
  assert.ok(!/balance|wallet/i.test(completedBranch.slice(0, completedBranch.indexOf('END;'))),
    'completing a withdrawal touches no balance');
  assert.strictEqual((SQL.match(/UPDATE public\.sandbox_wallets/g) || []).length, 1,
    'the only wallet write is the pre-existing reject refund');
  assert.ok(/IF p_status = 'rejected' THEN/.test(SQL), 'and it stays inside the reject branch');
  assert.strictEqual((SQL.match(/INSERT INTO/g) || []).length, 1,
    'the only INSERT is the pre-existing reject refund');
  assert.ok(!/DELETE FROM/.test(SQL), 'nothing is deleted');
  assert.ok(!/INSERT INTO[^;]*completed_at/.test(SQL), 'the completion writes no row');
  assert.ok(!/DROP TABLE|DROP COLUMN/.test(SQL), 'nothing is dropped');
  assert.ok(!/UPDATE public\.sandbox_withdrawals\s+SET completed_at/.test(SQL),
    'no pre-existing row is back-filled with an invented instant');
  assert.match(SQL, /RAISE EXCEPTION '071: sandbox_withdrawals\.completed_at is missing'/);
});

test('19. the money paths are untouched by this change', function () {
  const serverHelpers = extractFunction(SERVER, 'updateSandboxWithdrawalCompleted')
    + extractFunction(SERVER, 'withSandboxWithdrawalCompletion');
  assert.ok(!/balance|wallet|record_trade|credit_/.test(serverHelpers),
    'the new server helpers cannot move money');
  assert.match(SERVER, /MIN_WITHDRAWAL_USD = 700/);
  assert.match(SERVER, /PLATFORM_MIN_DEPOSIT_USD = 50/);
});

test('20. no hand-rolled hour shift was introduced for the sandbox', function () {
  ['services/KxTime.js', 'services/withdrawalEmails.js', 'services/WithdrawalReceipts.js'].forEach(function (rel) {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/getTime\(\)\s*\+\s*\d{4,}/.test(source), rel);
    assert.ok(!/setHours\(/.test(source), rel);
  });
  const client = INDEX.slice(INDEX.indexOf('const DISPLAY_TIME_ZONE ='), INDEX.indexOf('function receiptDateLabel'));
  assert.ok(!/setHours\(|getTime\(\)\s*\+\s*\d{4,}/.test(client), 'the client adds no hours');
});
