'use strict';

/**
 * Withdrawal order: VERIFICATION first, then the $700 minimum.
 *
 * Management requirement (2026-11-29): a customer who has deposited and traded
 * and presses Withdraw must see the security-verification prompt (submit a
 * government ID + selfie). Only once that ID is approved do they see the $700
 * minimum withdrawal prompt, when they return and press Withdraw again.
 *
 * These tests execute the REAL openWithdrawModal from public/index.html against
 * a fake DOM and a fake /api/kyc/can-withdraw response, so the ordering is
 * proven by behaviour rather than by reading the source.
 *
 * Run: npm test
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const ENV_EXAMPLE = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');

function extractFunction(name) {
    let start = INDEX.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name + ' must exist');
    if (INDEX.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
    let i = INDEX.indexOf('{', start);
    let depth = 0;
    let end = -1;
    for (; i < INDEX.length; i++) {
        if (INDEX[i] === '{') depth++;
        else if (INDEX[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    assert.ok(end > 0, name + ' must be brace-matchable');
    return INDEX.slice(start, end + 1);
}

/* Run the real openWithdrawModal through the real gates. */
async function runOpen(opts) {
    const o = opts || {};
    const toasts = [];
    const tCalls = [];
    const els = {};
    function makeEl(id) {
        if (!els[id]) {
            const cls = new Set();
            els[id] = {
                id,
                style: {},
                textContent: '',
                classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) }
            };
        }
        return els[id];
    }
    const balance = o.balance === undefined ? 300 : o.balance;

    const sandbox = {
        APP: {
            mode: 'live',
            environment: 'PRODUCTION',
            liveData: { balance, hasRealDeposit: o.hasDeposit !== false, hasTradingActivity: o.hasTrade !== false },
            bonusData: { balance: 0 },
            MIN_WITHDRAWAL: 700,
            MIN_DEPOSIT: 50,
            profitPauseNoticeShown: false,
            profitPauseThreshold: null
        },
        localStorage: { getItem: (k) => (k === 'jwt_token' ? 'tok' : null) },
        getEl: makeEl,
        document: { getElementById: makeEl },
        t: (key, vars) => {
            tCalls.push({ key, vars });
            return key + (vars ? ':' + JSON.stringify(vars) : '');
        },
        showToast: (msg, type) => toasts.push({ msg, type }),
        formatCurrency: (n) => '$' + Number(n).toFixed(2),
        syncSandboxWithdrawHistory: () => {},
        showProfitPauseOnWithdraw: () => { throw new Error('profit pause must not be involved here'); },
        isProfitPausedNow: async () => false,
        fetch: async (url) => {
            if (url.indexOf('/api/kyc/can-withdraw') >= 0) {
                if (o.kycThrows) throw new Error('offline');
                if (o.kycNotOk) return { ok: false, json: async () => ({}) };
                return {
                    ok: true,
                    json: async () => ({ canWithdraw: o.canWithdraw === true, verificationStatus: o.status || 'not_started' })
                };
            }
            if (url.indexOf('/api/kyc/status') >= 0) {
                return { ok: true, json: async () => ({ levels: { progress: o.progress === undefined ? 0 : o.progress } }) };
            }
            if (url.indexOf('/api/bot/status') >= 0) {
                return { ok: true, json: async () => ({ profitPaused: false }) };
            }
            return { ok: false, json: async () => ({}) };
        }
    };
    vm.createContext(sandbox);
    const src = [
        extractFunction('getWithdrawableTotal'),
        extractFunction('openWithdrawModal'),
        'globalThis.__p = openWithdrawModal();'
    ].join('\n');
    vm.runInContext(src, sandbox);
    await sandbox.__p;
    return {
        toasts,
        tCalls,
        formShown: makeEl('withdrawForm').style.display === 'block',
        kycShown: makeEl('withdrawKycRequired').style.display === 'block',
        modalOpen: makeEl('withdrawModal').classList.contains('open'),
        progressText: makeEl('withdrawKycProgressText').textContent,
        progressFill: makeEl('withdrawKycProgressFill').style.width
    };
}

/* ------------------------------------------------------------ the scenario */

test('A. deposited + traded, unverified, BELOW $700 -> verification, never the minimum', async () => {
    const r = await runOpen({ canWithdraw: false, balance: 300 });
    assert.deepStrictEqual(r.toasts, [], 'no $700 (or any) toast may appear');
    assert.strictEqual(r.kycShown, true, 'the security-verification screen is shown');
    assert.strictEqual(r.formShown, false, 'the withdrawal form stays hidden');
    assert.strictEqual(r.modalOpen, true, 'the modal opens on the verification screen');
    assert.ok(!r.tCalls.some((c) => c.key === 'withdraw.minWithdrawal'),
        'the minimum-withdrawal message must never be requested for an unverified account');
});

test('B. unverified but ABOVE $700 -> still verification first', async () => {
    const r = await runOpen({ canWithdraw: false, balance: 2500 });
    assert.deepStrictEqual(r.toasts, []);
    assert.strictEqual(r.kycShown, true);
    assert.strictEqual(r.formShown, false,
        'an unverified account cannot reach the withdrawal form even when funded');
});

test('C. verification pending review -> the same verification screen (with progress)', async () => {
    const r = await runOpen({ canWithdraw: false, status: 'pending_review', progress: 75, balance: 900 });
    assert.deepStrictEqual(r.toasts, []);
    assert.strictEqual(r.kycShown, true);
    assert.strictEqual(r.progressFill, '75%', 'the progress bar reflects the real KYC level');
    assert.strictEqual(r.progressText, 'withdraw.percentComplete:{"percent":75}');
});

test('D. ID approved + BELOW $700 -> now the $700 minimum prompt appears', async () => {
    const r = await runOpen({ canWithdraw: true, balance: 300 });
    assert.strictEqual(r.kycShown, false, 'no verification prompt for an approved account');
    assert.strictEqual(r.formShown, false, 'the form is withheld while below the minimum');
    assert.strictEqual(r.toasts.length, 1, 'exactly one prompt');
    assert.strictEqual(r.toasts[0].msg,
        'withdraw.minWithdrawal:{"min":700,"current":"300.00"}',
        'the minimum message carries the real amount and balance');
});

test('E. ID approved + ABOVE $700 -> the withdrawal form (no prompt at all)', async () => {
    const r = await runOpen({ canWithdraw: true, balance: 900 });
    assert.deepStrictEqual(r.toasts, []);
    assert.strictEqual(r.kycShown, false);
    assert.strictEqual(r.formShown, true, 'an approved, funded account withdraws as before');
});

test('F. the $700 info box lives in the hidden form, so it never shows during verification', async () => {
    // The modal's info box (which can contain the minimum) is inside
    // #withdrawForm; while verification is shown the form is display:none.
    const r = await runOpen({ canWithdraw: false, balance: 300 });
    assert.strictEqual(r.formShown, false);
    const formIdx = INDEX.indexOf('<div id="withdrawForm">');
    const infoIdx = INDEX.indexOf('id="withdrawInfoText"');
    const kycIdx = INDEX.indexOf('<div id="withdrawKycRequired"');
    assert.ok(formIdx > 0 && infoIdx > formIdx && kycIdx > infoIdx,
        'the info box sits inside the form, which verification hides');
});

test('G. no trade yet -> verification still comes first (ordering unchanged)', async () => {
    const r = await runOpen({ canWithdraw: false, balance: 300, hasTrade: false });
    assert.strictEqual(r.kycShown, true);
    assert.deepStrictEqual(r.toasts, []);
});

test('H. a failing KYC capability call fails open to the existing gates (server still enforces)', async () => {
    const r = await runOpen({ kycThrows: true, balance: 300 });
    assert.strictEqual(r.kycShown, false, 'a status blip must not fabricate a verification block');
    assert.strictEqual(r.toasts[0].msg,
        'withdraw.minWithdrawal:{"min":700,"current":"300.00"}',
        'the existing behaviour is preserved; /api/withdraw/request rejects an unverified request anyway');
});

/* -------------------------------------------------------------- server side */

test('I. the server asks for verification BEFORE the minimum amount', () => {
    const start = SERVER.indexOf("app.post('/api/withdraw/request'");
    const route = SERVER.slice(start, SERVER.indexOf("app.get('/api/withdraw/history'", start));
    const kyc = route.indexOf('if (WITHDRAWAL_REQUIRES_VERIFICATION) {');
    const min = route.indexOf('amount < MIN_WITHDRAWAL_USD');
    assert.ok(kyc > 0 && min > kyc, 'verification must precede the $700 guard in the API too');
});

test('J. verification is required by default and only an explicit false disables it', () => {
    const expr = "String(process.env.WITHDRAWAL_REQUIRES_VERIFICATION ?? '').trim().toLowerCase() !== 'false'";
    const run = (env) => vm.runInNewContext(expr, { process: { env } });
    assert.strictEqual(run({}), true);
    assert.strictEqual(run({ WITHDRAWAL_REQUIRES_VERIFICATION: 'false' }), false);
    assert.match(SERVER, /!== 'false';/, 'server uses the fail-safe form');
    assert.ok(ENV_EXAMPLE.includes('WITHDRAWAL_REQUIRES_VERIFICATION=true'));
});

test('K. the sandbox is unaffected (no verification exists there)', async () => {
    const els = {};
    const makeEl = (id) => els[id] || (els[id] = {
        style: {}, textContent: '', classList: { add() {}, remove() {}, contains: () => false }
    });
    const sandbox = {
        APP: {
            mode: 'live', environment: 'MARKETING_SANDBOX',
            liveData: { balance: 250, hasRealDeposit: false, hasTradingActivity: false },
            bonusData: { balance: 0 }, MIN_WITHDRAWAL: 700, MIN_DEPOSIT: 50
        },
        localStorage: { getItem: () => 'tok' },
        getEl: makeEl,
        document: { getElementById: makeEl },
        t: (k) => k,
        showToast: () => { throw new Error('the sandbox must not toast a requirement'); },
        formatCurrency: (n) => '$' + Number(n).toFixed(2),
        syncSandboxWithdrawHistory: () => {},
        fetch: async () => { throw new Error('the sandbox must not call the KYC API'); }
    };
    vm.createContext(sandbox);
    vm.runInContext([extractFunction('getWithdrawableTotal'), extractFunction('openWithdrawModal'),
        'globalThis.__p = openWithdrawModal();'].join('\n'), sandbox);
    await sandbox.__p;
    assert.strictEqual(makeEl('withdrawForm').style.display, 'block', 'sandbox goes straight to the form');
    assert.strictEqual(makeEl('withdrawKycRequired').style.display, 'none');
});
