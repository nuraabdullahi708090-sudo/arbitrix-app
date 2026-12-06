'use strict';

/**
 * SANDBOX CHROME MUST SPEAK THE KALDERIX GREEN - regression suite.
 *
 * The sandbox PREVIEW badge, the intro-day chip and the credentials line were
 * moved onto the success tokens earlier, but several sandbox-visible surfaces
 * still painted a SUCCESS state with the hard-coded brand azure (#5EA0FF):
 *   - the account's "ready to withdraw" status line (a sandbox account always
 *     reads as ready, so its whole sidebar status was blue);
 *   - the recent deposit / withdrawal rows ("received/completed" ticks);
 *   - the deposit payment status + the four-stage progress widget (a completed
 *     stage and the connecting lines);
 *   - the sandbox dashboard's own bot-state widget (ready pill, dot, metric);
 *   - the admin sandbox "Simulated only" note.
 *
 * What is pinned here:
 *   1. every SUCCESS colour on those surfaces resolves to a --kx-success* token;
 *   2. the sandbox-scoped rules exist, are scoped by the class-independent
 *      data-environment attribute, and use tokens only (no literal colour);
 *   3. production is untouched: the ready state stays the brand accent there;
 *   4. the PREVIEW badge / chip / credentials line remain green;
 *   5. the colour work is presentation only - no state, money or sandbox logic.
 *
 * The functions under test are the REAL functions from public/index.html,
 * executed in a vm with a minimal DOM.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

const BRAND_BLUE = /#5EA0FF/i;

function sliceBetween(startMarker, endMarker, from) {
  const start = INDEX.indexOf(startMarker, from || 0);
  assert.ok(start > 0, 'missing marker: ' + startMarker);
  const end = INDEX.indexOf(endMarker, start);
  assert.ok(end > start, 'missing end marker: ' + endMarker);
  return INDEX.slice(start, end);
}

function cssRule(selector) {
  const start = INDEX.indexOf(selector + ' {');
  assert.ok(start > 0, 'missing CSS rule for ' + selector);
  return INDEX.slice(start, INDEX.indexOf('}', start));
}

// ---------------------------------------------------------------------------
// The tokens themselves
// ---------------------------------------------------------------------------

test('1. the success tokens are the production green', function () {
  assert.match(INDEX, /--kx-success:\s*#2EBD85/);
  assert.match(INDEX, /--kx-success-text:\s*#5FD3A6/);
  assert.match(INDEX, /--kx-success-border:\s*rgba\(46,\s*189,\s*133,\s*0\.28\)/);
  assert.match(INDEX, /--kx-success-weak:\s*rgba\(46,\s*189,\s*133,\s*0\.10\)/);
});

test('2. the sandbox badge, chip and credentials line are still green', function () {
  ['.kx-sandbox-badge', '.kx-sandbox-chip'].forEach(function (sel) {
    const rule = cssRule(sel);
    assert.match(rule, /var\(--kx-success-weak\)/, sel + ' background');
    assert.match(rule, /var\(--kx-success-border\)/, sel + ' border');
    assert.match(rule, /var\(--kx-success-text\)/, sel + ' text');
    assert.ok(!BRAND_BLUE.test(rule), sel + ' carries no brand blue');
  });
  const creds = INDEX.slice(INDEX.indexOf('id="sandboxAccountCredentials"'), INDEX.indexOf('id="sandboxAccountCredentials"') + 400);
  assert.match(creds, /var\(--kx-success-text\)/);
});

// ---------------------------------------------------------------------------
// The sandbox dashboard state widget
// ---------------------------------------------------------------------------

test('3. the sandbox-scoped pill rules exist and use tokens only', function () {
  const rule = cssRule('body[data-environment="MARKETING_SANDBOX"] .kx-state-pill[data-state="ready"]');
  assert.match(rule, /color:var\(--kx-success-text\)/);
  assert.match(rule, /border-color:var\(--kx-success-border\)/);
  assert.match(rule, /background:var\(--kx-success-weak\)/);
  assert.ok(!BRAND_BLUE.test(rule), 'no brand blue in the sandbox pill');
  assert.ok(!/#[0-9a-f]{3,6}/i.test(rule.replace(/rgba\([^)]*\)/g, '')), 'tokens only, no literal colour');

  const dot = cssRule('body[data-environment="MARKETING_SANDBOX"] .kx-state-pill[data-state="ready"] .kx-dot');
  assert.match(dot, /background:var\(--kx-success\)/);
});

test('4. the marker survives the class wipe and is set by updateUI', function () {
  const fn = sliceBetween('function updateUI() {', 'const data = getCurrentData();');
  assert.match(fn, /document\.body\.setAttribute\('data-environment'/);
  assert.match(fn, /'MARKETING_SANDBOX'\s*:\s*'PRODUCTION'/);
  // `document.body.className = 'mode-live'` must not be able to clear it: the
  // marker is an attribute, not a class.
  assert.match(INDEX, /document\.body\.className = 'mode-live'/);
  assert.ok(!/data-environment/.test(INDEX.slice(INDEX.indexOf("document.body.className = 'mode-live'"), INDEX.indexOf("document.body.className = 'mode-live'") + 200)));
});

function botSandbox(options) {
  const opts = options || {};
  const nodes = {
    botStatePillLive: {
      dataset: {},
      querySelector: function () { return { textContent: '' }; }
    },
    botStatusMsgLive: { textContent: '' },
    botStatusHint: { textContent: '' },
    botStatus: { textContent: '', style: {} },
    botToggleLive: { checked: false },
    botToggleLiveLabel: { textContent: '' }
  };
  const sandbox = {
    APP: {
      environment: opts.environment || 'MARKETING_SANDBOX',
      botRunning: opts.botRunning === true,
      botPaused: false,
      botError: false,
      liveData: { promoLimitReached: false }
    },
    getEl: function (id) { return nodes[id] || null; },
    document: { getElementById: function (id) { return nodes[id] || null; } },
    t: function (k) { return k; },
    console: { warn: function () {} }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const src = sliceBetween('function botUiState() {', 'function updateStatus(running)');
  vm.runInContext(src + '\n;this.__api = { botUiState, renderBotState };', sandbox);
  return { api: sandbox.__api, nodes: nodes };
}

test('5. the sandbox bot widget is green in every usable state (real renderer)', function () {
  const ready = botSandbox({ environment: 'MARKETING_SANDBOX' });
  ready.api.renderBotState();
  assert.strictEqual(ready.api.botUiState(), 'ready');
  assert.strictEqual(ready.nodes.botStatus.style.color, 'var(--kx-success-text)',
    'the sandbox metric uses the success token when ready');

  const running = botSandbox({ environment: 'MARKETING_SANDBOX', botRunning: true });
  running.api.renderBotState();
  assert.strictEqual(running.api.botUiState(), 'running');
  assert.strictEqual(running.nodes.botStatus.style.color, 'var(--success)');
});

test('6. production keeps its own state colours (no environmental drift)', function () {
  const ready = botSandbox({ environment: 'PRODUCTION' });
  ready.api.renderBotState();
  assert.strictEqual(ready.nodes.botStatus.style.color, 'var(--brand)',
    'production ready is still the brand accent');

  const running = botSandbox({ environment: 'PRODUCTION', botRunning: true });
  running.api.renderBotState();
  assert.strictEqual(running.nodes.botStatus.style.color, 'var(--success)');
});

// ---------------------------------------------------------------------------
// Success colours on the remaining sandbox-visible surfaces
// ---------------------------------------------------------------------------

function withdrawStatus(environment, live) {
  const nodes = {
    liveWithdrawStatus: { textContent: '', style: {} },
    withdrawInfoText: { textContent: '' }
  };
  const sandbox = {
    APP: {
      environment: environment,
      liveData: Object.assign({ hasRealDeposit: true, hasTradingActivity: true, balance: 0 }, live || {}),
      bonusData: { balance: 0 },
      MIN_WITHDRAWAL: 700,
      MIN_DEPOSIT: 50
    },
    document: { getElementById: function (id) { return nodes[id] || null; } },
    t: function (k, vars) { return vars ? k + ' ' + JSON.stringify(vars) : k; }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(sliceBetween('function updateLiveWithdrawStatus() {', 'function updateUI() {') + '\n;this.__f = updateLiveWithdrawStatus;', sandbox);
  return { run: sandbox.__f, nodes: nodes };
}

test('7. a success status line is green, not brand blue (real function)', function () {
  const sbx = withdrawStatus('MARKETING_SANDBOX', { balance: 500 });
  sbx.run();
  assert.strictEqual(sbx.nodes.liveWithdrawStatus.textContent, 'live.withdrawStatus.readySandbox');
  assert.strictEqual(sbx.nodes.liveWithdrawStatus.style.color, 'var(--kx-success-text)');

  const prod = withdrawStatus('PRODUCTION', { balance: 900 });
  prod.run();
  assert.strictEqual(prod.nodes.liveWithdrawStatus.style.color, 'var(--kx-success-text)');

  // The non-success branches keep their own semantic colours.
  const warning = withdrawStatus('PRODUCTION', { hasRealDeposit: false, balance: 0 });
  warning.run();
  assert.strictEqual(warning.nodes.liveWithdrawStatus.style.color, '#E8973B');
  const muted = withdrawStatus('PRODUCTION', { hasTradingActivity: false, balance: 0 });
  muted.run();
  assert.strictEqual(muted.nodes.liveWithdrawStatus.style.color, 'var(--text-muted)');
});

test('8. no success surface still paints the brand blue', function () {
  // The deposit / withdrawal recent rows.
  const historyRows = INDEX.match(/<span style="color:var\(--kx-success-text\);">✅ ' \+ (?:depositStatusLabel|withdrawalStatusLabel)\([^)]*\) \+ '<\/span>/g) || [];
  assert.strictEqual(historyRows.length, 2, 'both recent-history renderers use the success token');
  assert.ok(!/<span style="color:#5EA0FF;">✅/.test(INDEX), 'the old blue tick is gone');

  // The deposit status colour table.
  const colours = sliceBetween('const colors = {', '};', INDEX.indexOf('function setDepositStatus'));
  assert.match(colours, /success: 'var\(--kx-success-text\)'/);
  assert.ok(!/success: '#5EA0FF'/.test(colours));

  // The four-stage progress widget: a completed stage and its connector.
  const progress = sliceBetween('function updatePaymentProgress(step) {', 'function getStepIcon(step)');
  assert.ok(!BRAND_BLUE.test(progress), 'no brand blue in the deposit progress widget');
  assert.match(progress, /circle\.style\.background = 'var\(--kx-success\)'/);
  assert.match(progress, /label\.style\.color = 'var\(--kx-success-text\)'/);
  assert.match(progress, /idx < stepIndex \? 'var\(--kx-success\)'/, 'the completed connector is green');
  // An in-progress stage keeps the brand accent; the TERMINAL stage is a success
  // state, so a credited deposit reads green end to end.
  assert.match(progress, /const finalStep = stepIndex === steps\.length - 1;/);
  assert.match(progress, /circle\.style\.background = finalStep \? 'var\(--kx-success\)' : 'var\(--brand\)'/,
    'the current step keeps the accent until the final stage');
  assert.match(progress, /label\.style\.color = finalStep \? 'var\(--kx-success-text\)' : 'var\(--brand\)'/);

  // The confirmed-payment message.
  assert.match(INDEX, /updateCurrentStatus\(t\('deposit\.status\.confirmed'\), 'var\(--kx-success-text\)'\)/);

  // The admin sandbox note.
  const note = INDEX.slice(INDEX.indexOf('data-i18n="sandbox.admin.payoutsSimulatedNote"') - 400, INDEX.indexOf('data-i18n="sandbox.admin.payoutsSimulatedNote"'));
  assert.match(note, /color:var\(--kx-success-text\)/);
  assert.match(note, /background:var\(--kx-success-weak\)/);
  assert.ok(!/var\(--brand\)/.test(note), 'the sandbox note no longer borrows the brand accent');
});

test('9. the brand accent still exists for genuine accent surfaces', function () {
  assert.match(INDEX, /--brand:#5EA0FF/, 'the primary action colour is unchanged');
  const progress = sliceBetween('function updatePaymentProgress(step) {', 'function getStepIcon(step)');
  assert.match(progress, /'var\(--brand\)'/, 'the in-progress step still uses the accent');
});

// ---------------------------------------------------------------------------
// Scope guards
// ---------------------------------------------------------------------------

test('10. the colour work is presentation only', function () {
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(!/data-environment/.test(server), 'no server involvement');
  // Bot state still comes from one machine, not from a colour rule.
  const state = sliceBetween('function botUiState() {', 'function renderBotState()');
  assert.match(state, /APP\.botRunning/);
  assert.match(state, /if \(APP\.botPaused === true\) return 'paused';/);
  assert.ok(!/style\./.test(state), 'the state machine never paints');
  // Prices, balances and the sandbox engine are untouched by this suite's contract.
  assert.match(INDEX, /APP\.environment === 'MARKETING_SANDBOX'/, 'the sandbox branch still exists');
  assert.match(server, /SANDBOX_PROMO_CREDIT/);
});
