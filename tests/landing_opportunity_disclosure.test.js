'use strict';

/**
 * Landing-page arbitrage notification card: the numbers must never be presented
 * as live market data.
 *
 * WHY THIS EXISTS
 *   `/api/market/opportunities` is built by services/MarketOpportunities.js from
 *   `Math.random()` bands. There is no market-data feed anywhere in the server
 *   (no exchange, oracle or price API is called), so the spread percentages are
 *   illustrative by construction. A card that shows "Arbitrage opportunity -
 *   Observed spread 0.35%" with no qualifier tells a visitor that a real
 *   opportunity exists at a real price, which is a misrepresentation and an
 *   advertising-compliance risk.
 *
 *   Management then asked for a CLEANER card: the "ILLUSTRATIVE" pill beside the
 *   headline and the long three-sentence footer were removed. Because the data is
 *   simulated the footer was REPLACED (not dropped) with one minimal line, so the
 *   card stays honest without looking heavy. These tests pin that final state: no
 *   tag, one short qualifier in every locale, and the fact that the endpoint
 *   itself is still marked `simulated`.
 *
 * Run: npm test
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const MARKET = fs.readFileSync(path.join(ROOT, 'services', 'MarketOpportunities.js'), 'utf8');
const LANGS = ['en', 'es', 'pt', 'fr', 'ar', 'zh'];

function loadTranslations() {
    const tIdx = INDEX.indexOf('const TRANSLATIONS');
    let depth = 0;
    let end = -1;
    for (let i = INDEX.indexOf('{', tIdx); i < INDEX.length; i++) {
        if (INDEX[i] === '{') depth++;
        else if (INDEX[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(INDEX.slice(tIdx, end + 1) + ';globalThis.__T = TRANSLATIONS;', sandbox);
    return sandbox.__T;
}

const T = loadTranslations();

function cardMarkup() {
    const start = INDEX.indexOf('id="arbOpportunityCard"');
    assert.ok(start > 0, 'the opportunity card must exist');
    const end = INDEX.indexOf('</aside>', start);
    return INDEX.slice(start, end);
}

/* ------------------------------------------------------------------ *
 * 1. The card carries a minimal, localized disclosure
 * ------------------------------------------------------------------ */
test('the illustrative tag is gone from the card', () => {
    const card = cardMarkup();
    assert.ok(!/arbOppTag/.test(card), 'the tag element must not return');
    assert.ok(!/arb-opp-tag/.test(INDEX), 'the tag CSS must not return');
    assert.ok(!/arbOpp\.exampleTag/.test(INDEX), 'the tag key must not return in any locale');
    assert.ok(!/ILLUSTRATIVE/i.test(card), 'no illustrative label renders in the card');
    assert.ok(card.indexOf('arbOppTitle') > 0, 'the Arbitrage opportunity label is kept');
});

test('the card keeps one short disclaimer line', () => {
    const card = cardMarkup();
    assert.match(card, /<p class="arb-opp-disclosure" id="arbOppDisclosure" data-i18n="arbOpp\.disclosure"/,
        'a disclaimer paragraph must render inside the card');
    // It must be visible: the disclosure is worthless hidden.
    assert.ok(!/arb-opp-disclosure[^}]*display\s*:\s*none/.test(INDEX), 'the note must not be display:none');
});

test('the disclosure key exists and is non-empty in every locale', () => {
    for (const l of LANGS) {
        assert.ok(T[l], l + ' dictionary missing');
        assert.ok(Object.prototype.hasOwnProperty.call(T[l], 'arbOpp.disclosure'),
            l + ' missing arbOpp.disclosure');
        assert.ok(String(T[l]['arbOpp.disclosure']).trim().length > 0, l + ' empty arbOpp.disclosure');
    }
});

test('the disclosure stays minimal - one short line per locale', () => {
    for (const l of LANGS) {
        const v = String(T[l]['arbOpp.disclosure']);
        assert.ok(v.length <= 70, l + ' disclosure must stay to one short line: ' + v);
        assert.ok(!/[.!?\u3002].+[.!?\u3002]/.test(v.trim().replace(/[.!?\u3002]$/, '')),
            l + ' disclosure must be a single sentence: ' + v);
    }
});

test('the English disclosure still denies live prices', () => {
    const s = T.en['arbOpp.disclosure'];
    assert.match(s, /simulated/i, 'must say the example is simulated');
    assert.match(s, /not live/i, 'must deny being live market data');
    // The long three-sentence footer management removed must not come back.
    assert.ok(!/not financial advice/i.test(s), 'the removed three-sentence footer must not return');
    assert.ok(!/no profit is guaranteed/i.test(s), 'the removed profit sentence must not return');
});

test('the headline labels never promise a profit or a return', () => {
    // Only the affirmative labels are scanned: the disclaimer necessarily
    // CONTAINS these phrases in negated form ("not a guarantee of profit"),
    // so scanning it for the phrase itself would flag the very text that
    // protects the visitor.
    const banned = [
        /guaranteed profit/i, /risk[- ]free/i, /guaranteed return/i,
        /lucro garantido/i, /ganancia garantizada/i, /beneficio garantizado/i,
        /profit garanti/i, /benefice garanti/i,
        /\u0631\u0628\u062d \u0645\u0636\u0645\u0648\u0646/, // Arabic "guaranteed profit"
        /\u4fdd\u8bc1\u76c8\u5229/, // Chinese "guaranteed profit"
    ];
    for (const l of LANGS) {
        for (const k of ['arbOpp.disclosure', 'arbOpp.title']) {
            const v = String(T[l][k]);
            for (const re of banned) {
                assert.ok(!re.test(v), l + '.' + k + ' must not promise a return: ' + v);
            }
        }
    }
});

test('every locale discloses that the numbers are not the live market', () => {
    // A qualifier must negate something (not / no / non / pas / ghayr / bu).
    const negation = [
        /not/i, /\bno\b/i, /ninguna|ninguno|ni /i, /n[a\u00e3]o/i, /pas |aucun|non /i,
        /\u063a\u064a\u0631/, /\u0644\u0627\s/, /\u4e0d/, /\u975e/,
    ];
    for (const l of LANGS) {
        const v = String(T[l]['arbOpp.disclosure']);
        assert.ok(negation.some((re) => re.test(v)), l + ' disclaimer must negate a claim: ' + v);
    }
});

/* ------------------------------------------------------------------ *
 * 2. The data source really is simulated (so the label is accurate)
 * ------------------------------------------------------------------ */
test('the endpoint marks the payload as simulated', () => {
    assert.match(SERVER, /simulated:\s*true/, 'the API must declare the payload simulated');
});

test('the module is documented as simulated and never reads a market feed', () => {
    assert.match(MARKET, /SIMULATED arbitrage opportunities/i);
    // no network / exchange / wallet access anywhere in the generator
    assert.ok(!/\bfetch\s*\(/.test(MARKET), 'must not perform network I/O');
    assert.ok(!/supabase|rpc\(|wallet|ledger|balance/i.test(MARKET.replace(/\/\*[\s\S]*?\*\//g, '')),
        'must not touch money or the database');
});

test('the card never claims the values are live', () => {
    // The badge title stays neutral; only the tag/disclaimer qualify the numbers.
    for (const l of LANGS) {
        assert.ok(!/live (spread|price|opportunit)/i.test(String(T[l]['arbOpp.title'])),
            l + ' title must not claim live data');
    }
});

/* ------------------------------------------------------------------ *
 * 3. The disclosure survives the layout/accessibility constraints
 * ------------------------------------------------------------------ */
test('the remaining note is styled to fit the compact card', () => {
    assert.match(INDEX, /\.arb-opp-disclosure\{[^}]*overflow-wrap:anywhere/);
    // readable minimum size, not microprint
    assert.match(INDEX, /\.arb-opp-disclosure\{[^}]*font-size:9\.5px/);
});

test('the card is still display-only (no trading or money path)', () => {
    const card = cardMarkup();
    assert.ok(!/onclick=/i.test(card), 'no inline handlers');
    assert.ok(!/<input|<form|<button[^>]*type="submit"/i.test(card), 'no inputs or submits');
});

test('the rotator still yields/respects reduced motion with the note present', () => {
    assert.match(INDEX, /@media\(prefers-reduced-motion:reduce\)\{\.arb-opp-card/);
});

test('the disclosure is inside the card, not the page footer', () => {
    const card = cardMarkup();
    const at = card.indexOf('arbOppDisclosure');
    assert.ok(at > 0 && at < card.length, 'the note lives inside the card markup');
});
