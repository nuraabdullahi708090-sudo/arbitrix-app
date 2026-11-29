'use strict';
// Pins two customer-facing changes:
//  1. the landing page plays the SAME Kalderix production as /how-it-works, and
//     the earlier productions stay on disk as references but are wired to nothing;
//  2. the Markets chart is created on first reveal and always reports a real
//     status (loading / ready / unavailable + retry) instead of a silent black box.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { readLf } = require('./helpers/text');

const ROOT = path.join(__dirname, '..');
const INDEX = readLf(path.join(ROOT, 'public', 'index.html'));
const HOW = readLf(path.join(ROOT, 'public', 'how-it-works.html'));
const VIDEO_DIR = path.join(ROOT, 'public', 'video');

const CURRENT_VIDEO = 'kalderix-how-it-works-en.mp4';
const CURRENT_POSTER = 'kalderix-how-it-works-poster.jpg';
const PREVIOUS = [
  'arbitrix-how-it-works-product-demo-en.mp4',
  'arbitrix-how-it-works-poster.jpg',
  'arbitrix-explainer.mp4',
  'arbitrix-poster.jpg',
];

// ---- 1. landing video -------------------------------------------------------
test('the landing plays the current Kalderix production and poster', () => {
  assert.match(INDEX, new RegExp(`<video[^>]*class="landing-video"[^>]*poster="/video/${CURRENT_POSTER}"`));
  assert.match(INDEX, new RegExp(`<source src="/video/${CURRENT_VIDEO}" type="video/mp4">`));
  assert.ok(fs.existsSync(path.join(VIDEO_DIR, CURRENT_VIDEO)), 'video asset exists');
  assert.ok(fs.existsSync(path.join(VIDEO_DIR, CURRENT_POSTER)), 'poster asset exists');
});

test('the landing and /how-it-works share one production', () => {
  [INDEX, HOW].forEach((page, i) => {
    assert.ok(page.includes(`/video/${CURRENT_VIDEO}`), (i ? 'how-it-works' : 'landing') + ' uses the current video');
    assert.ok(page.includes(`/video/${CURRENT_POSTER}`), (i ? 'how-it-works' : 'landing') + ' uses the current poster');
  });
});

test('earlier productions are kept on disk and referenced by no page', () => {
  PREVIOUS.forEach((f) => {
    assert.ok(fs.existsSync(path.join(VIDEO_DIR, f)), f + ' kept as a reference');
    assert.ok(!INDEX.includes(f), f + ' not referenced by the landing');
    assert.ok(!HOW.includes(f), f + ' not referenced by /how-it-works');
  });
  const pages = fs.readdirSync(path.join(ROOT, 'public')).filter((f) => f.endsWith('.html'))
    .map((f) => readLf(path.join(ROOT, 'public', f)));
  PREVIOUS.forEach((f) => {
    pages.forEach((page) => assert.ok(!page.includes(f), f + ' must not appear in any public page'));
  });
});

test('playback behaviour and the portrait framing are preserved', () => {
  const tag = INDEX.match(/<video[^>]*class="landing-video"[^>]*>/)[0];
  ['controls', 'preload="metadata"', 'playsinline'].forEach((attr) => assert.ok(tag.includes(attr), attr + ' preserved'));
  assert.ok(!/autoplay/.test(tag), 'no autoplay was introduced');
  assert.ok(!/muted/.test(tag), 'the landing player stays unmuted');
  const css = INDEX.slice(INDEX.indexOf('.landing-video {'), INDEX.indexOf('.landing-video {') + 600);
  assert.ok(/max-width:\s*420px/.test(css), 'the portrait player is capped in width');
  assert.ok(/aspect-ratio:\s*9\s*\/\s*16/.test(css), 'the 9:16 box is reserved before metadata');
});

// ---- 2. market chart lifecycle ---------------------------------------------
test('the TradingView widget is not constructed while the card is hidden', () => {
  assert.ok(!/new TradingView\.widget/.test(INDEX), 'no eager inline widget construction');
  assert.match(INDEX, /function kxBuildMarketChart\([^)]*\)[\s\S]{0,500}new window\.TradingView\.widget\(cfg\)/,
    'the widget is built by kxBuildMarketChart only');
  assert.ok(/window\.TradingView/.test(INDEX), 'the global is read through window (no ReferenceError when blocked)');
});

test('showView(markets) initialises the chart once', () => {
  const showViewAt = INDEX.indexOf('function showView(name, opts)');
  const body = INDEX.slice(showViewAt, showViewAt + 900);
  assert.match(body, /if \(view === 'markets'[\s\S]{0,160}kxEnsureMarketChart\(\)/, 'the hook lives in showView');
  assert.match(INDEX, /if \(APP\.kxChartReady \|\| APP\.kxChartLoading\) return;/, 'initialisation is idempotent');
});

test('the chart always reports a status instead of a silent blank', () => {
  assert.match(INDEX, /id="kxChartStatus" class="kx-chart-status" data-state="loading"/);
  assert.match(INDEX, /data-i18n="markets\.chartLoading"/);
  assert.match(INDEX, /KX_CHART_TIMEOUT_MS = 12000/, 'a readiness timeout exists');
  assert.match(INDEX, /function kxChartFail\(\)[\s\S]{0,200}markets\.chartUnavailable/, 'failure shows the localized message');
  assert.match(INDEX, /function kxRetryMarketChart\(\)/, 'retry is wired');
  assert.match(INDEX, /\.kx-chart-status\[data-state="ready"\]\{display:none;\}/);
  assert.match(INDEX, /\.kx-chart-status\[data-state="error"\]\{cursor:pointer;\}/);
});

test('the failure state is operable from the keyboard', () => {
  const at = INDEX.indexOf('function kxChartSetStatus');
  const body = INDEX.slice(at, at + 1200);
  assert.match(body, /setAttribute\('role', 'button'\)/);
  assert.match(body, /setAttribute\('tabindex', '0'\)/);
  assert.match(body, /ev\.key === 'Enter' \|\| ev\.key === ' '/);
  assert.match(body, /setAttribute\('aria-label', label\)/);
});

test('the chart status copy exists in all six locales', () => {
  const start = INDEX.indexOf('const TRANSLATIONS = {');
  let depth = 0, end = -1;
  for (let i = INDEX.indexOf('{', start); i < INDEX.length; i += 1) {
    if (INDEX[i] === '{') depth += 1;
    else if (INDEX[i] === '}') { depth -= 1; if (depth === 0) { end = i + 1; break; } }
  }
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext('var T = ' + INDEX.slice(INDEX.indexOf('{', start), end) + '; this.T = T;', ctx);
  const T = ctx.T;
  assert.deepStrictEqual(Object.keys(T).sort(), ['ar', 'en', 'es', 'fr', 'pt', 'vi', 'zh']);
  Object.keys(T).forEach((lang) => {
    ['markets.chartLoading', 'markets.chartUnavailable'].forEach((key) => {
      assert.ok(typeof T[lang][key] === 'string' && T[lang][key].trim().length >= 4, lang + ' ' + key + ' present');
    });
    assert.ok(!/\{\{/.test(T[lang]['markets.chartUnavailable']), lang + ' has no unresolved placeholder');
  });
  assert.ok(!/guarantee|risk-free/i.test(T.en['markets.chartUnavailable']), 'no claims in the fallback copy');
});

test('the chart change touches no money or market logic', () => {
  const at = INDEX.indexOf('// ---- Market chart lifecycle');
  const end = INDEX.indexOf('function showView(name, opts)');
  const block = INDEX.slice(at, end);
  ['live_balance', 'record_trade', 'wallets', 'deposit', 'withdraw', 'credit_'].forEach((term) => {
    assert.ok(!block.includes(term), 'chart lifecycle must not reference ' + term);
  });
  assert.ok(block.includes("symbol: 'BINANCE:BTCUSDT'"), 'the symbol is unchanged');
  assert.ok(block.includes("interval: 'D'"), 'the interval is unchanged');
  assert.ok(block.includes("theme: 'dark'"), 'the theme is unchanged');
});

test('the Markets and History hosts are still routed and present', () => {
  assert.match(INDEX, /markets: 'markets'/);
  assert.match(INDEX, /activity: 'history'/);
  assert.match(INDEX, /<div class="card" style="margin-bottom:16px;" id="history">/);
  assert.match(INDEX, /<div class="card" style="margin-bottom:16px;" id="markets">/);
  assert.match(INDEX, /function updateTransactionLog\(\)/);
});
