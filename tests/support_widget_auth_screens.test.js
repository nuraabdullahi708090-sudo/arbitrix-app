'use strict';

/**
 * SUPPORT WIDGET - PUBLIC AUTHENTICATION SCREENS - regression tests.
 *
 * The retired blue floating assistant (`.support-widget` / `.support-toggle-btn`
 * with the headset icon, plus `#supportPanel`) must not appear on the public
 * authentication screens (Create Account / Sign In), exactly like the marketing
 * landing page, which already draws no launcher.
 *
 * The support surface is ONE decision stored on `<body data-support-surface>`:
 *   pending - the session/flag is still resolving: NEITHER launcher is drawn
 *   native  - the in-app messenger (the CURRENT Kalderix support system)
 *   legacy  - the retired floating assistant (kept only as the app-shell
 *             fallback when the server feature flag is off)
 *   none    - this screen draws NO launcher at all
 *
 * This change gives the auth screens `none` (startup routing, the runtime screen
 * switcher and the logout handler, which shows the auth page directly), and it
 * keeps a signed-out guest chat on the marketing landing page only. Nothing in
 * the messenger, the support API or the authenticated shell was disabled, and no
 * replacement widget was added to the auth screens.
 *
 * These tests execute the REAL helpers (`KxSupportSurface`, `kxOpenSupport`,
 * `kxNativeSupportGuestReady`) in a vm sandbox and pin the real call sites.
 * Run: npm test
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

function extractFunction(name) {
    const start = INDEX.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name + ' must exist in public/index.html');
    let i = INDEX.indexOf('{', start);
    let depth = 0;
    for (; i < INDEX.length; i++) {
        if (INDEX[i] === '{') depth++;
        else if (INDEX[i] === '}') { depth--; if (!depth) return INDEX.slice(start, i + 1); }
    }
    throw new Error('unbalanced braces for ' + name);
}

function slice(from, to) {
    const a = INDEX.indexOf(from);
    assert.ok(a >= 0, 'marker must exist: ' + from);
    const b = INDEX.indexOf(to, a + from.length);
    assert.ok(b > a, 'end marker must follow start: ' + from);
    return INDEX.slice(a, b);
}

const ROUTING = slice('(function startupRouting()', '// Meta Pixel init');
const SHOW_AUTH = slice('function showAuth()', '// THE SUPPORT SURFACE IS DECIDED ONCE');
const LOGOUT_HANDLER = slice("const logoutLink = getEl('logoutLink');",
    "document.querySelectorAll('.sidebar-link[data-section]')");
// The auth screen markup: from #authPage up to the app shell.
const AUTH_MARKUP = slice('<div id="authPage"', '<div id="mainApp"');
const SURFACE_RULES = slice('body[data-support-surface="native"] .support-widget', '/* A dialog owns the screen.');

// A minimal fake element good enough for the helpers under test.
function fakeEl(id) {
    const classes = new Set();
    return {
        id: id || '',
        style: { display: '' },
        dataset: {},
        classList: {
            contains: (c) => classes.has(c),
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c)
        },
        setAttribute() {}
    };
}

// --- 1. The screen decisions -------------------------------------------------

test('1. the startup routing gives the auth screens NO launcher', () => {
    assert.match(SHOW_AUTH, /supportSurface\('none'\)/,
        'showAuth() states the no-launcher decision');
    assert.doesNotMatch(SHOW_AUTH, /supportSurface\('legacy'\)/,
        'the retired assistant is never restored on Create Account / Sign In');
    // The landing page keeps its own (already existing) decision.
    const showLanding = slice('function showLanding()', 'function showAuth()');
    assert.match(showLanding, /supportSurface\('none'\)/);
    // Exactly one anonymous surface: no startup branch resolves to `legacy`.
    assert.strictEqual(ROUTING.split("supportSurface('legacy')").length - 1, 0,
        'no public startup screen draws the retired assistant');
});

test('2. the runtime screen switcher keeps `none` when leaving the landing', () => {
    const fn = extractFunction('openAuthScreen');
    assert.match(fn, /window\.kxSupportSurfaceFor\('none'\)/,
        'openAuthScreen re-states the no-launcher decision for the auth screen');
    assert.doesNotMatch(fn, /kxSupportSurfaceFor\('legacy'\)/);
    assert.doesNotMatch(INDEX, /kxSupportSurfaceFor\('legacy'\)/,
        'nothing in the page restores the retired assistant on a public screen');
});

test('3. logout states the surface: it shows the auth page without going through showAuth', () => {
    assert.ok(LOGOUT_HANDLER.indexOf("getEl('authPage').style.display = 'flex';") >= 0,
        'logout reveals the auth page directly');
    const surf = LOGOUT_HANDLER.indexOf("window.kxSupportSurfaceFor('none')");
    assert.ok(surf > 0, 'logout states the no-launcher decision for that screen');
    const resync = LOGOUT_HANDLER.indexOf('APP.nativeSupport = false;');
    assert.ok(resync > surf,
        'the surface is decided BEFORE the messenger re-syncs, so it can never derive the legacy surface');
    assert.doesNotMatch(LOGOUT_HANDLER, /kxSupportSurfaceFor\('legacy'\)/);
});

// --- 2. Hiding mechanics -----------------------------------------------------

test('4. the `none` surface hides BOTH launchers (CSS, never an inline style)', () => {
    assert.match(SURFACE_RULES,
        /body\[data-support-surface="none"\] \.support-widget,\s*\nbody\[data-support-surface="none"\] \.ns-launcher\{display:none\}/,
        'one rule removes both the retired assistant and the messenger launcher');
    assert.doesNotMatch(INDEX, /supportWidget\.style\.display\s*=/,
        'the widget is hidden by the surface rule, not by an inline style that could be left behind');
    assert.match(INDEX, /<body data-support-surface="pending">/,
        'the static default paints neither launcher before the first decision');
});

test('5. the auth screen markup carries no support widget of its own', () => {
    assert.ok(AUTH_MARKUP.length > 5000, 'auth screen markup located');
    assert.doesNotMatch(AUTH_MARKUP, /support-widget|support-toggle-btn|id="supportPanel"|id="supportToggleBtn"/,
        'no floating support UI inside #authPage');
    assert.doesNotMatch(AUTH_MARKUP, /ns-launcher|kxOpenSupport\(/,
        'no replacement widget was added to the auth screens either');
});

test('6. the retired widget still exists ONCE, for the authenticated fallback', () => {
    assert.strictEqual(INDEX.split('class="support-widget" id="supportWidget"').length - 1, 1,
        'the app shell keeps its single fallback launcher');
    assert.strictEqual(INDEX.split('id="supportToggleBtn"').length - 1, 1);
    assert.match(INDEX, /function toggleSupport\(/, 'its handler is untouched');
    assert.ok(INDEX.indexOf('class="support-widget" id="supportWidget"') > INDEX.indexOf('<div id="mainApp"'),
        'the markup lives inside the authenticated shell, not in a public screen');
});

// --- 3. Behaviour: the controller and the entry points -----------------------

function controllerSandbox() {
    const body = { dataset: {}, className: '' };
    const panel = fakeEl('supportPanel');
    panel.classList.add('open');
    panel.setAttribute = () => {};
    const sandbox = {
        console,
        setTimeout: () => 1,
        clearTimeout: () => {},
        document: { body, getElementById: (id) => (id === 'supportPanel' ? panel : null) },
        window: {}
    };
    vm.createContext(sandbox);
    const src = slice('var KxSupportSurface = {', 'window.KxSupportSurface = KxSupportSurface;');
    vm.runInContext(src + '\nthis.__surface = KxSupportSurface;', sandbox);
    return { sandbox, body, panel, surface: sandbox.__surface };
}

test('7. the controller applies `none` and CLOSES an open legacy panel', () => {
    const h = controllerSandbox();
    h.surface.set('none');
    assert.strictEqual(h.body.dataset.supportSurface, 'none', 'the attribute is the single switch');
    assert.strictEqual(h.panel.classList.contains('open'), false,
        'an open assistant is closed, so its :has() rules cannot linger on an invisible panel');
    // `legacy` owns the panel: it must never be closed by a legacy decision.
    h.panel.classList.add('open');
    h.surface.set('legacy');
    assert.strictEqual(h.panel.classList.contains('open'), true);
    // Unknown values are refused rather than inventing a screen.
    h.surface.set('bogus');
    assert.strictEqual(h.surface.current, 'legacy');
});

test('8. a signed-out guest chat belongs to the marketing landing page only', () => {
    const fn = extractFunction('kxNativeSupportGuestReady');
    const landing = fakeEl('landingPage');
    function run(attrs) {
        const sandbox = {
            console,
            document: {
                body: { dataset: { supportSurface: attrs.surface } },
                getElementById: (id) => (id === 'landingPage' ? landing : null)
            },
            NativeSupport: attrs.noWidget ? undefined : { open() { return true; } }
        };
        sandbox.window = {};
        vm.createContext(sandbox);
        vm.runInContext(fn + '\nthis.__r = kxNativeSupportGuestReady();', sandbox);
        return sandbox.__r;
    }

    landing.style.display = 'block';
    assert.strictEqual(run({ surface: 'none' }), true, 'the landing page may open a guest chat');
    landing.style.display = 'none';
    assert.strictEqual(run({ surface: 'none' }), false,
        'the auth screens also draw no launcher, but they are not a support entry point');
    landing.style.display = 'block';
    assert.strictEqual(run({ surface: 'native' }), false, 'only a `none` screen can guest-open');
    assert.strictEqual(run({ surface: 'pending' }), false, 'a resolving screen is not an entry point');
    assert.strictEqual(run({ surface: 'none', noWidget: true }), false,
        'without the messenger script the guest helper refuses');
});

function openSupportSandbox(opts) {
    const calls = { opened: 0, guest: 0, modal: 0 };
    // The marketing landing page is the only screen that offers a guest chat.
    const landing = fakeEl('landingPage');
    landing.style.display = opts.landingDisplay || 'block';
    const sandbox = {
        console,
        APP: { nativeSupport: opts.native === true, supportSurface: opts.surface },
        NativeSupport: {
            sync() {},
            open(o) {
                if (o && o.guest) { calls.guest += 1; return true; }
                calls.opened += 1;
                return opts.openResult !== false;
            }
        },
        openSupportModal() { calls.modal += 1; },
        closeSupportModal() {},
        document: {
            body: { dataset: { supportSurface: opts.surface } },
            getElementById: (id) => (id === 'landingPage' ? landing : null)
        }
    };
    sandbox.window = {};
    vm.createContext(sandbox);
    const contexts = INDEX.match(/var KX_SUPPORT_CONTEXTS = \{[^}]*\};/)[0];
    const src = contexts
        + '\n' + extractFunction('kxNativeSupportReady')
        + '\n' + extractFunction('kxNativeSupportGuestReady')
        + '\n' + extractFunction('kxSupportContext')
        + '\n' + extractFunction('kxOpenSupport');
    vm.runInContext(src + '\nthis.__open = kxOpenSupport;', sandbox);
    return { sandbox, calls, open: sandbox.__open };
}

test('9. the authenticated platform still opens the NEW messenger', () => {
    const h = openSupportSandbox({ native: true, surface: 'native' });
    assert.strictEqual(h.open('deposit'), true);
    assert.strictEqual(h.calls.opened, 1, 'the in-app messenger is the support surface for a session');
    assert.strictEqual(h.calls.modal, 0, 'no fallback when the messenger opens');
    assert.strictEqual(h.sandbox.APP.supportContext, 'deposit', 'the reason travels with the open');
});

test('10. a public screen never opens the retired assistant', () => {
    // Landing page: the guest messenger.
    const guest = openSupportSandbox({ native: false, surface: 'none' });
    assert.strictEqual(guest.open(), true);
    assert.strictEqual(guest.calls.guest, 1);
    assert.strictEqual(guest.calls.modal, 0);
    // Auth screen (landing hidden): neither the legacy assistant nor a guest chat.
    const auth = openSupportSandbox({ native: false, surface: 'none', landingDisplay: 'none' });
    auth.open('account');
    assert.strictEqual(auth.calls.guest, 0, 'no guest chat on Create Account / Sign In');
    assert.strictEqual(auth.calls.modal, 1, 'falls back to the Support Center, never the assistant');
    assert.doesNotMatch(INDEX, /toggleSupport\(\)[\s\S]{0,80}authPage/,
        'no auth-screen control routes to the retired assistant');
});

// --- 4. Nothing else was disabled -------------------------------------------

test('11. the messenger, its script and the support API are untouched', () => {
    assert.match(INDEX, /<script src="\/native-support\.js"[^>]*defer/,
        'the messenger script is still loaded');
    assert.match(INDEX, /id="supportSidebarLink" onclick="kxOpenSupport\(\)"/,
        'the authenticated sidebar support entry is unchanged');
    assert.match(INDEX, /function kxOpenSupport\(context\)/);
    const nativeSupport = fs.readFileSync(path.join(ROOT, 'public', 'native-support.js'), 'utf8');
    assert.match(nativeSupport, /var SURFACES = \{ pending: true, native: true, legacy: true, none: true \};/);
    assert.match(nativeSupport, /setSurface\(hostNone \? 'none' : \(known \? \(enabled \? 'native' : 'legacy'\) : 'pending'\)\);/,
        'the widget still derives a session surface from the server flag');
});

test('12. no server or database change accompanies the UI decision', () => {
    const providers = ['server.js', 'services/NativeSupport.js'];
    for (const rel of providers) {
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        assert.doesNotMatch(src, /data-support-surface|supportSurface\('none'\)/,
            rel + ' must stay display-agnostic');
    }
});
