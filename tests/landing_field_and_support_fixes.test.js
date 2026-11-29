'use strict';

/**
 * LANDING / REGISTRATION FINAL UI CLEANUP.
 *
 * Three narrow changes, pinned at the level they can actually break:
 *
 *   1. REGISTRATION FORM - the leading icon was painted on top of the input text
 *      (the design layer's `padding` shorthand reset the base rule's 44px icon
 *      gutter). The gutter is re-reserved with LOGICAL sides, so it also mirrors
 *      for Arabic, and the reveal button mirrors to the opposite side.
 *   2. OPERATING LICENCE - the public landing footer and the auth screen no longer
 *      carry the link; the signed-in app footer keeps exactly one. The viewer stays
 *      public at /operating-license.
 *   3. SUPPORT - the landing page's "Contact Support" opens the NEW messenger
 *      (guest mode: welcome + sign-in action) instead of the Support Center, and
 *      the retired assistant is never shown on the landing.
 *
 * The widget half is executed for real in a fake DOM, so "a visitor can open it and
 * nothing is sent" is observed rather than pattern-matched.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const INDEX = read('public/index.html');
const WIDGET = read('public/native-support.js');
const SERVER = read('server.js');

const LANGS = ['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'];

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

function collectText(node) {
    const out = [];
    const walk = (n) => {
        if (!n) return;
        if (n.textContent) out.push(n.textContent);
        (n.children || []).forEach(walk);
    };
    walk(node);
    return out;
}

function makeEl(tag) {
    const classes = new Set();
    const node = {
        tagName: String(tag).toUpperCase(),
        children: [], parentNode: null, textContent: '', style: {}, dataset: {}, attrs: {},
        listeners: {}, disabled: false, value: '', placeholder: '', maxLength: 0, type: '',
        scrollTop: 0, scrollHeight: 0,
        classList: {
            add(c) { classes.add(c); },
            remove(c) { classes.delete(c); },
            contains(c) { return classes.has(c); },
            toggle(c, on) { if (on) classes.add(c); else classes.delete(c); }
        },
        // `el.innerHTML = ''` is how the widget resets a container; a fake that only
        // stored the string would leave the old children in place and make the
        // "composer is replaced" assertion lie.
        get innerHTML() { return node._html || ''; },
        set innerHTML(v) { node._html = String(v); if (v === '') node.children.length = 0; },
        get className() { return Array.from(classes).join(' '); },
        set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
        appendChild(child) { child.parentNode = node; node.children.push(child); return child; },
        setAttribute(k, v) { node.attrs[k] = String(v); },
        // A real DOM keeps dataset and the attribute in sync; mirror that here so the
        // widget's attribute read behaves exactly as it does in a browser.
        getAttribute(k) {
            if (k === 'data-support-surface' && node.dataset.supportSurface != null) return node.dataset.supportSurface;
            return node.attrs[k] != null ? node.attrs[k] : null;
        },
        addEventListener(ev, fn) { (node.listeners[ev] = node.listeners[ev] || []).push(fn); },
        querySelector(sel) {
            const want = String(sel).replace(/^\./, '');
            const walk = (parent) => {
                for (const c of parent.children) {
                    if (String(c.className || '').split(/\s+/).includes(want)) return c;
                    const found = walk(c);
                    if (found) return found;
                }
                return null;
            };
            return walk(node);
        },
        querySelectorAll() { return []; }
    };
    return node;
}

function bootGuestWidget(cfg) {
    const options = cfg || {};
    const body = makeEl('body');
    body.dataset.supportSurface = 'none';       // the marketing landing page
    const calls = [];
    const intervals = [];
    const authCalls = [];
    const winListeners = {};

    const sandbox = {
        console, JSON, Math, Date, Object, Array, Number, String,
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: (fn) => { intervals.push(fn); return intervals.length; },
        clearInterval: () => {},
        fetch: (url, opts) => {
            calls.push({ url: String(url), method: (opts && opts.method) || 'GET' });
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, conversations: [] }) });
        },
        localStorage: {
            getItem: (k) => (k === 'jwt_token' ? (options.token || '') : null),
            setItem() {}, removeItem() {}
        },
        document: {
            body,
            createElement: (tag) => makeEl(tag),
            getElementById: () => null,
            querySelector: () => null,
            addEventListener() {}
        },
        APP: { nativeSupport: false, nativeSupportKnown: true, supportSurface: 'none' },
        t: (key) => key
    };
    sandbox.window = {
        addEventListener: (ev, fn) => { (winListeners[ev] = winListeners[ev] || []).push(fn); },
        openAuthScreen: (mode) => authCalls.push(mode),
        location: { href: '' }
    };
    vm.createContext(sandbox);
    vm.runInContext(WIDGET, sandbox, { filename: 'native-support.js' });

    const widget = sandbox.window.NativeSupport;
    return {
        body, sandbox, calls, intervals, authCalls, widget,
        panels: () => body.children.filter((c) => String(c.className).split(/\s+/).includes('ns-panel'))
    };
}

/* ------------------------------------------------------------------ *
 * 1. registration / login fields
 * ------------------------------------------------------------------ */

test('1a. the icon gutter is re-declared with logical sides, after the shorthand', () => {
    const shorthandAt = INDEX.indexOf('.input-field, input[type="text"], input[type="email"], input[type="password"],');
    assert.ok(shorthandAt > 0, 'the design layer still styles inputs as a group');
    const shorthand = INDEX.slice(shorthandAt, INDEX.indexOf('}', shorthandAt));
    assert.match(shorthand, /padding:10px 12px/, 'the shorthand that caused the bug is still the base');

    // The fix must come AFTER it (it is a later, more specific rule) and must use
    // longhands, because a shorthand here would just reintroduce the reset.
    const fixAt = INDEX.indexOf('.input-wrapper .input-field { padding-inline-start:44px; }');
    assert.ok(fixAt > shorthandAt, 'the gutter rule follows the shorthand');
    assert.match(INDEX, /\.input-wrapper \.input-field \{ padding-inline-start:44px; \}/,
        'the leading icon reserves 44px on the START side');
    assert.match(INDEX, /\.input-wrapper:has\(\.password-toggle\) \.input-field \{ padding-inline-end:44px; \}/,
        'a reveal button reserves 44px on the END side');
    assert.match(INDEX, /\.input-icon \{ left:auto; right:auto; inset-inline-start:14px; \}/,
        'the leading icon is positioned logically (it mirrors in RTL)');
    assert.match(INDEX, /\.password-toggle \{ left:auto; right:auto; inset-inline-end:14px; \}/,
        'so is the reveal button');
    assert.match(INDEX, /\.input-wrapper:has\(\.input-icon-end\) \.input-field \{ padding-inline-start:12px; padding-inline-end:44px; \}/,
        'a TRAILING icon reserves the gutter on the end side instead');
    assert.match(INDEX, /\.input-icon-end \{ inset-inline-start:auto; inset-inline-end:14px; \}/);
});

test('1b. the dead RTL icon rules are gone (they targeted structures that do not exist)', () => {
    // `.input-icon i` would need an <i> INSIDE the icon and `.input-icon input` an
    // input inside it; the icon IS the <i> and the input is its sibling, so neither
    // ever matched and RTL was never mirrored.
    assert.ok(!INDEX.includes('html[dir="rtl"] .input-icon i{'), 'no dead selector');
    assert.ok(!INDEX.includes('html[dir="rtl"] .input-icon input{'), 'no dead selector');
    assert.ok(!/html\[dir="rtl"\] \.input-icon\b/.test(INDEX),
        'RTL is handled by the logical properties, not by an RTL override block');
});

test('1c. every auth field still declares its icon, and the trailing one uses the end class', () => {
    const fields = ['loginEmail', 'loginPassword', 'signupName', 'signupEmail', 'signupPassword',
        'signupConfirm', 'signupReferral'];
    fields.forEach((id) => {
        const at = INDEX.indexOf('id="' + id + '"');
        assert.ok(at > 0, id + ' still exists');
        const after = INDEX.slice(at, at + 900);
        assert.match(after, /class="[^"]*\binput-icon\b[^"]*"/, id + ' keeps its leading icon');
    });
    // The forgot-password field carries a TRAILING icon, now as a class (no inline
    // positioning), so it mirrors with the rest of the form.
    assert.match(INDEX, /<i class="fas fa-envelope input-icon input-icon-end"><\/i>/);
    assert.ok(!/class="fas fa-envelope input-icon" style="right: 14px/.test(INDEX),
        'no inline right:14px / transform:none override is left');
});

test('1d. the icon-bearing wrappers and reveal buttons are all still there', () => {
    const wrappers = (INDEX.match(/class="input-wrapper"/g) || []).length;
    assert.ok(wrappers >= 8, 'the icon-bearing wrappers are still there (' + wrappers + ')');
    const toggles = (INDEX.match(/class="password-toggle"/g) || []).length;
    assert.ok(toggles >= 3, 'the reveal buttons are still there (' + toggles + ')');
});

/* ------------------------------------------------------------------ *
 * 2. operating licence placement
 * ------------------------------------------------------------------ */

test('2a. the landing page and the auth screen carry no licence link', () => {
    const landingAt = INDEX.indexOf('<div id="landingPage"');
    const authAt = INDEX.indexOf('<div id="authPage"');
    const appAt = INDEX.indexOf('<div id="mainApp"');
    assert.ok(landingAt > 0 && authAt > landingAt && appAt > authAt, 'the three screens are locatable');
    const count = (s) => (s.match(/href="\/operating-license"/g) || []).length;
    assert.strictEqual(count(INDEX.slice(landingAt, authAt)), 0, 'landing: none');
    assert.strictEqual(count(INDEX.slice(authAt, appAt)), 0, 'auth: none');
    assert.strictEqual(count(INDEX.slice(appAt)), 1, 'app shell: exactly one');
    assert.strictEqual(count(INDEX), 1, 'the whole document has one entry point');
    assert.ok(!INDEX.includes('landing-footer-license'), 'the landing wrapper rule went with it');
    assert.ok(!INDEX.includes('auth-license-link'), 'so did the auth-only class');
});

test('2b. the viewer itself stays public and reachable', () => {
    assert.match(SERVER, /app\.get\(\['\/operating-license', '\/operating-license\/'\]/,
        'the route is untouched, so the page is still reachable by URL');
    const page = read('public/operating-license.html');
    assert.ok(!/jwt_token|localStorage|document\.cookie|\/api\//i.test(page),
        'and still reads no session (no token, no storage, no API)');
});

/* ------------------------------------------------------------------ *
 * 3. the support surface
 * ------------------------------------------------------------------ */

test('3a. the landing opens the NEW widget, not the retired assistant or the modal', () => {
    const start = INDEX.indexOf('function kxOpenSupport(');
    const fn = INDEX.slice(start, start + 5000);
    assert.match(fn, /kxNativeSupportGuestReady/, 'the guest path is consulted');
    assert.match(fn, /NativeSupport\.open\(\{ context: topic, guest: true \}\)/, 'the widget is opened in guest mode');
    const guestAt = fn.indexOf('kxNativeSupportGuestReady');
    const modalAt = fn.indexOf('openSupportModal()');
    assert.ok(guestAt > 0 && modalAt > guestAt, 'and the Support Center is only the fallback');

    // The guest helper is a strict condition: the no-launcher screen + the widget.
    const helper = INDEX.slice(INDEX.indexOf('function kxNativeSupportGuestReady('),
        INDEX.indexOf('function kxNativeSupportReady('));
    assert.match(helper, /dataset\.supportSurface === 'none'/, 'only a screen with no launcher');
    assert.match(helper, /typeof NativeSupport !== 'undefined'/, 'only when the widget is loaded');
    assert.match(helper, /typeof NativeSupport\.open === 'function'/);

    // The retired assistant can never be reached from the landing: the surface is
    // 'none' there and the stylesheet hides BOTH launchers for it.
    assert.match(INDEX, /body\[data-support-surface="none"\] \.ns-launcher\{display:none\}/);
    assert.match(INDEX, /body\[data-support-surface="none"\] \.support-widget,/);
});

test('3b. the widget accepts a guest open only on the no-launcher surface, with no session', () => {
    assert.match(WIDGET, /var guest = !!\(opts && typeof opts === 'object' && opts\.guest\);/);
    assert.match(WIDGET,
        /if \(surfaceNow !== 'native' && !\(guest && surfaceNow === 'none' && !token\(\)\)\) return false;/,
        'a guest open needs surface none AND no token');
    assert.match(WIDGET, /var surfaceNow = state\.surface \|\| hostSurface\(\);/,
        'an unsynced widget reads the published attribute rather than null');
    assert.match(WIDGET, /function hostSurface\(\)[\s\S]{0,240}getAttribute\('data-support-surface'\)/,
        'and it READS the attribute (setSurface stays the only writer)');
    // Guest path: no poll, no thread read, no badge watcher.
    const openBody = WIDGET.slice(WIDGET.indexOf('function open(opts)'), WIDGET.indexOf('function hide()'));
    const guestAt = openBody.indexOf('if (guest) {');
    const pollAt = openBody.indexOf('poll();');
    assert.ok(guestAt > 0 && pollAt > guestAt, 'the guest branch returns before poll()');
    assert.match(openBody, /state\.guest = true;\s*renderGuest\(\);\s*return true;/);
});

test('3c. closing a guest panel does not fire a request or reveal a launcher', () => {
    const hideBody = WIDGET.slice(WIDGET.indexOf('function hide()'), WIDGET.indexOf('var NativeSupport = {'));
    assert.match(hideBody, /if \(wasGuest\) return;/, 'it returns before show()/refreshBadge()');
    const idx = WIDGET.indexOf('if (wasGuest) return;');
    assert.ok(idx > 0 && WIDGET.indexOf('refreshBadge(true)', idx) > idx,
        'the early return sits before the badge refresh');
});

test('3d. the guest panel reuses the ONE welcome renderer (no duplicate greeting)', () => {
    assert.strictEqual(WIDGET.split("copy('welcome')").length - 1, 1,
        'the welcome is still rendered from exactly one place');
    const start = WIDGET.indexOf('function renderGuest()');
    const guest = WIDGET.slice(start, WIDGET.indexOf('function syncGuestPanel(', start));
    assert.match(guest, /renderWelcome\(\)/, 'the guest state reuses it');
    assert.ok(!guest.includes("copy('welcome')"), 'and does not re-render the greeting itself');
});

test('3e. a guest panel survives sync() and hands over when a session resolves', () => {
    assert.match(WIDGET, /if \(syncGuestPanel\(enabled\)\) return;/, 'sync delegates to the guard');
    const start = WIDGET.indexOf('function syncGuestPanel(');
    const helper = WIDGET.slice(start, start + 900);
    assert.match(helper, /if \(!state\.guest\) return false;/, 'a normal panel is untouched');
    assert.match(helper, /if \(!token\(\) \|\| !enabled\) return true;/, 'no session / no hostable surface: leave it');
    assert.match(helper, /state\.guest = false;/, 'a resolved session takes over');
    assert.match(helper, /if \(state\.open\) \{ hide\(\); open\(\); \}/, 'through the authenticated path');
});

test('3f. running the real widget: a visitor gets the welcome, the note and a sign-in action', () => {
    const h = bootGuestWidget();
    assert.strictEqual(h.widget.open({ guest: true }), true, 'the guest open succeeds');

    const panel = h.panels()[0];
    assert.ok(panel && panel.classList.contains('open'), 'the panel is open');

    const bodyEl = panel.children.find((c) => String(c.className) === 'ns-body');
    const texts = collectText(bodyEl);
    assert.ok(texts.some((t) => /Welcome to Kalderix Support/.test(t)), 'the welcome is rendered');
    assert.strictEqual(texts.filter((t) => /Welcome to Kalderix Support/.test(t)).length, 1,
        'exactly once (no duplicate greeting)');
    assert.ok(texts.some((t) => t === 'ns.guestNote'), 'the account note is rendered');

    const foot = panel.children.find((c) => String(c.className) === 'ns-foot');
    const button = foot && foot.children.find((c) => String(c.className) === 'ns-signin');
    assert.ok(button, 'the sign-in action is rendered');
    assert.strictEqual(button.textContent, 'ns.guestCta');
    assert.strictEqual(foot.querySelector('.ns-row'), null, 'the composer is replaced, not shown');

    assert.deepStrictEqual(h.calls, [], 'a guest open talks to no API at all');
});

test('3g. the sign-in action closes the panel and lands on the auth screen', () => {
    const h = bootGuestWidget();
    h.widget.open({ guest: true });
    const panel = h.panels()[0];
    const foot = panel.children.find((c) => String(c.className) === 'ns-foot');
    const button = foot.children.find((c) => String(c.className) === 'ns-signin');

    button.listeners.click.forEach((fn) => fn());
    assert.deepStrictEqual(h.authCalls, ['signin'], 'openAuthScreen("signin") is called');
    assert.strictEqual(panel.classList.contains('open'), false, 'and the panel closes');
    assert.deepStrictEqual(h.calls, [], 'still no API traffic');
    // Closing a guest panel must not ask for the unread badge or start a poller.
    assert.strictEqual(h.intervals.length, 0, 'no timer was created');
});

test('3h. closing a guest panel by hand is silent too', () => {
    const h = bootGuestWidget();
    h.widget.open({ guest: true });
    h.widget.close();          // the public name for hide()
    assert.strictEqual(h.panels()[0].classList.contains('open'), false);
    assert.deepStrictEqual(h.calls, [], 'no request');
    assert.strictEqual(h.intervals.length, 0, 'no watcher');
});

test('3i. a guest panel is never opened while a session exists', () => {
    const h = bootGuestWidget({ token: 'test-token' });
    assert.strictEqual(h.widget.open({ guest: true }), false,
        'a signed-in visitor uses the authenticated path instead');
    assert.deepStrictEqual(h.panels(), [], 'nothing is built');
});

test('3j. the guest copy exists in all six locales', () => {
    const m = INDEX.match(/const NS_TRANSLATIONS = (\{.*?\});\n/s);
    assert.ok(m, 'the widget dictionary is locatable');
    const dict = JSON.parse(m[1]);
    assert.deepStrictEqual(Object.keys(dict).sort(), LANGS.slice().sort(), 'all six languages');
    const sets = LANGS.map((l) => Object.keys(dict[l]).sort().join('|'));
    assert.strictEqual(new Set(sets).size, 1, 'identical key sets');
    LANGS.forEach((l) => {
        ['ns.guestNote', 'ns.guestCta'].forEach((key) => {
            assert.ok(dict[l][key] && String(dict[l][key]).trim().length >= 2, l + ' ' + key + ' is set');
        });
        assert.ok(!/\{\{/.test(dict[l]['ns.guestNote']), l + ': the note takes no placeholders');
    });
    // The note must not promise an answer: it explains that a chat needs an account.
    assert.match(dict.en['ns.guestNote'], /sign in/i);
    assert.ok(!/24\/7|guarantee|instant/i.test(dict.en['ns.guestNote']));
});
