'use strict';

/**
 * MARKETING SANDBOX dashboard parity.
 *
 * Two customer-visible regressions reported from a recorded sandbox session:
 *
 *  1. The top-level Deposit / Withdraw actions were hidden for a sandbox
 *     account, so the dashboard did not look like the product. They are now
 *     rendered from the SAME markup and the SAME handlers in every environment;
 *     the sandbox routes branch server-side, so nothing can reach a production
 *     wallet or a payment provider.
 *
 *  2. The bot ("trading") widget stayed BLUE ("Ready to start", accent colour)
 *     in the sandbox while production showed the GREEN running state. Root
 *     cause: adoptServerBotState() returned immediately for a sandbox account,
 *     so a SIMULATED session started from the sandbox console was never adopted.
 *     It now goes through the SAME adoptWorkerOwnership()/renderBotState()/
 *     kx-state-pill path production uses - one colour token (--kx-success
 *     #2EBD85), no sandbox-specific shade and no added trading behaviour.
 *
 * The functions under test are extracted from public/index.html and executed in
 * a vm, so these are behavioural pins rather than source-string matches.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

function extractFunction(name) {
  let start = INDEX.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' should exist');
  if (INDEX.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  let i = INDEX.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (; i < INDEX.length; i++) {
    if (INDEX[i] === '{') depth++;
    else if (INDEX[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  assert.ok(end > 0, name + ' should be brace-matchable');
  return INDEX.slice(start, end + 1);
}

function makeEl(id) {
  return { id, style: {}, textContent: '', className: '' };
}

// ===========================================================================
// 1. Top-level Deposit / Withdraw actions in the marketing sandbox
// ===========================================================================
test('1a. the Available card renders both actions for a sandbox account', function () {
  const elements = {
    availableDepositBtn: makeEl('availableDepositBtn'),
    availableWithdrawBtn: makeEl('availableWithdrawBtn')
  };
  const sandbox = { APP: { environment: 'MARKETING_SANDBOX' }, document: { getElementById: (id) => elements[id] || null } };
  vm.createContext(sandbox);
  vm.runInContext(extractFunction('updateAvailableDepositButton'), sandbox);
  sandbox.updateAvailableDepositButton();
  assert.strictEqual(elements.availableDepositBtn.style.display, 'flex', 'Deposit is visible in the sandbox');
  assert.strictEqual(elements.availableWithdrawBtn.style.display, 'flex', 'Withdraw is visible in the sandbox');
});

test('1b. production and an unknown environment render identically', function () {
  for (const environment of ['PRODUCTION', undefined]) {
    const elements = { availableDepositBtn: makeEl('availableDepositBtn'), availableWithdrawBtn: makeEl('availableWithdrawBtn') };
    const sandbox = { APP: { environment }, document: { getElementById: (id) => elements[id] || null } };
    vm.createContext(sandbox);
    vm.runInContext(extractFunction('updateAvailableDepositButton'), sandbox);
    sandbox.updateAvailableDepositButton();
    assert.strictEqual(elements.availableDepositBtn.style.display, 'flex');
    assert.strictEqual(elements.availableWithdrawBtn.style.display, 'flex');
  }
});

test('1c. the action has no environment branch left', function () {
  const code = stripComments(extractFunction('updateAvailableDepositButton'));
  assert.strictEqual(/MARKETING_SANDBOX/.test(code), false, 'no sandbox-specific hiding');
  assert.strictEqual(/'none'/.test(code), false, 'no environment-dependent display value');
});

test('1d. the buttons are the production markup and the production handlers', function () {
  const card = INDEX.slice(INDEX.indexOf('id="availableStatCard"'), INDEX.indexOf('id="availableStatCard"') + 900);
  assert.match(card, /class="stat-actions"/, 'same placement: the Available card action row');
  assert.match(card, /id="availableDepositBtn" class="stat-deposit-btn" onclick="openDepositModal\(\)"/);
  assert.match(card, /id="availableWithdrawBtn" class="stat-deposit-btn stat-withdraw-btn" onclick="openWithdrawModal\(\)"/);
  assert.match(card, /data-i18n="stats.depositCta"/);
  assert.match(card, /data-i18n="sidebar.withdraw"/);
  // Exactly one definition of each handler in the page: no sandbox twin.
  assert.strictEqual((INDEX.match(/function openDepositModal\(/g) || []).length, 1);
  assert.strictEqual((INDEX.match(/function openWithdrawModal\(/g) || []).length, 1);
});

test('1e. a sandbox click still enters the SIMULATED flow only', function () {
  const withdraw = extractFunction('openWithdrawModal');
  assert.match(withdraw, /APP\.environment === 'MARKETING_SANDBOX'/, 'the withdraw modal keeps its sandbox branch');
  assert.match(withdraw, /syncSandboxWithdrawHistory\(\)/);
  const depositVisibility = extractFunction('applyDepositModeVisibility');
  assert.match(depositVisibility, /isSandbox \? 'none' : 'block'/, 'the sandbox gets no funding-route cards');
  // Server side: both money routes branch to the sandbox handlers first.
  const depositRoute = SERVER.indexOf("app.post('/api/payment/create-invoice'");
  const depositBranch = SERVER.indexOf('handleSandboxInvoiceCreate', depositRoute);
  assert.ok(depositBranch > depositRoute, 'sandbox invoice branch exists');
  const legacyDepositBranch = SERVER.indexOf('handleSandboxDepositRequest', SERVER.indexOf("app.post('/api/deposit/request'"));
  assert.ok(legacyDepositBranch > 0, 'the legacy deposit route keeps its sandbox branch');
  const withdrawRoute = SERVER.indexOf("app.post('/api/withdraw/request'");
  const withdrawBranch = SERVER.indexOf('handleSandboxWithdrawRequest', withdrawRoute);
  assert.ok(withdrawBranch > withdrawRoute, 'sandbox withdrawal branch exists');
  assert.ok(withdrawBranch < SERVER.indexOf('MIN_WITHDRAWAL_USD', withdrawRoute), 'the sandbox branch precedes the production minimum');
});

// ===========================================================================
// 2. The bot widget uses the production green in the sandbox
// ===========================================================================
function loadBotUi(options) {
  const opts = options || {};
  const state = {
    intervals: [],
    cleared: [],
    statusFetches: 0,
    walletSyncs: 0,
    equityRefreshes: 0,
    profitPauseChecks: 0,
    statusUpdates: [],
    notices: []
  };
  const sandbox = {
    console: { log: function () {}, warn: function () {}, error: function () {} },
    APP: {
      environment: opts.environment,
      botRunning: !!opts.botRunning,
      botExecutedBy: opts.executedBy || 'unknown',
      botInterval: null,
      workerSyncInterval: null,
      workerSyncInFlight: false,
      botError: false,
      botPaused: false
    },
    localStorage: { getItem: function () { return 'token'; } },
    WORKER_SYNC_INTERVAL_MS: 8000,
    setInterval: function (fn, ms) { state.intervals.push({ fn: fn, ms: ms }); return state.intervals.length; },
    clearInterval: function (id) { state.cleared.push(id); },
    updateStatus: function (running) { state.statusUpdates.push(running); },
    updateUI: function () {},
    updateBotEngineNotice: function (source) { state.notices.push(source); },
    maybeShowProfitPauseModal: function () { state.profitPauseChecks++; },
    syncWalletFromServer: async function () { state.walletSyncs++; },
    scheduleEquityRefresh: function () { state.equityRefreshes++; },
    syncBotSessionWithServer: function () { throw new Error('the UI must never POST a session change here'); },
    fetchBotExecutionStatus: async function () { state.statusFetches++; return opts.status || null; }
  };
  vm.createContext(sandbox);
  vm.runInContext([
    extractFunction('adoptServerBotState'),
    extractFunction('adoptWorkerOwnership'),
    extractFunction('startWorkerSyncLoop'),
    extractFunction('stopWorkerSyncLoop'),
    extractFunction('handleServerSessionEnded'),
    extractFunction('runWorkerSyncTick')
  ].join('\n'), sandbox);
  return { sandbox: sandbox, state: state };
}

test('2a. a running SIMULATED sandbox session adopts the production running state', async function () {
  const h = loadBotUi({ environment: 'MARKETING_SANDBOX', status: { isRunning: true, mode: 'live' } });
  h.sandbox.adoptServerBotState();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.strictEqual(h.sandbox.APP.botRunning, true, 'the widget shows the session as running');
  assert.strictEqual(h.sandbox.APP.botExecutedBy, 'worker', 'via the same ownership path production uses');
  assert.deepStrictEqual(h.state.statusUpdates, [true]);
  assert.deepStrictEqual(h.state.notices, ['worker']);
  assert.strictEqual(h.state.profitPauseChecks, 0, 'sandbox never consults the production profit-pause rule');
  assert.strictEqual(h.state.intervals.length, 1, 'only the state-sync loop is started');
});

test('2b. no trade loop can be started by the sandbox adoption', async function () {
  const h = loadBotUi({ environment: 'MARKETING_SANDBOX', status: { isRunning: true, mode: 'live' } });
  h.sandbox.adoptServerBotState();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const tick = h.state.intervals[0];
  assert.strictEqual(tick.ms, 8000);
  assert.strictEqual(tick.fn.name, 'runWorkerSyncTick', 'the interval polls state; it is not executeBotTrade');
  assert.strictEqual(/executeBotTrade/.test(String(tick.fn)), false);
  assert.strictEqual(h.state.walletSyncs, 0, 'adoption never syncs a wallet');
});

test('2c. a stopped sandbox session leaves the widget stopped', async function () {
  const h = loadBotUi({ environment: 'MARKETING_SANDBOX', status: { isRunning: false, mode: 'live' } });
  h.sandbox.adoptServerBotState();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.strictEqual(h.sandbox.APP.botRunning, false);
  assert.strictEqual(h.state.intervals.length, 0);
});

test('2d. a sandbox tick reads only the bot state and never the wallet', async function () {
  const h = loadBotUi({
    environment: 'MARKETING_SANDBOX',
    botRunning: true,
    executedBy: 'worker',
    status: { isRunning: true, mode: 'live' }
  });
  await h.sandbox.runWorkerSyncTick();
  assert.strictEqual(h.state.statusFetches, 1);
  assert.strictEqual(h.state.walletSyncs, 0, 'no wallet/ledger read for a simulated session');
  assert.strictEqual(h.state.equityRefreshes, 0);
  assert.strictEqual(h.state.profitPauseChecks, 0);
  assert.strictEqual(h.sandbox.APP.botRunning, true);
});

test('2e. a sandbox session stopped on the server flips the widget to stopped', async function () {
  const h = loadBotUi({
    environment: 'MARKETING_SANDBOX',
    botRunning: true,
    executedBy: 'worker',
    status: { isRunning: false, mode: 'live' }
  });
  await h.sandbox.runWorkerSyncTick();
  assert.strictEqual(h.sandbox.APP.botRunning, false);
  assert.deepStrictEqual(h.state.statusUpdates, [false]);
  assert.strictEqual(h.state.walletSyncs, 0);
});

test('2f. a sandbox bot started from the dashboard is left alone by the sync', async function () {
  const h = loadBotUi({
    environment: 'MARKETING_SANDBOX',
    botRunning: true,
    executedBy: 'browser',
    status: { isRunning: false, mode: 'live' }
  });
  await h.sandbox.runWorkerSyncTick();
  assert.strictEqual(h.state.statusFetches, 0, 'the tab-owned bot is not judged by a server session');
  assert.strictEqual(h.sandbox.APP.botRunning, true);
  assert.deepStrictEqual(h.state.statusUpdates, []);
});

test('2g. production behaviour is unchanged (profit pause, wallet sync, worker adoption)', async function () {
  const h = loadBotUi({
    environment: 'PRODUCTION',
    botRunning: true,
    executedBy: 'worker',
    status: { isRunning: true, executedBy: 'worker' }
  });
  await h.sandbox.runWorkerSyncTick();
  assert.strictEqual(h.state.profitPauseChecks, 1, 'the profit-pause check still runs in production');
  assert.strictEqual(h.state.walletSyncs, 1, 'production still reconciles the wallet');
  assert.strictEqual(h.state.equityRefreshes, 1);

  const adopt = loadBotUi({
    environment: 'PRODUCTION',
    status: { isRunning: true, executedBy: 'worker' }
  });
  adopt.sandbox.adoptServerBotState();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.strictEqual(adopt.state.profitPauseChecks, 1);
  assert.strictEqual(adopt.sandbox.APP.botRunning, true);
});

test('2h. the green is the shared production token, not a sandbox shade', function () {
  // ONE definition, and it is the same value the running pill/metric already use.
  assert.strictEqual((INDEX.match(/--kx-success:#2EBD85/g) || []).length, 1);
  const pill = INDEX.slice(INDEX.indexOf('.kx-state-pill[data-state="running"]'), INDEX.indexOf('.kx-state-pill[data-state="running"]') + 400);
  assert.match(pill, /var\(--kx-success\)/);
  assert.match(pill, /rgba\(46,189,133/);
  assert.match(INDEX, /state === 'running' \? 'var\(--success\)'/, 'the metric uses the same success token');

  // The sandbox path itself introduces no colour literal at all.
  const adopt = stripComments(extractFunction('adoptServerBotState'));
  assert.strictEqual(/#[0-9A-Fa-f]{3,8}|rgb\(/.test(adopt), false, 'no hardcoded colour in the sandbox path');
  assert.match(adopt, /adoptWorkerOwnership\(\)/, 'it reuses the production renderer');
  // And it no longer bails out before doing so.
  assert.strictEqual(/if \(APP\.environment === 'MARKETING_SANDBOX'\) return;/.test(adopt), false);
});

test('2i. the sandbox sync loop cannot trade or write', function () {
  const tick = stripComments(extractFunction('runWorkerSyncTick'));
  const start = tick.indexOf("if (APP.environment === 'MARKETING_SANDBOX')");
  assert.ok(start > 0, 'the sandbox branch exists');
  const sandboxBlock = tick.slice(start, tick.indexOf('return;', start));
  assert.match(sandboxBlock, /fetchBotExecutionStatus\(\)/);
  assert.strictEqual(/executeBotTrade|record_trade|api\/trade|api\/bot\/start|api\/bot\/stop/.test(sandboxBlock), false);
  assert.strictEqual(/syncWalletFromServer/.test(sandboxBlock), false);
});

// ===========================================================================
// 3. Server-side isolation of the sandbox controls (not just the UI)
// ===========================================================================
function serverFunctionBody(name) {
  const start = SERVER.indexOf('async function ' + name + '(');
  assert.ok(start >= 0, name + ' should exist in server.js');
  let i = SERVER.indexOf('{', start);
  let depth = 0;
  for (; i < SERVER.length; i++) {
    if (SERVER[i] === '{') depth++;
    else if (SERVER[i] === '}') { depth--; if (depth === 0) return SERVER.slice(start, i + 1); }
  }
  assert.fail(name + ' should be brace-matchable');
}

test('3a. no sandbox handler writes a production financial table or calls a money RPC', function () {
  const names = Array.from(SERVER.matchAll(/async function (handleSandbox[A-Za-z0-9_]*)\s*\(/g)).map((m) => m[1]);
  assert.ok(names.length >= 20, 'the sandbox handler set is present');
  const forbiddenTable = /\.from\('(?:wallets|withdrawals|deposits|payment_invoices|transactions|subscriptions|subscription_charges|referrals|referral_payouts|referral_commissions|bot_sessions|trades|withdrawal_email_log)'\)/;
  const forbiddenRpc = /\.rpc\('(?:credit_payment_safe|paymento_credit_user_safe|confirm_payment_with_credit|confirm_legacy_deposit_safe|record_trade_safe|charge_subscription_safe|award_referral_qualification_safe|credit_referral_commission_safe|convert_referral_earnings_safe|request_referral_payout_safe|update_referral_payout_safe)'\)/;
  const forbiddenService = /PaymentService\./;
  for (const name of names) {
    const code = stripComments(serverFunctionBody(name));
    assert.strictEqual(forbiddenTable.test(code), false, name + ' reads/writes a production financial table');
    assert.strictEqual(forbiddenRpc.test(code), false, name + ' calls a production money RPC');
    assert.strictEqual(forbiddenService.test(code), false, name + ' reaches PaymentService');
  }
});

test('3b. a sandbox handler may only READ the users table (display lookups)', function () {
  const names = Array.from(SERVER.matchAll(/async function (handleSandbox[A-Za-z0-9_]*)\s*\(/g)).map((m) => m[1]);
  const writeToUsers = /\.from\('users'\)\s*\.\s*(?:insert|update|upsert|delete)\b|\.from\('users'\)[\s\S]{0,80}?\.(?:insert|update|upsert|delete)\(/;
  for (const name of names) {
    const code = stripComments(serverFunctionBody(name));
    assert.strictEqual(writeToUsers.test(code), false, name + ' must not write the users table');
  }
});

test('3c. the sandbox branch is decided server-side from the database, failing closed to production', function () {
  const env = stripComments(serverFunctionBody('getUserEnvironment'));
  assert.match(env, /from\('users'\)/, 'the environment is re-read, never taken from the JWT');
  assert.match(env, /select\('environment'\)/);
  assert.match(env, /if \(error\) return ENV_PRODUCTION/, 'an unreadable row is treated as production');
  assert.match(env, /data\.environment === ENV_MARKETING_SANDBOX \? ENV_MARKETING_SANDBOX : ENV_PRODUCTION/);
  const handled = stripComments(serverFunctionBody('sandboxHandled'));
  assert.match(handled, /isMarketingSandboxUser\(req\.user\.id\)/, 'the branch keys off the authenticated user id');
});

test('3d. adopting the sandbox session performs no network write', function () {
  const adopt = stripComments(extractFunction('adoptWorkerOwnership'));
  assert.strictEqual(/fetch\(|syncBotSessionWithServer|\/api\/trade|\/api\/bot\/(start|stop)/.test(adopt), false,
    'adoption only paints state: no request of any kind');
  const tick = stripComments(extractFunction('runWorkerSyncTick'));
  const start = tick.indexOf("if (APP.environment === 'MARKETING_SANDBOX')");
  const sandboxBlock = tick.slice(start, tick.indexOf('return;', start));
  assert.strictEqual(/stopBot\(|startBot\(|toggleBot\(/.test(sandboxBlock), false,
    'the sandbox tick never starts or stops the bot');
});
