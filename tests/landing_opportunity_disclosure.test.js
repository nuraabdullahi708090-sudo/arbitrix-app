'use strict';

/**
 * Landing-page arbitrage notification card: the numbers are SIMULATED and the
 * card must never claim otherwise.
 *
 * WHY THIS EXISTS
 *   `/api/market/opportunities` is built by services/MarketOpportunities.js from
 *   `Math.random()` bands. There is no market-data feed anywhere in the server
 *   (no exchange, oracle or price API is called), so the spread percentages are
 *   illustrative by construction.
 *
 *   HISTORY (deliberate, do not "restore" either state without a decision):
 *     1. the card originally carried no qualifier at all;
 *     2. an audit added an "Illustrative" pill plus a three-sentence footer;
 *     3. management asked for a cleaner card: the pill and the long footer were
 *        removed and replaced with one short line;
 *     4. management then asked for that line to be removed as well, so the card
 *        now carries NO qualifier text.
 *
 *   What still has to hold with the qualifier gone: the API keeps declaring the
 *   payload `simulated: true`, the generator still performs no I/O and touches no
 *   money, and the card's own LABELS must not assert liveness or a profit (a
 *   spread figure with a "live" label would be the misrepresentation). Those are
 *   the pins below.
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
 * 1. The card carries NO qualifier text (management decision)
 * ------------------------------------------------------------------ */
test('the card carries no illustrative tag', () => {
    const card = cardMarkup();
    assert.ok(!/arbOppTag/.test(card), 'the tag element must not return');
    assert.ok(!/arb-opp-tag/.test(INDEX), 'the tag CSS must not return');
    assert.ok(!/arbOpp\.exampleTag/.test(INDEX), 'the tag key must not return in any locale');
    assert.ok(!/ILLUSTRATIVE/i.test(card), 'no illustrative label renders in the card');
    assert.ok(card.indexOf('arbOppTitle') > 0, 'the Arbitrage opportunity label is kept');
});

test('the card carries no footer note either', () => {
    const card = cardMarkup();
    assert.ok(!/arbOppDisclosure/.test(card), 'the disclosure element must not return');
    assert.ok(!/arb-opp-disclosure/.test(INDEX), 'the disclosure CSS must not return');
    assert.ok(!/arbOpp\.disclosure/.test(INDEX), 'the disclosure key must not return in any locale');
    // The retired copy itself must stay gone, in every locale, not just English.
    for (const l of LANGS) {
        for (const k of Object.keys(T[l])) {
            assert.ok(!/simulated example|ejemplo simulado|exemplo simulado|exemple simul\u00e9|\u0645\u062b\u0627\u0644 \u0645\u062d\u0627\u0643\u0649|\u6a21\u62df\u793a\u4f8b/i.test(String(T[l][k])),
                l + ' still carries the retired disclosure copy in ' + k);
        }
    }
    assert.ok(!/not financial advice/i.test(card), 'the long retired footer copy must not return');
});

test('the card keeps its real content', () => {
    const card = cardMarkup();
    for (const id of ['arbOppTitle', 'arbOppSymbol', 'arbOppName', 'arbOppSource',
        'arbOppDestination', 'arbOppObserved', 'arbOppNet', 'arbOppDismiss']) {
        assert.ok(card.indexOf('id="' + id + '"') > 0, 'missing ' + id);
    }
    for (const k of ['arbOpp.title', 'arbOpp.observed', 'arbOpp.net', 'arbOpp.dismiss']) {
        for (const l of LANGS) {
            assert.ok(T[l][k] && String(T[l][k]).trim(), l + ' missing ' + k);
        }
    }
});

/* ------------------------------------------------------------------ *
 * 2. The data source is still SIMULATED - so the labels must not lie
 * ------------------------------------------------------------------ */
test('the endpoint still marks the payload as simulated', () => {
    assert.match(SERVER, /simulated:\s*true/, 'the API must declare the payload simulated');
});

test('the module is documented as simulated and never reads a market feed', () => {
    assert.match(MARKET, /SIMULATED arbitrage opportunities/i);
    assert.ok(!/\bfetch\s*\(/.test(MARKET), 'must not perform network I/O');
    assert.ok(!/supabase|rpc\(|wallet|ledger|balance/i.test(MARKET.replace(/\/\*[\s\S]*?\*\//g, '')),
        'must not touch money or the database');
});

test('no label claims the values are live or a guaranteed return', () => {
    // With the qualifier removed this matters MORE, not less: the visible words in
    // the card are now the only thing a visitor reads.
    const banned = [
        /live (spread|price|prices|opportunit|market)/i,
        /guaranteed profit/i, /risk[- ]free/i, /guaranteed return/i,
        /lucro garantido/i, /ganancia garantizada/i, /beneficio garantizado/i,
        /profit garanti/i, /benefice garanti/i,
        /\u0631\u0628\u062d \u0645\u0636\u0645\u0648\u0646/,
        /\u4fdd\u8bc1\u76c8\u5229/,
    ];
    for (const l of LANGS) {
        for (const k of ['arbOpp.title', 'arbOpp.observed', 'arbOpp.net']) {
            const v = String(T[l][k]);
            for (const re of banned) {
                assert.ok(!re.test(v), l + '.' + k + ' must not claim liveness or a return: ' + v);
            }
        }
    }
});

/* ------------------------------------------------------------------ *
 * 3. The card is still display-only and layout-safe
 * ------------------------------------------------------------------ */
test('the card is display-only (no trading or money path)', () => {
    const card = cardMarkup();
    assert.ok(!/onclick=/i.test(card), 'no inline handlers');
    assert.ok(!/<input|<form|<button[^>]*type="submit"/i.test(card), 'no inputs or submits');
});

test('the rotator still respects reduced motion', () => {
    assert.match(INDEX, /@media\(prefers-reduced-motion:reduce\)\{\.arb-opp-card/);
});

test('the card keeps a wrapping-safe layout', () => {
    const css = (INDEX.match(/\.arb-opp-card\{[^}]*\}/) || [])[0] || '';
    assert.ok(css, 'base card rule missing');
    assert.match(css, /position:fixed/);
    // Long localized strings must still wrap rather than widen the page.
    assert.match(INDEX, /\.arb-opp-symbol\{[^}]*overflow-wrap:anywhere/);
    assert.match(INDEX, /\.arb-opp-name\{[^}]*overflow-wrap:anywhere/);
});

