'use strict';

/**
 * Withdrawal verification requirement (management decision 2026-11-29).
 *
 * A customer who has deposited and traded and presses Withdraw must see the
 * SECURITY VERIFICATION prompt first (government ID + selfie). Only once that ID
 * is approved does the flow continue to the remaining checks — including the
 * $700 minimum, which is therefore disclosed AFTER verification, never before.
 *
 * The requirement is one fail-safe server flag: ON by default, and only an
 * explicit `WITHDRAWAL_REQUIRES_VERIFICATION=false` disables it. Missing, empty,
 * misspelled or unexpected values keep it ON, so a typo can never silently turn
 * identity verification off.
 *
 * These tests prove:
 *   1. the flag is single-sourced and fails safe (default ON);
 *   2. the gate runs BEFORE the minimum amount, the balance, the trade count and
 *      the address — i.e. verification is the FIRST prompt after depositing;
 *   3. the response shape the UI consumes is unchanged;
 *   4. the capability endpoint agrees with the gate (UI and API cannot disagree);
 *   5. every other withdrawal rule keeps its exact meaning;
 *   6. the verification system itself is untouched;
 *   7. an operator can still disable the requirement explicitly.
 *
 * server.js binds a port on require, so the route is inspected at source level
 * (same approach as tests/withdraw_gating.test.js).
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SERVER = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const ENV_EXAMPLE = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');

const routeStart = SERVER.indexOf("app.post('/api/withdraw/request'");
const routeEnd = SERVER.indexOf("app.get('/api/withdraw/history'");
const WITHDRAW_ROUTE = SERVER.slice(routeStart, routeEnd);
const canStart = SERVER.indexOf("app.get('/api/kyc/can-withdraw'");
const CAN_WITHDRAW = SERVER.slice(canStart, SERVER.indexOf('// ---------- Admin KYC Management ----------'));

// ------------------------------------------------------------------ the flag
test('the verification requirement is controlled by ONE env-driven flag', () => {
    const m = SERVER.match(/const WITHDRAWAL_REQUIRES_VERIFICATION =\s*\n\s*String\(process\.env\.WITHDRAWAL_REQUIRES_VERIFICATION[^;]*;/);
    assert.ok(m, 'the flag constant must be defined once');
    assert.strictEqual(SERVER.split('const WITHDRAWAL_REQUIRES_VERIFICATION =').length - 1, 1,
        'exactly one definition (single source of truth)');
});

test('the flag FAILS SAFE: verification is required unless explicitly disabled', () => {
    const expr = "String(process.env.WITHDRAWAL_REQUIRES_VERIFICATION ?? '').trim().toLowerCase() !== 'false'";
    const run = (env) => vm.runInNewContext(expr, { process: { env } });
    assert.strictEqual(run({}), true, 'unset -> REQUIRED');
    assert.strictEqual(run({ WITHDRAWAL_REQUIRES_VERIFICATION: '' }), true, 'empty -> REQUIRED');
    assert.strictEqual(run({ WITHDRAWAL_REQUIRES_VERIFICATION: '   ' }), true, 'blank -> REQUIRED');
    assert.strictEqual(run({ WITHDRAWAL_REQUIRES_VERIFICATION: 'yes' }), true, 'a typo cannot disable it');
    assert.strictEqual(run({ WITHDRAWAL_REQUIRES_VERIFICATION: '0' }), true, 'only the literal word false disables it');
    assert.strictEqual(run({ WITHDRAWAL_REQUIRES_VERIFICATION: 'true' }), true, 'true -> REQUIRED');
    assert.strictEqual(run({ WITHDRAWAL_REQUIRES_VERIFICATION: 'false' }), false, 'explicit false -> optional (operator escape hatch)');
    assert.strictEqual(run({ WITHDRAWAL_REQUIRES_VERIFICATION: ' FALSE ' }), false, 'normalised');
});

test('the definition shipped in server.js is the fail-safe expression', () => {
    assert.match(SERVER, /WITHDRAWAL_REQUIRES_VERIFICATION =\s*\n\s*String\(process\.env\.WITHDRAWAL_REQUIRES_VERIFICATION \?\? ''\)\.trim\(\)\.toLowerCase\(\) !== 'false';/,
        'the constant must default to required and only accept an explicit false');
});

// --------------------------------------------------- the gate and its position
test('2. the verification gate runs BEFORE the minimum amount', () => {
    const kycIdx = WITHDRAW_ROUTE.indexOf('if (WITHDRAWAL_REQUIRES_VERIFICATION) {');
    const statusIdx = WITHDRAW_ROUTE.indexOf('kycService.getVerificationStatus(userId)', kycIdx);
    const minIdx = WITHDRAW_ROUTE.indexOf('amount < MIN_WITHDRAWAL_USD');
    assert.ok(kycIdx > 0, 'the gate exists');
    assert.ok(statusIdx > kycIdx, 'the verification lookup lives inside the gate');
    assert.ok(minIdx > statusIdx,
        'the $700 minimum must come AFTER verification, so it can never be the first prompt');
});

test('2b. the verification gate runs before the trade count and the address check', () => {
    const kycIdx = WITHDRAW_ROUTE.indexOf('if (WITHDRAWAL_REQUIRES_VERIFICATION) {');
    const tradeIdx = WITHDRAW_ROUTE.indexOf("'Complete at least 1 trade first'");
    const addrIdx = WITHDRAW_ROUTE.indexOf("'Valid address required'");
    assert.ok(tradeIdx > kycIdx, 'the trade rule follows verification');
    assert.ok(addrIdx > kycIdx, 'the address rule follows verification');
});

test('2c. the first-deposit priority still runs before verification', () => {
    const depIdx = WITHDRAW_ROUTE.indexOf('depositRequired: true');
    const kycIdx = WITHDRAW_ROUTE.indexOf('if (WITHDRAWAL_REQUIRES_VERIFICATION) {');
    assert.ok(depIdx > 0 && depIdx < kycIdx,
        'an account that never deposited is still asked to deposit first (existing priority)');
});

test('3. the existing response shape is preserved (the UI needs no change)', () => {
    const flagIdx = WITHDRAW_ROUTE.indexOf('if (WITHDRAWAL_REQUIRES_VERIFICATION) {');
    const block = WITHDRAW_ROUTE.slice(flagIdx, WITHDRAW_ROUTE.indexOf('\n  }', flagIdx));
    assert.ok(block.includes('VERIFICATION_STATUS.APPROVED'), 'approval is required');
    assert.ok(block.includes("error: 'Identity verification required'"), 'existing error text preserved');
    assert.ok(block.includes('verificationRequired: true'), 'machine-readable flag preserved');
    assert.ok(block.includes("redirectTo: '/#/verification'"), 'redirect preserved');
    assert.ok(block.includes('status: verificationStatus'), 'raw status is reported for the progress UI');
});

// --------------------------------------------------- the capability endpoint
test('4. the capability endpoint agrees with the gate (UI and API cannot disagree)', () => {
    assert.ok(/const requiresVerification = WITHDRAWAL_REQUIRES_VERIFICATION;/.test(CAN_WITHDRAW),
        'reads the single flag');
    assert.ok(/canWithdraw: requiresVerification \? isVerified : true,/.test(CAN_WITHDRAW),
        'canWithdraw is false for an unverified account while verification is required');
    assert.ok(/verificationRequired: requiresVerification && !isVerified,/.test(CAN_WITHDRAW),
        'the UI-facing requirement flag matches');
    assert.ok(CAN_WITHDRAW.includes("'Identity verified'"), 'verified message unchanged');
    assert.ok(CAN_WITHDRAW.includes("'Identity verification required'"), 'unverified message present');
    assert.ok(CAN_WITHDRAW.includes("'Verification pending review'"), 'pending review is distinguished');
});

test('the sandbox capability short-circuit is untouched (before the production branch)', () => {
    const sbx = CAN_WITHDRAW.indexOf('isMarketingSandboxUser(userId)');
    const prod = CAN_WITHDRAW.indexOf('const status = await kycService.getVerificationStatus(userId)');
    assert.ok(sbx > 0 && prod > sbx, 'sandbox branch still precedes production');
    assert.ok(CAN_WITHDRAW.includes("verificationStatus: 'sandbox'"), 'sandbox response unchanged');
    assert.ok(CAN_WITHDRAW.includes('canWithdraw: true, verificationStatus'), 'sandbox withdrawals unaffected');
});

// ------------------------------------------------------- preserved protections
test('5. every other withdrawal rule keeps its exact meaning', () => {
    assert.ok(WITHDRAW_ROUTE.includes("if (!amount || amount < MIN_WITHDRAWAL_USD) return res.status(400).json({ error: '"),
        'minimum guard present');
    assert.ok(WITHDRAW_ROUTE.includes("'Min $' + MIN_WITHDRAWAL_USD"), 'existing message form unchanged');
    assert.ok(WITHDRAW_ROUTE.includes("'Complete at least 1 trade first'"), 'trade gate present');
    assert.ok(WITHDRAW_ROUTE.includes("'Insufficient balance'"), 'balance guard present');
    assert.ok(WITHDRAW_ROUTE.includes("error: 'Valid address required'"), 'address guard present');
    assert.ok(WITHDRAW_ROUTE.includes('getGenuinelyEarnedReferralEarnings'), 'referral rules present');
    assert.ok(WITHDRAW_ROUTE.includes('depositRequired: true'), 'first-deposit rule present');
    assert.ok(WITHDRAW_ROUTE.includes("updateWallet(userId, 'live_balance'"), 'wallet debit unchanged');
    assert.ok(WITHDRAW_ROUTE.includes("status: 'pending'"), 'withdrawal still recorded as pending');
    assert.ok(/app\.post\('\/api\/withdraw\/request', authMiddleware,/.test(SERVER), 'route stays authenticated');
});

test('6. the verification system itself is untouched', () => {
    assert.ok(SERVER.includes('kycService.getVerificationStatus'), 'KYC service still used');
    assert.ok(SERVER.includes('VERIFICATION_STATUS.APPROVED'), 'statuses still referenced');
    assert.ok(/app\.get\('\/api\/kyc\/status'/.test(SERVER), 'KYC status endpoint present');
    assert.ok(SERVER.includes('blockSandboxKyc'), 'sandbox KYC guard untouched');
});

// --------------------------------------------------------------- the frontend
test('the modal shows the verification screen when the API says so (no client-side override)', () => {
    const fnStart = HTML.indexOf('async function openWithdrawModal()');
    const fn = HTML.slice(fnStart, HTML.indexOf('function closeWithdrawModal()', fnStart));
    assert.ok(fn.includes("fetch('/api/kyc/can-withdraw'"), 'capability call present');
    assert.ok(/if \(!kycData\.canWithdraw\) \{/.test(fn), 'verification state is API-driven');
    const kycIdx = fn.indexOf('!kycData.canWithdraw');
    const showIdx = fn.indexOf("getEl('withdrawKycRequired').style.display = 'block'");
    const minIdx = fn.indexOf('if(totalWithdrawable < APP.MIN_WITHDRAWAL)');
    assert.ok(showIdx > kycIdx, 'the verification screen is only shown inside the canWithdraw=false branch');
    assert.ok(minIdx > showIdx, 'the minimum-withdrawal prompt is evaluated AFTER the verification gate');
    assert.ok(!/APP\.kycVerified|kycData\.canWithdraw\s*=\s*false\s*;/.test(HTML), 'no client-side override');
    assert.ok(HTML.includes('if (data.verificationRequired) {'), 'the submit path still handles a server rejection');
});

test('the $700 amount cannot render before verification (info box lives in the hidden form)', () => {
    const formIdx = HTML.indexOf('<div id="withdrawForm">');
    const infoIdx = HTML.indexOf('id="withdrawInfoText"');
    const kycBlockIdx = HTML.indexOf('<div id="withdrawKycRequired"');
    assert.ok(formIdx > 0 && infoIdx > formIdx, 'the info box is inside #withdrawForm');
    assert.ok(kycBlockIdx > infoIdx, '#withdrawKycRequired is a sibling block');
    assert.ok(/getEl\('withdrawForm'\)\.style\.display = 'none';\s*\n\s*getEl\('withdrawKycRequired'\)\.style\.display = 'block';/.test(HTML),
        'showing verification hides the form (and the minimum it contains)');
});

// --------------------------------------------------------------- documentation
test('7. .env.example documents the requirement and the explicit opt-out', () => {
    assert.ok(ENV_EXAMPLE.includes('WITHDRAWAL_REQUIRES_VERIFICATION=true'),
        'the flag is documented as ON');
    assert.match(ENV_EXAMPLE, /approved/i, 'the doc explains the approve -> minimum order');
    assert.match(ENV_EXAMPLE, /only an explicit `false`/i, 'the fail-safe rule is documented');
    assert.match(ENV_EXAMPLE, /disables it/i, 'the outcome of that opt-out is documented');
});

test('the change is confined to the flag, the gate and the capability response', () => {
    const code = SERVER.split('\n')
        .filter((l) => /WITHDRAWAL_REQUIRES_VERIFICATION/.test(l) && !l.trim().startsWith('//'));
    assert.strictEqual(code.length, 4, 'unexpected flag usage: ' + JSON.stringify(code.map((l) => l.trim())));
    assert.strictEqual(code.filter((l) => l.includes('const WITHDRAWAL_REQUIRES_VERIFICATION =')).length, 1, 'single definition');
    assert.strictEqual(code.filter((l) => l.includes('if (WITHDRAWAL_REQUIRES_VERIFICATION) {')).length, 1, 'single withdraw gate');
    assert.strictEqual(code.filter((l) => l.includes('requiresVerification = WITHDRAWAL_REQUIRES_VERIFICATION')).length, 1, 'single capability read');
});
