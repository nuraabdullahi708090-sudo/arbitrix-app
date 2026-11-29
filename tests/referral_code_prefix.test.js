/**
 * Referral code branding: new codes carry the Kalderix prefix, codes issued
 * under the previous brand keep working.
 *
 * The generator and the format gate are executed from the REAL server.js source
 * in a vm (no server boot), and the client-side mirror is executed from the
 * REAL public/index.html source, so this cannot drift from what ships.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

function slice(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.ok(start > -1, 'missing: ' + startMarker);
    const end = source.indexOf(endMarker, start + startMarker.length);
    assert.ok(end > start, 'missing end marker after: ' + startMarker);
    return source.slice(start, end);
}

// ---- server-side generator + gate, run from the real source
const serverCtx = {
    crypto,
    console,
    CODE_CHARS: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
};
vm.createContext(serverCtx);
vm.runInContext([
    slice(SERVER, "const REFERRAL_CODE_PREFIX = 'KDX-';", '/**\n * Generate a unique referral code'),
    slice(SERVER, 'function isValidReferralCodeFormat(code)', '/**\n * Assign a unique referral code')
].join('\n'), serverCtx);

// ---- client-side mirror of the gate
const clientCtx = { console };
vm.createContext(clientCtx);
vm.runInContext(slice(INDEX, 'function isValidReferralCodeFormat(code)', '\n/**') +
    '\nthis.clientGate = isValidReferralCodeFormat;', clientCtx);

test('1. new referral codes use the Kalderix prefix', () => {
    for (let i = 0; i < 50; i += 1) {
        assert.match(serverCtx.generateSecureReferralCode(), /^KDX-[A-Z2-9]{6}$/);
    }
});

test('2. a generated code always passes the format gate', () => {
    for (let i = 0; i < 25; i += 1) {
        assert.ok(serverCtx.isValidReferralCodeFormat(serverCtx.generateSecureReferralCode()));
    }
});

test('3. legacy ARBI- codes remain valid (backward compatibility)', () => {
    ['ARBI-CBR826', 'ARBI-ADMIN', 'ARBI-TEST01', 'ARBI-REV001'].forEach((code) => {
        assert.ok(serverCtx.isValidReferralCodeFormat(code), code + ' must stay accepted');
    });
});

test('4. the gate still rejects malformed input', () => {
    ['', 'KDX-', 'KDX-ABC', 'KDX-ABCDEFGHI', 'XXX-ABC123', 'KDX ABC123', null, 42]
        .forEach((code) => assert.strictEqual(serverCtx.isValidReferralCodeFormat(code), false,
            'must reject: ' + String(code)));
});

test('5. the client-side mirror accepts both prefixes and rejects junk', () => {
    assert.ok(clientCtx.clientGate('KDX-ABC123'));
    assert.ok(clientCtx.clientGate('ARBI-CBR826'));
    assert.ok(clientCtx.clientGate('kdx-abc123'), 'input is upper-cased before matching');
    assert.strictEqual(clientCtx.clientGate('KDX-'), false);
    assert.strictEqual(clientCtx.clientGate('ZZZ-ABC123'), false);
});

test('6. the signup placeholder and the no-code fallback are rebranded', () => {
    for (const lang of ['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi']) {
        const m = new RegExp("'" + lang + "'[\\s\\S]*?'auth\\.signup\\.referralPlaceholder': '([^']+)'");
        assert.ok(m.test(INDEX));
    }
    assert.strictEqual((INDEX.match(/'auth\.signup\.referralPlaceholder': 'KDX-XXXX'/g) || []).length, 7,
        'every locale uses the new placeholder');
    assert.match(INDEX, /placeholder="KDX-XXXX"/);
    assert.match(INDEX, /APP\.referralCode \|\| 'KDX-XXXXXX'/);
});

test('7. no customer-facing ARBI- placeholder is left behind', () => {
    assert.strictEqual(INDEX.indexOf("'ARBI-XXXX'"), -1);
    assert.strictEqual(INDEX.indexOf('ARBI-XXXXXX'), -1);
    // The only remaining mentions are the legacy-compatibility comments/patterns.
    const userFacing = INDEX.split('\n').filter((line) => /ARBI-/.test(line) && !/^\s*(\/\/|\*)/.test(line));
    assert.deepStrictEqual(userFacing, [], 'ARBI- must survive only in comments');
});

test('8. existing referral attribution paths still parse a legacy code', () => {
    // ?ref= / ?referral= / /ref/<code> all funnel through the same gate.
    const gate = '/^(?:KDX|ARBI)-[A-Z0-9]{4,8}$/';
    assert.ok(INDEX.indexOf(gate) > -1, 'client gate accepts both prefixes');
    assert.ok(SERVER.indexOf(gate) > -1, 'server gate accepts both prefixes');
});
