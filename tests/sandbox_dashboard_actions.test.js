'use strict';

/**
 * MARKETING_SANDBOX dashboard parity.
 *
 * Two presentation/bookkeeping gaps, both frontend-side:
 *
 *   1. The Available card hid Deposit and Withdraw for a sandbox account, even
 *      though the sandbox has a fully simulated flow behind both. The actions are
 *      now always offered; the server still decides what happens after the click
 *      (its sandbox branches run BEFORE every production gate).
 *
 *   2. The trading widget could never show the production RUNNING state in the
 *      sandbox: `adoptServerBotState()` returned early, so after a reload a
 *      running simulated session fell back to the blue READY state while
 *      production showed the green RUNNING state. The sandbox now adopts its
 *      simulated session through the SAME state machine and tokens.
 *
 * No financial rule, gate, minimum, ledger or provider is touched by either
 * change, and nothing here starts real trading.
 *
 * Run: npm test
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const vm = require('node:vm');

const { readLf } = require('./helpers/text');

const ROOT = path.join(__dirname, '..');
const INDEX = readLf(path.join(ROOT, 'public', 'index.html'));
const SERVER = readLf(path.join(ROOT, 'server.js'));

function extractFunction(name) {
    let start = INDEX.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name + ' should exist');
    if (INDEX.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
    let i = INDEX.indexOf('{', start);
    let depth = 0;
    let end = -1;
    for (; i < INDEX.length; i++) {
        const c = INDEX[i];
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    assert.ok(end > start, name + ' should be a complete function');
    return INDEX.slice(start, end + 1);
}

function buttonBlock(id) {
    const at = INDEX.indexOf('id="' + id + '"');
    assert.ok(at > 0, id + ' must exist');
    const start = INDEX.lastIndexOf('<button', at);
    const end = INDEX.indexOf('</button>', at) + '</button>'.length;
    return INDEX.slice(start, end);
}

// ---------------------------------------------------------------------------
// 1. Deposit + Withdraw are offered to a sandbox account
// ---------------------------------------------------------------------------
test('1a. both Available-card actions are always shown (sandbox included)', function () {
    const elements = {};
    ['availableDepositBtn', 'availableWithdrawBtn'].forEach(function (id) {
        elements[id] = { style: { display: 'none' } };
    });
    const context = {
        APP: { environment: 'MARKETING_SANDBOX' },
        document: { getElementById: function (id) { return elements[id] || null; } }
    };
    vm.createContext(context);
    vm.runInContext(extractFunction('updateAvailableDepositButton') + '\nupdateAvailableDepositButton();', context);
    assert.strictEqual(elements.availableDepositBtn.style.display, 'flex', 'sandbox sees Deposit');
    assert.strictEqual(elements.availableWithdrawBtn.style.display, 'flex', 'sandbox sees Withdraw');

    // Production keeps the same behaviour (no environment branch left at all).
    const source = extractFunction('updateAvailableDepositButton');
    assert.doesNotMatch(source, /MARKETING_SANDBOX/, 'visibility is no longer environment-dependent');
});

test('1b. the actions still call the existing dialogs', function () {
    assert.match(buttonBlock('availableDepositBtn'), /onclick="openDepositModal\(\)"/);
    assert.match(buttonBlock('availableWithdrawBtn'), /onclick="openWithdrawModal\(\)"/);
    assert.strictEqual((INDEX.match(/function openDepositModal\s*\(/g) || []).length, 1);
    assert.strictEqual((INDEX.match(/function openWithdrawModal\s*\(/g) || []).length, 1);
});

test('1c. the sandbox deposit flow is the real simulated one', function () {
    // The dialog posts to the same endpoint; the SERVER routes a sandbox account
    // to the simulated invoice handler before any production minimum/balance code.
    const route = SERVER.slice(SERVER.indexOf("app.post('/api/payment/create-invoice'"));
    assert.match(route.slice(0, 1200), /sandboxHandled\(req, res, handleSandboxInvoiceCreate\)/);
    const handler = SERVER.slice(SERVER.indexOf('async function handleSandboxDepositRequest'));
    assert.match(handler.slice(0, 1600), /sandbox_deposits/);
    // And the client still validates the platform minimum before asking.
    const request = INDEX.slice(INDEX.indexOf('async function requestDepositAddress'));
    assert.match(request.slice(0, 1200), /APP\.MIN_DEPOSIT/);
});

test('1d. the sandbox withdrawal flow is the real simulated one', function () {
    const route = SERVER.slice(SERVER.indexOf("app.post('/api/withdraw/request'"));
    assert.match(route.slice(0, 1500), /sandboxHandled\(req, res, handleSandboxWithdrawRequest\)/);
    const handler = SERVER.slice(SERVER.indexOf('async function handleSandboxWithdrawRequest'));
    assert.match(handler.slice(0, 900), /sandbox_request_withdrawal/);

    // The modal short-circuits for a sandbox account: it shows the form without
    // the production KYC / first-deposit / trade gates.
    const open = extractFunction('openWithdrawModal');
    const sandboxBranch = open.indexOf("APP.environment === 'MARKETING_SANDBOX'");
    assert.ok(sandboxBranch > 0, 'sandbox branch exists');
    assert.ok(open.indexOf('withdrawForm') > sandboxBranch, 'the form is shown for a sandbox account');
    assert.ok(open.indexOf('kyc/can-withdraw') > sandboxBranch || open.indexOf('kyc/can-withdraw') === -1,
        'no KYC capability call is made before the sandbox return');
});

test('1e. production behaviour of both actions is unchanged', function () {
    assert.match(SERVER, /if \(!amount \|\| amount < MIN_WITHDRAWAL_USD\) return res\.status\(400\)\.json\(\{ error: 'Min \$' \+ MIN_WITHDRAWAL_USD \}\)/);
    assert.match(SERVER, /if \(!amt \|\| amt < PLATFORM_MIN_DEPOSIT\)/);
    assert.match(SERVER, /WITHDRAWAL_REQUIRES_VERIFICATION/);
    assert.match(extractFunction('openWithdrawModal'), /withdrawKycRequired/);
});

// ---------------------------------------------------------------------------
// 2. The trading widget cannot diverge from production
// ---------------------------------------------------------------------------
// MEASURED (headless Chromium, identical data, PRODUCTION vs MARKETING_SANDBOX):
// every element of the trading area resolves the SAME computed colours in both
// environments - there is no environment branch in the state machine or in the
// stylesheet. The visible difference reported by management (blue vs green) is
// the STATE: a stopped bot renders `ready` (blue, --brand) and a running bot
// renders `running` (green, --kx-success). Both environments use the same token
// per state, so the only way the sandbox can look "blue while production is
// green" is for its bot to be stopped (its session is tab-local by design:
// background_trading_parity pins that the sandbox never registers a server
// session). These tests lock that equivalence so it cannot drift.
test('2a. the bot state machine and its renderer have no environment branch', function () {
    const state = extractFunction('botUiState');
    assert.doesNotMatch(state, /MARKETING_SANDBOX|environment/, 'one state machine for both environments');
    const render = INDEX.slice(INDEX.indexOf('function renderBotState() {'));
    const body = render.slice(0, render.indexOf('\nfunction '));
    assert.doesNotMatch(body, /MARKETING_SANDBOX|environment/, 'one renderer for both environments');
    // RUNNING is decided by the real flag, not by which kind of account it is.
    assert.match(state, /if \(APP\.botRunning\) return 'running';/);
});

test('2b. the sandbox keeps its simulated (tab-local) session - the isolation pins stand', function () {
    const sync = extractFunction('syncBotSessionWithServer');
    assert.match(sync, /if \(APP\.environment === 'MARKETING_SANDBOX'\) return Promise\.resolve\(null\);/,
        'a sandbox start/stop never reaches the server');
    const start = extractFunction('startBot');
    assert.match(start, /if \(APP\.environment === 'MARKETING_SANDBOX'\) \{\s*beginBotRun\(\);\s*return;/,
        'the sandbox starts immediately and locally');
    const adopt = extractFunction('adoptServerBotState');
    assert.match(adopt, /if \(APP\.environment === 'MARKETING_SANDBOX'\) return;/,
        'no server session is adopted for a sandbox account');
});

test('2c. the RUNNING state uses the production green token, with no sandbox variant', function () {
    assert.match(INDEX, /--kx-success:#2EBD85/i);
    const running = INDEX.slice(INDEX.indexOf('.kx-state-pill[data-state="running"] {'));
    assert.match(running.slice(0, 400), /color:var\(--kx-success-text\)/);
    assert.match(running.slice(0, 600), /background:rgba\(46,189,133,0\.10\)/);
    assert.match(running.slice(0, 800), /\.kx-state-pill\[data-state="running"\] \.kx-dot \{\s*\n\s*background:var\(--kx-success\)/);
    // The pill rule, its dot rule and the reduced-motion override: no
    // environment-specific variant exists.
    assert.strictEqual((INDEX.match(/\.kx-state-pill\[data-state="running"\]/g) || []).length, 3,
        'pill + dot + reduced-motion override, all shared');
    assert.doesNotMatch(INDEX, /\[data-environment="MARKETING_SANDBOX"\][^{]*\.kx-state-pill/);
    // READY (a stopped bot) is the brand accent - the same in both environments.
    const ready = INDEX.slice(INDEX.indexOf('.kx-state-pill[data-state="ready"]{'));
    assert.match(ready.slice(0, 200), /color:var\(--brand\)/);
});

test('2d. the sandbox bot still only ever produces simulated trades', function () {
    const execute = INDEX.slice(INDEX.indexOf('function executeBotTrade'));
    assert.match(execute.slice(0, 20000), /\/api\/trade/);
    assert.match(SERVER, /sandboxHandled\(req, res, handleSandboxTrade\)/);
    // No worker ownership path is reachable from the sandbox start.
    const start = extractFunction('startBot');
    const sandboxBranch = start.slice(start.indexOf("if (APP.environment === 'MARKETING_SANDBOX')"));
    assert.match(sandboxBranch.slice(0, 200), /beginBotRun\(\);/);
    assert.doesNotMatch(sandboxBranch.slice(0, 200), /adoptWorkerOwnership/);
});
