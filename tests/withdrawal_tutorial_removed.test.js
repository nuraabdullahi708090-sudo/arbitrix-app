/**
 * The withdrawal tutorial promotion was REMOVED.
 *
 * The card ("Need help withdrawing your funds?" / "Watch our step-by-step
 * Kalderix withdrawal tutorial." / Watch Withdrawal Tutorial / Telegram icon /
 * "opens in Telegram in a new tab") pointed at a walkthrough that no longer
 * works. This suite pins the removal and, just as importantly, that NOTHING of
 * the withdrawal feature went with it:
 *
 *   - the card, its four translation keys and its URL are gone from the app;
 *   - the withdrawal form, its inputs, the available balance, the info box, the
 *     history, the support link and the KYC block are untouched;
 *   - the withdrawal RULES (minimum, KYC gate, gate order, server checks) are
 *     unchanged;
 *   - the support bot no longer offers the same dead link either.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const ENGINE = fs.readFileSync(path.join(ROOT, 'services', 'support', 'ConversationEngine.js'), 'utf8');
const I18N = fs.readFileSync(path.join(ROOT, 'services', 'telegram-i18n.js'), 'utf8');
const LANGS = ['en', 'es', 'pt', 'fr', 'ar', 'zh'];
const TUTORIAL_URL = 'https://t.me/ArbitrixAnnouncements/19';
const RETIRED_KEYS = [
    'withdraw.tutorial.title',
    'withdraw.tutorial.body',
    'withdraw.tutorial.cta',
    'withdraw.tutorial.note'
];

/** The whole withdrawal dialog markup (form + KYC block + everything else). */
function withdrawModalMarkup() {
    const start = INDEX.indexOf('<div class="deposit-modal" id="withdrawModal">');
    assert.ok(start > -1, 'the withdrawal dialog exists');
    // The next dialog after it marks the end of this one.
    const next = INDEX.indexOf('<div class="deposit-modal" id="', start + 10);
    assert.ok(next > start, 'a following dialog bounds the withdrawal dialog');
    return INDEX.slice(start, next);
}

const MODAL = withdrawModalMarkup();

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
    return INDEX.slice(start, end + 1);
}

function loadTranslations() {
    const tIdx = INDEX.indexOf('const TRANSLATIONS');
    let i = INDEX.indexOf('{', tIdx);
    let depth = 0;
    let end = -1;
    for (; i < INDEX.length; i++) {
        if (INDEX[i] === '{') depth++;
        else if (INDEX[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(INDEX.slice(tIdx, end + 1) + ';globalThis.__T = TRANSLATIONS;', sandbox);
    return sandbox.__T;
}

const T = loadTranslations();

/* ------------------------------------------------------------------ *
 * 1. The promotion is gone
 * ------------------------------------------------------------------ */

test('1. the tutorial card is gone from the withdrawal dialog', () => {
    assert.strictEqual(MODAL.indexOf('withdrawTutorialBox'), -1, 'the container is removed');
    assert.strictEqual(MODAL.indexOf('withdrawTutorialCta'), -1, 'the button is removed');
});

test('2. its heading, sentence, button label and note are gone in every locale', () => {
    LANGS.forEach((lang) => {
        RETIRED_KEYS.forEach((key) => {
            assert.ok(!Object.prototype.hasOwnProperty.call(T[lang], key),
                lang + ' still defines ' + key);
        });
    });
    // No copy from the card may survive under another key.
    const claims = [
        'Need help withdrawing your funds',
        'Watch our step-by-step',
        'Watch Withdrawal Tutorial',
        'tutorial opens in Telegram'
    ];
    LANGS.forEach((lang) => {
        const values = Object.values(T[lang]).join('\n');
        claims.forEach((claim) => {
            assert.ok(values.indexOf(claim) === -1, lang + ' still contains: ' + claim);
        });
    });
});

test('3. no broken tutorial link remains anywhere in the app', () => {
    assert.strictEqual(INDEX.indexOf(TUTORIAL_URL), -1, 'the dead URL is gone');
    assert.strictEqual(INDEX.indexOf('Announcements/19'), -1, 'no reference to that post id');
    assert.deepStrictEqual(INDEX.match(/https?:\/\/t\.me\/[A-Za-z0-9_\/]+/g) || [], [],
        'the app publishes no Telegram destination at all');
    // No Telegram icon left in the withdrawal dialog either.
    assert.ok(!/fa-telegram/.test(MODAL), 'no Telegram icon in the withdrawal dialog');
});

test('4. no dead handler, selector or style was left behind', () => {
    ['withdrawTutorialBox', 'withdrawTutorialCta', 'renderWithdrawTutorial', 'openWithdrawTutorial']
        .forEach((name) => {
            assert.strictEqual(INDEX.indexOf(name), -1, 'no dangling reference to ' + name);
        });
    // The card used inline styles only, but a class rule would also be dead weight.
    assert.ok(!/\.withdraw-tutorial/.test(INDEX), 'no orphaned CSS rule');
    assert.ok(!/withdraw\.tutorial/.test(INDEX), 'no orphaned dictionary entry');
});

/* ------------------------------------------------------------------ *
 * 2. The withdrawal feature is untouched
 * ------------------------------------------------------------------ */

test('5. the form and its controls are all still present', () => {
    const required = [
        'id="withdrawForm"',
        'id="withdrawAmountInput"',
        'id="withdrawAddressInput"',
        'id="withdrawInfoText"',
        'id="withdrawHistoryList"',
        'id="withdrawKycRequired"',
        'onclick="submitWithdraw()"',
        'onclick="closeWithdrawModal()"'
    ];
    required.forEach((marker) => assert.ok(MODAL.includes(marker), 'missing: ' + marker));
    // Available balance, labels and the address visibility toggle.
    assert.match(MODAL, /data-i18n="withdraw\.available"/);
    assert.match(MODAL, /data-i18n="withdraw\.amount"/);
    assert.match(MODAL, /data-i18n="withdraw\.address"/);
    assert.match(MODAL, /data-i18n="withdraw\.submit"/);
    assert.match(MODAL, /togglePassword\('withdrawAddressInput'\)/);
});

test('6. in-app customer support inside the dialog is preserved', () => {
    assert.match(MODAL, /onclick="kxOpenSupport\('withdrawal'\)"/,
        'the support route is a different feature and stays');
    assert.match(MODAL, /data-i18n="support\.needHelpWithdraw"/);
    // The form's own link is the one the customer sees; the verification block
    // keeps its separate link, as before (two routes, one handler).
    const form = MODAL.slice(MODAL.indexOf('id="withdrawForm"'), MODAL.indexOf('id="withdrawKycRequired"'));
    assert.strictEqual((form.match(/onclick="kxOpenSupport\('withdrawal'\)"/g) || []).length, 1,
        'exactly one support action inside the withdrawal form');
});

test('7. the withdrawal RULES are unchanged', () => {
    // Server: the same constant, the same message shape, the same gate order.
    assert.match(SERVER, /const MIN_WITHDRAWAL_USD = 700;/);
    assert.match(SERVER, /amount < MIN_WITHDRAWAL_USD/);
    assert.match(SERVER, /'Min \$' \+ MIN_WITHDRAWAL_USD/);
    assert.match(SERVER, /if \(WITHDRAWAL_REQUIRES_VERIFICATION\) \{/,
        'the verification gate is still flag-controlled');
    assert.match(SERVER, /app\.post\('\/api\/withdraw\/request'/);

    // Frontend: the same client-side rule, and every gate still runs.
    const open = extractFunction('openWithdrawModal');
    assert.ok(open.includes('totalWithdrawable < APP.MIN_WITHDRAWAL'), 'minimum gate intact');
    assert.ok(open.includes('hasRealDeposit'), 'first-deposit gate intact');
    assert.ok(open.includes('hasTradingActivity'), 'completed-trade gate intact');
    assert.ok(/kycData|canWithdraw/.test(open), 'verification gate intact');
    assert.match(INDEX, /MIN_WITHDRAWAL: 700/);
});

test('8. the submit path is untouched', () => {
    const submit = extractFunction('submitWithdraw');
    assert.ok(submit.includes('submitWithdrawAPI'), 'submit still calls the API wrapper');
    assert.match(INDEX, /async function submitWithdrawAPI\(/);
    assert.match(INDEX, /\/api\/withdraw\/request/);
});

test('9. the dialog still renders the form when opened (runtime)', async () => {
    // openWithdrawModal is driven by APP and by element style/display values, so a
    // small DOM stub is enough to exercise the real function end to end.
    const els = {};
    ['withdrawForm', 'withdrawKycRequired', 'withdrawKycProgressFill', 'withdrawKycProgressText',
        'withdrawInfoText', 'withdrawAmountInput', 'withdrawAddressInput', 'withdrawHistoryList',
        'withdrawModal', 'withdrawStatusText', 'withdrawBalanceDisplay'].forEach((id) => {
        els[id] = {
            id, style: { display: '', width: '' }, textContent: '', innerHTML: '', value: '',
            classList: { add() {}, remove() {} }
        };
    });
    const toasts = [];
    const sandbox = {
        APP: {
            mode: 'live',
            environment: 'PRODUCTION',
            MIN_WITHDRAWAL: 700,
            liveData: { balance: 2000, hasRealDeposit: true, hasTradingActivity: true },
            bonusData: { balance: 0 }
        },
        document: { getElementById: (id) => els[id] || null, querySelector: () => null },
        getEl: (id) => els[id] || null,
        localStorage: { getItem: () => 'test-token' },
        t: (k) => k,
        formatCurrency: (v) => '$' + Number(v).toFixed(2),
        getWithdrawableTotal: () => 2000,
        updateLiveWithdrawStatus: () => {},
        syncSandboxWithdrawHistory: () => {},
        isProfitPausedNow: async () => false,
        showProfitPauseOnWithdraw: () => {},
        showToast: (...args) => toasts.push(args),
        fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ canWithdraw: true }) }),
        console
    };
    vm.createContext(sandbox);
    vm.runInContext(extractFunction('openWithdrawModal') + '; globalThis.__opened = openWithdrawModal();', sandbox);
    await sandbox.__opened;

    assert.deepStrictEqual(toasts, [], 'no eligibility toast for an eligible account');
    assert.strictEqual(els.withdrawKycRequired.style.display, 'none',
        'the verification block stays hidden for an approved user');
    assert.strictEqual(els.withdrawForm.style.display, 'block',
        'the form is what the customer sees');
});

/* ------------------------------------------------------------------ *
 * 3. The same dead link elsewhere in the platform
 * ------------------------------------------------------------------ */

test('10. the support bot no longer offers the withdrawal tutorial', () => {
    assert.strictEqual(ENGINE.indexOf('Announcements/19'), -1, 'the URL left the engine catalogue');
    assert.ok(!/tutorial:\s*'withdrawal'/.test(ENGINE), 'no withdrawal tutorial is attached');
    assert.ok(!/TUTORIALS\.withdrawal/.test(ENGINE), 'no reference to a withdrawal tutorial entry');
    assert.strictEqual(I18N.indexOf('withdrawTutorialLink'), -1, 'the link template is retired');
    // The three deposit tutorials are untouched.
    ['Announcements/17', 'Announcements/16', 'Announcements/18'].forEach((url) => {
        assert.ok(ENGINE.includes(url), 'deposit tutorial kept: ' + url);
    });
    // The withdrawal guidance itself is unchanged and still helpful.
    assert.ok(I18N.includes('withdrawIntro'));
    assert.ok(I18N.includes('withdrawTiming'));
    assert.ok(I18N.includes('withdrawHelpPrompt'));
});

test('11. no public page still promotes it', () => {
    fs.readdirSync(path.join(ROOT, 'public'))
        .filter((f) => f.endsWith('.html'))
        .forEach((f) => {
            const text = fs.readFileSync(path.join(ROOT, 'public', f), 'utf8');
            assert.strictEqual(text.indexOf('Announcements/19'), -1,
                f + ' still links the removed withdrawal tutorial');
        });
});
