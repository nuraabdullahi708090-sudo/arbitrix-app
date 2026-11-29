'use strict';

/**
 * Vietnamese on the SECONDARY public pages: partners.html, reset-password.html
 * and deposit-tutorials.html.
 *
 * WHY THIS FILE EXISTS
 *   The seven-locale release added `vi` to the app shell, the landing page and the
 *   auth screens, and each of these three pages already carried a complete
 *   Vietnamese dictionary - but their language LISTS still stopped at six locales:
 *
 *     partners.html         SUPPORTED_LANGS = [es, pt, fr, ar, zh, en]
 *     reset-password.html   supported       = [es, pt, fr, ar, zh, en]
 *     deposit-tutorials.html SUPPORTED      = [en, es, pt, fr, ar, zh]
 *
 *   Consequences (all reproduced before the fix): a Vietnamese browser was served
 *   English on every one of them; the /partners selector had no Vietnamese option
 *   (and its accessible name fell back to "Language: English"); and
 *   /deposit-tutorials could not even honour a stored `arbi_lang=vi`, so its
 *   Vietnamese dictionary was unreachable dead code.
 *
 * WHAT IS ASSERTED
 *   1. all three language lists now match the app's own seven locales;
 *   2. automatic detection resolves `vi` from the browser;
 *   3. a stored / manual choice is honoured and applied (the dictionary is really
 *      used - the rendered text equals the vi translation, not just the attribute);
 *   4. the /partners selector exposes seven options with a Vietnamese one whose
 *      accessible name is correct;
 *   5. no other locale regressed.
 *
 * HOW: the REAL inline script of each page runs in a vm against a fake DOM that
 * records textContent, so nothing is re-implemented in the test. No network, no
 * database, no server boot.
 *
 * Run: npm test
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { sha256FileLf } = require('./helpers/text');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const PARTNERS = read('public/partners.html');
const RESET = read('public/reset-password.html');
const TUTORIALS = read('public/deposit-tutorials.html');
const INDEX = read('public/index.html');

const VI = 'vi';
const APP_LANGS = ['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'];

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */
function inlineScript(html) {
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m, 'the page must ship an inline <script>');
    return m[1];
}

/** Evaluate the page's own `TRANSLATIONS` literal and return it. */
function pageTranslations(html, decl) {
    const script = inlineScript(html);
    const start = script.indexOf(decl);
    assert.ok(start >= 0, 'the page must define ' + decl);
    let i = script.indexOf('{', start);
    let depth = 0;
    let end = -1;
    for (; i < script.length; i += 1) {
        if (script[i] === '{') depth += 1;
        else if (script[i] === '}') { depth -= 1; if (!depth) { end = i; break; } }
    }
    const box = {};
    vm.createContext(box);
    const name = decl.replace(/^(?:var|const|let)\s+/, '');
    vm.runInContext(script.slice(start, end + 1) + ';globalThis.__T = ' + name + ';', box);
    return box.__T;
}

function makeEl(attrs) {
    const el = {
        textContent: '',
        innerHTML: '',
        value: '',
        placeholder: '',
        title: '',
        type: 'text',
        style: {},
        dataset: {},
        children: [],
        _attrs: Object.assign({}, attrs || {}),
        classList: {
            _set: new Set(),
            add(c) { this._set.add(c); },
            remove(c) { this._set.delete(c); },
            contains(c) { return this._set.has(c); },
            toggle(c, on) {
                if (on === undefined) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); }
                else if (on) this._set.add(c);
                else this._set.delete(c);
            }
        },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
        setAttribute(k, v) { this._attrs[k] = String(v); },
        removeAttribute(k) { delete this._attrs[k]; },
        addEventListener() {},
        removeEventListener() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        closest() { return makeEl(); },
        appendChild(c) { this.children.push(c); return c; },
        focus() {},
        click() {},
        load() {}
    };
    return el;
}

/** The data-i18n / data-i18n-placeholder nodes present in the page markup. */
function i18nNodesOf(html) {
    const i18n = [];
    const holders = [];
    const re = /data-i18n(-placeholder)?="([^"]+)"/g;
    let m;
    while ((m = re.exec(html)) !== null) {
        const key = m[2];
        if (m[1]) {
            const el = makeEl();
            el._attrs['data-i18n-placeholder'] = key;
            holders.push(el);
        } else {
            const el = makeEl();
            el._attrs['data-i18n'] = key;
            i18n.push(el);
        }
    }
    return { i18n, holders };
}

/** The `.language-option` buttons declared inside #partnerLangMenu. */
function partnerOptionNodes(html) {
    if (html.indexOf('id="partnerLangMenu"') === -1) return [];
    const start = html.indexOf('id="partnerLangMenu"');
    assert.ok(start > 0, 'the /partners selector menu must exist');
    const end = html.indexOf('</div>', start);
    const slice = html.slice(start, end);
    const nodes = [];
    const re = /class="language-option"[^>]*data-lang="([a-z]{2})"/g;
    let m;
    while ((m = re.exec(slice)) !== null) nodes.push(makeEl({ 'data-lang': m[1] }));
    return nodes;
}

/**
 * Run a page's real inline script against a fake DOM.
 * `url` feeds `location`; `meta` answers document.querySelector for meta tags.
 */
function runPage(html, options) {
    const opts = options || {};
    const stored = {};
    if (opts.storedLang !== undefined) stored.arbi_lang = opts.storedLang;

    const nodes = i18nNodesOf(html);
    const options_ = partnerOptionNodes(html);
    const elements = new Map();
    const documentElement = makeEl();
    const calls = { fetch: [] };
    const docListeners = {};

    const sandbox = {};
    sandbox.console = { log() {}, warn() {}, error() {} };
    sandbox.navigator = {
        languages: opts.browserLangs || [opts.browserLang || 'en-US'],
        language: (opts.browserLangs || [opts.browserLang || 'en-US'])[0]
    };
    sandbox.localStorage = {
        store: stored,
        getItem(k) { return Object.prototype.hasOwnProperty.call(this.store, k) ? this.store[k] : null; },
        setItem(k, v) { this.store[k] = String(v); },
        removeItem(k) { delete this.store[k]; }
    };
    sandbox.sessionStorage = { store: {}, getItem() { return null; }, setItem() {} };
    sandbox.location = { search: opts.search || '', hash: '', pathname: '/', href: 'https://arbitrix.pro/' };
    // The pages parse the query string for the reset token.
    sandbox.URLSearchParams = URLSearchParams;
    sandbox.URL = URL;
    sandbox.fetch = (url) => {
        calls.fetch.push(String(url));
        const body = opts.fetchBody || { success: true, valid: true, email: 'customer@example.test' };
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    };
    sandbox.document = {
        documentElement,
        title: '',
        readyState: 'complete',
        body: makeEl(),
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, makeEl());
            return elements.get(id);
        },
        createElement(tag) { return makeEl({ tag: tag }); },
        querySelector(sel) {
            if (opts.meta && String(sel).indexOf('meta[') === 0) return opts.meta;
            return null;
        },
        querySelectorAll(sel) {
            if (sel === '[data-i18n]') return nodes.i18n;
            if (sel === '[data-i18n-placeholder]') return nodes.holders;
            if (String(sel).indexOf('.language-option') !== -1) return options_;
            if (String(sel).indexOf('[data-lang]') !== -1) return options_;
            return [];
        },
        addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
        removeEventListener() {}
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;

    vm.createContext(sandbox);
    vm.runInContext(inlineScript(html), sandbox);
    // reset-password applies its translations from DOMContentLoaded, exactly as in a
    // real page load; firing it here keeps the harness faithful.
    (docListeners.DOMContentLoaded || []).forEach((fn) => { try { fn(); } catch (e) { /* page-owned */ } });
    return { sandbox, nodes, options: options_, documentElement, elements, calls, localStorage: sandbox.localStorage };
}

const textFor = (run, key) => {
    const hit = run.nodes.i18n.filter((n) => n.getAttribute('data-i18n') === key);
    assert.ok(hit.length > 0, 'the markup must carry data-i18n="' + key + '"');
    // Pages write either innerHTML (partners, reset-password) or textContent
    // (deposit-tutorials); both are the rendered text.
    return hit[0].textContent || hit[0].innerHTML;
};

/* ------------------------------------------------------------------ *
 * 1. The three language lists agree with the app
 * ------------------------------------------------------------------ */
test('1. all three secondary pages support the same seven locales as the app', () => {
    const appList = INDEX.match(/SUPPORTED_LANGUAGES = \[([^\]]+)\]/);
    assert.ok(appList, 'the app must declare SUPPORTED_LANGUAGES');
    const appLangs = appList[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean);
    assert.deepStrictEqual(appLangs, APP_LANGS, 'the app ships seven locales');

    const partners = PARTNERS.match(/var SUPPORTED_LANGS = \[([^\]]+)\]/);
    const reset = RESET.match(/const supported = \[([^\]]+)\]/);
    const tutorials = TUTORIALS.match(/var SUPPORTED = \[([^\]]+)\]/);
    assert.ok(partners && reset && tutorials, 'each page must declare its language list');

    const parse = (m) => m[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean).sort();
    assert.deepStrictEqual(parse(partners), APP_LANGS.slice().sort(), 'partners.html must list all seven locales');
    assert.deepStrictEqual(parse(reset), APP_LANGS.slice().sort(), 'reset-password.html must list all seven locales');
    assert.deepStrictEqual(parse(tutorials), APP_LANGS.slice().sort(), 'deposit-tutorials.html must list all seven locales');
    [['partners.html', partners], ['reset-password.html', reset], ['deposit-tutorials.html', tutorials]]
        .forEach(([name, m]) => assert.ok(parse(m).indexOf(VI) !== -1, name + ' must include vi'));
});

/* ------------------------------------------------------------------ *
 * 2. /partners - detection, selector and manual switching
 * ------------------------------------------------------------------ */
test('2. /partners: a Vietnamese browser is detected (no stored preference)', () => {
    const run = runPage(PARTNERS, { browserLangs: ['vi-VN', 'en-US'] });
    assert.strictEqual(run.sandbox.currentLang, 'vi', 'vi-VN must resolve to vi');
    assert.strictEqual(run.documentElement.lang, 'vi', '<html lang> must be vi');
    assert.strictEqual(run.localStorage.store.arbi_lang, 'vi', 'the detection is remembered like the app does');
});

test('2b. /partners: detection prefers the first supported browser language', () => {
    const run = runPage(PARTNERS, { browserLangs: ['de-DE', 'vi-VN'] });
    assert.strictEqual(run.sandbox.currentLang, 'vi', 'an unsupported language is skipped, not fatal');
});

test('3. /partners: the selector exposes seven options including Vietnamese', () => {
    const options = partnerOptionNodes(PARTNERS).map((n) => n.getAttribute('data-lang'));
    assert.deepStrictEqual(options.slice().sort(), APP_LANGS.slice().sort(),
        'the menu must offer exactly the seven supported locales');
    assert.match(PARTNERS, /data-lang="vi"[^>]*onclick="setLanguage\('vi'\)"/,
        'the Vietnamese option must switch through the existing setLanguage()');
    assert.match(PARTNERS, /<span>Ti\u1ebfng Vi\u1ec7t<\/span>/, 'the option must carry its native label');
    assert.match(PARTNERS, /data-lang="vi"[^\n]*\u{1F1FB}\u{1F1F3}/u, 'the Vietnamese option keeps the flag convention');
});

test('3b. /partners: choosing Vietnamese renders the Vietnamese dictionary and persists', () => {
    const run = runPage(PARTNERS, { browserLang: 'en-US', storedLang: 'en' });
    const T = pageTranslations(PARTNERS, 'const TRANSLATIONS');
    assert.strictEqual(textFor(run, 'partners.heroBadge'), T.en['partners.heroBadge'], 'starts in English');

    run.sandbox.setLanguage('vi');

    assert.strictEqual(run.sandbox.currentLang, 'vi');
    assert.strictEqual(run.documentElement.lang, 'vi');
    assert.strictEqual(run.localStorage.store.arbi_lang, 'vi', 'the shared arbi_lang key is reused');
    assert.strictEqual(textFor(run, 'partners.heroBadge'), T.vi['partners.heroBadge'],
        'the rendered text must be the vi value, not the key and not English');
    assert.notStrictEqual(T.vi['partners.heroBadge'], T.en['partners.heroBadge'],
        'the vi value must actually differ from English');
    assert.strictEqual(run.elements.get('partnerLangCode').textContent, 'VI', 'the trigger shows VI');
    assert.strictEqual(run.elements.get('partnerLangBtn').getAttribute('aria-label'), 'Language: Vietnamese',
        'the accessible name must name Vietnamese (not fall back to English)');
    const active = run.options.filter((o) => o.classList.contains('active')).map((o) => o.getAttribute('data-lang'));
    assert.deepStrictEqual(active, ['vi'], 'exactly the Vietnamese option is marked active');
});

test('3c. /partners: switching back restores English and no other locale regressed', () => {
    const T = pageTranslations(PARTNERS, 'const TRANSLATIONS');
    const run = runPage(PARTNERS, { browserLang: 'en-US', storedLang: 'vi' });
    assert.strictEqual(run.sandbox.currentLang, 'vi', 'a stored choice wins over the browser');
    run.sandbox.setLanguage('en');
    assert.strictEqual(textFor(run, 'partners.heroBadge'), T.en['partners.heroBadge']);
    run.sandbox.setLanguage('es');
    assert.strictEqual(textFor(run, 'partners.heroBadge'), T.es['partners.heroBadge']);
    run.sandbox.setLanguage('de');
    assert.strictEqual(run.sandbox.currentLang, 'en', 'an unsupported code still falls back to English');
});

/* ------------------------------------------------------------------ *
 * 3. /reset-password - detection and saved preference
 * ------------------------------------------------------------------ */
test('4. /reset-password: a Vietnamese browser is detected', () => {
    const T = pageTranslations(RESET, 'const TRANSLATIONS');
    const run = runPage(RESET, { browserLangs: ['vi-VN'] });
    // currentLang is script-scoped on this page, so the resolved locale is read
    // from what it actually renders.
    assert.strictEqual(run.documentElement.lang, 'vi');
    const key = Object.keys(T.vi).find((k) => T.vi[k] !== T.en[k] && run.nodes.i18n.some((n) => n.getAttribute('data-i18n') === k));
    assert.ok(key, 'the page must have at least one translated key in use');
    assert.strictEqual(textFor(run, key), T.vi[key], 'the rendered text is the vi value');
});

test('4b. /reset-password: the saved Vietnamese preference is applied to the page text', () => {
    const T = pageTranslations(RESET, 'const TRANSLATIONS');
    const run = runPage(RESET, { browserLang: 'en-US', storedLang: 'vi' });
    assert.strictEqual(run.documentElement.lang, 'vi', 'the stored preference survives an English browser');
    const key = Object.keys(T.vi).find((k) => T.vi[k] !== T.en[k] && run.nodes.i18n.some((n) => n.getAttribute('data-i18n') === k));
    assert.ok(key, 'the page must have at least one translated key in use');
    assert.strictEqual(textFor(run, key), T.vi[key], 'the rendered text is the vi value');
});

test('4c. /reset-password: an unsupported stored value falls back to detection, not to a blank page', () => {
    const run = runPage(RESET, { browserLang: 'fr-FR', storedLang: 'de' });
    assert.strictEqual(run.documentElement.lang, 'fr', 'an unknown stored code is ignored');
    const run2 = runPage(RESET, { browserLang: 'de-DE', storedLang: 'de' });
    assert.strictEqual(run2.documentElement.lang, 'en', 'an unknown stored code and an unknown browser give English');
});

/* ------------------------------------------------------------------ *
 * 4. /deposit-tutorials - the vi dictionary becomes reachable
 * ------------------------------------------------------------------ */
test('5. /deposit-tutorials: the select offers Vietnamese', () => {
    assert.match(TUTORIALS, /<option value="vi">Ti\u1ebfng Vi\u1ec7t<\/option>/,
        'the language select must offer Vietnamese');
    const options = [...TUTORIALS.matchAll(/<option value="([a-z]{2})">/g)].map((m) => m[1]);
    assert.deepStrictEqual(options.slice().sort(), APP_LANGS.slice().sort());
});

test('5b. /deposit-tutorials: a stored vi preference is now honoured (the dictionary was dead code)', () => {
    const T = pageTranslations(TUTORIALS, 'var TRANSLATIONS');
    const run = runPage(TUTORIALS, { browserLang: 'en-US', storedLang: 'vi' });
    // SUPPORTED used to reject the stored vi and fall back to English.
    assert.strictEqual(run.documentElement.lang, 'vi', 'the stored vi preference must be honoured');
    assert.strictEqual(run.elements.get('langSelect').value, 'vi', 'the select must show Vietnamese');
    assert.strictEqual(textFor(run, 'cta.back'), T.vi['cta.back'], 'the rendered text is the vi value');
    assert.notStrictEqual(T.vi['cta.back'], T.en['cta.back']);
});

test('5c. /deposit-tutorials: a Vietnamese browser is detected', () => {
    const run = runPage(TUTORIALS, { browserLang: 'vi-VN' });
    assert.strictEqual(run.documentElement.lang, 'vi', '<html lang> must be vi');
    assert.strictEqual(run.elements.get('langSelect').value, 'vi', 'the select must show Vietnamese');
    assert.strictEqual(run.documentElement.dir, 'ltr', 'Vietnamese is LTR');
});

test('5d. /deposit-tutorials: Arabic still switches RTL and other locales are unchanged', () => {
    const T = pageTranslations(TUTORIALS, 'var TRANSLATIONS');
    // setLanguage is inside the page IIFE, so each locale is resolved the way a
    // visitor reaches it: a stored choice (the select writes the same key).
    const ar = runPage(TUTORIALS, { browserLang: 'en-US', storedLang: 'ar' });
    assert.strictEqual(ar.documentElement.dir, 'rtl');
    assert.strictEqual(ar.documentElement.lang, 'ar');
    assert.strictEqual(textFor(ar, 'cta.back'), T.ar['cta.back']);

    const zh = runPage(TUTORIALS, { browserLang: 'en-US', storedLang: 'zh' });
    assert.strictEqual(zh.documentElement.dir, 'ltr');
    assert.strictEqual(zh.documentElement.lang, 'zh');
    assert.strictEqual(textFor(zh, 'cta.back'), T.zh['cta.back']);
});

/* ------------------------------------------------------------------ *
 * 5. Documentation / comments / frozen migrations
 * ------------------------------------------------------------------ */
test('6. the residual-English check documentation names Vietnamese', () => {
    const src = read('services/support/SupportGuidelines.js');
    const list = src.match(/RESIDUAL_CHECK_LANGUAGES = Object\.freeze\(\[([^\]]+)\]\)/);
    assert.ok(list && /'vi'/.test(list[1]), 'vi must be in RESIDUAL_CHECK_LANGUAGES');
    // The residual-check documentation must date from the SEVEN-language release.
    const residualDoc = src.slice(src.indexOf('Residual-English detection'), src.indexOf('const RESIDUAL_ENGLISH_MIN_WORDS'));
    assert.ok(!/six-language release/.test(residualDoc), 'the residual-check docs must not claim the six-language release');
    assert.match(residualDoc, /es, fr, vi/, 'the docs must list the Latin-script targets including vi');
    assert.match(src, /INTO es \/ fr \/ zh \/ vi/, 'findResidualEnglish docs must name the vi direction');

    const translator = read('services/support/SupportTranslator.js');
    assert.match(translator, /es \/ fr \/ zh \/ vi directions/, 'the call site comment must name vi');
    assert.ok(!/es \/ fr \/ zh directions only/.test(translator), 'the old "only es / fr / zh" claim must be gone');
});

test('6b. the Telegram dictionary explains the CHECK history through 060 and 063', () => {
    const src = read('services/telegram-i18n.js');
    assert.match(src, /migration 032 introduced the column with \(en, pt, ar\)/);
    assert.match(src, /migration 060 widened it\s*\n\s*\*\s*to \(en, es, pt, fr, ar, zh\)/);
    assert.match(src, /migration 063 added vi/);
    assert.match(src, /docs\/sql\/MIGRATION_ORDER\.md/, 'the ordering doc must be referenced');
    assert.ok(!/CHECK \(language IN \('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'\)\) - migration 032/.test(src),
        'the CHECK must no longer be attributed to migration 032 alone');
});

test('7. the migration-ordering rule is documented', () => {
    const doc = read('docs/sql/MIGRATION_ORDER.md');
    assert.match(doc, /062\s*→\s*063\s*→\s*064/, 'the release sequence must be stated');
    assert.match(doc, /never apply 060 after 063/i, 'the 060-after-063 hazard must be explicit');
    assert.match(doc, /ascending numeric order/i, 'the general rule must be stated');
    assert.match(doc, /Do not edit a migration that has been applied/i, 'applied migrations are immutable');
    assert.match(doc, /CHECK history/i, 'the vocabulary history must be recorded');
    assert.match(doc, /24000|23514|rejects|rejected/i, 'the failure mode (a rejected write) must be described');
});

test('8. no applied migration was modified by this follow-up', () => {
    // sha256 pinned from the released files; a change here means an applied
    // migration was edited instead of adding the next number.
    const pins = {
        '060_telegram_support_language_six.sql': '61d2e0c4a64d9551a4574f9543bce4121c6eeb2fdecff622ac0109fa1471466e',
        '062_users_preferred_language.sql': 'b74556928da349ae8118f1b281f2deb7949797909698e9d88e6f04420277eda4',
        '063_telegram_support_language_vietnamese.sql': 'e231b0f84779d4ce659758dfca0789d08f3d22009656c1ef0e641ef6f60d7b8c',
        '064_telegram_support_language_source.sql': 'a76c60d390551233205ff7a96e51b075e7eda8775c1f1c34ce4bdc96f1d42925'
    };
    // Hashed over the LF-normalised text (tests/helpers/text.js), so a CRLF
    // checkout cannot produce a false failure while a real edit still does.
    Object.keys(pins).forEach((name) => {
        assert.strictEqual(sha256FileLf(path.join(ROOT, 'supabase', 'migrations', name)), pins[name],
            name + ' must stay byte-identical');
    });
});

test('9. the three pages keep reusing the shared arbi_lang mechanism (no second i18n)', () => {
    [['partners.html', PARTNERS], ['reset-password.html', RESET], ['deposit-tutorials.html', TUTORIALS]]
        .forEach(([name, html]) => {
            assert.match(html, /localStorage\.setItem\('arbi_lang'/, name + ' must persist through arbi_lang');
            assert.match(html, /localStorage\.getItem\('arbi_lang'\)/, name + ' must read the shared key');
            assert.match(html, /navigator\.languages/, name + ' must detect from the browser');
        });
    assert.ok(INDEX.includes("'arbi_lang'"), 'the app must still use the same key');
});
