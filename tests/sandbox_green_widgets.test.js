'use strict';

/**
 * MARKETING_SANDBOX chrome must speak the same colour language as production.
 *
 * The equity chart line/points/tooltip were already the production green
 * (`--kx-success` = #2EBD85), but the widgets that mark a SANDBOX account were
 * still bearing the old blue accent (`--brand` / #5EA0FF, plus a hard-coded
 * `rgba(59,130,246,...)`), so a sandbox dashboard carried a blue pill on a green
 * screen and the sandbox read as a different product from production.
 *
 * What is pinned:
 *   - the sandbox badge, the sandbox intro chip and the sandbox credential line
 *     all resolve to the SAME success tokens the production running pill and the
 *     equity chart use, and no sandbox-only surface introduces its own blue;
 *   - the widgets are styled from the design tokens (no per-element colour is
 *     written from JavaScript), so the two environments cannot drift again;
 *   - the visibility rule is unchanged: sandbox only, hidden for production;
 *   - nothing here touches trading logic, wallets or payments.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

function ruleFor(selector) {
  const start = INDEX.indexOf(selector + ' {');
  assert.ok(start > 0, 'missing CSS rule for ' + selector);
  const end = INDEX.indexOf('}', start);
  return INDEX.slice(start, end);
}

const BLUE = /#5EA0FF|#93c5fd|59,\s*130,\s*246|rgba\(59,\s*130,\s*246/i;

test('1. the sandbox badge uses the production success tokens', function () {
  const rule = ruleFor('.kx-sandbox-badge');
  assert.match(rule, /background:var\(--kx-success-weak\)/);
  assert.match(rule, /border:1px solid var\(--kx-success-border\)/);
  assert.match(rule, /color:var\(--kx-success-text\)/);
  assert.strictEqual(BLUE.test(rule), false, 'no blue in the sandbox badge');
  assert.strictEqual(/#[0-9a-f]{3,6}/i.test(rule), false, 'tokens only, no literal colour');
});

test('2. the sandbox intro chip uses the same tokens', function () {
  const rule = ruleFor('.kx-sandbox-chip');
  assert.match(rule, /background:var\(--kx-success-weak\)/);
  assert.match(rule, /border:1px solid var\(--kx-success-border\)/);
  assert.match(rule, /color:var\(--kx-success-text\)/);
  assert.strictEqual(BLUE.test(rule), false, 'no blue in the sandbox chip');
  assert.strictEqual(/#[0-9a-f]{3,6}/i.test(rule), false, 'tokens only');
});

test('3. the tokens are the SAME values production uses', function () {
  assert.match(INDEX, /--kx-success:\s*#2EBD85/);
  assert.match(INDEX, /--kx-success-text:\s*#5FD3A6/);
  assert.match(INDEX, /--kx-success-border:\s*rgba\(46,\s*189,\s*133,\s*0\.28\)/);
  assert.match(INDEX, /--kx-success-weak:\s*rgba\(46,\s*189,\s*133,\s*0\.10\)/);
  // The production running pill resolves to the same trio.
  const running = ruleFor('.kx-state-pill[data-state="running"]');
  assert.match(running, /var\(--kx-success-text\)/);
  assert.match(running, /var\(--kx-success-border\)/);
});

test('4. the markup carries no inline colour for the sandbox widgets', function () {
  const badge = INDEX.match(/<div id="sandboxBadge"[^>]*>/);
  assert.ok(badge, 'badge element exists');
  assert.match(badge[0], /class="kx-sandbox-badge"/);
  assert.strictEqual(/background|color:|border/i.test(badge[0]), false, 'all styling comes from the class');

  const chip = INDEX.match(/<span id="sandboxIntroChip"[^>]*>/);
  assert.ok(chip, 'chip element exists');
  assert.match(chip[0], /class="kx-sandbox-chip"/);
  assert.strictEqual(/background|color:|border/i.test(chip[0]), false, 'all styling comes from the class');
});

test('5. the sandbox credential line uses the success text token', function () {
  const start = INDEX.indexOf('id="sandboxAccountCredentials"');
  assert.ok(start > 0);
  const block = INDEX.slice(start, start + 400);
  assert.match(block, /var\(--kx-success-text\)/);
  assert.strictEqual(/background:rgba\(59,\s*130,\s*246/i.test(block), false, 'the old blue panel is gone');
});

test('6. the equity chart still draws the production green', function () {
  const chart = INDEX.slice(INDEX.indexOf('function initChart'), INDEX.indexOf('function initChart') + 6000);
  assert.match(chart, /chartColor\('--kx-success',\s*'#2EBD85'\)/, 'line colour is the success token');
  assert.match(chart, /borderColor:\s*lineColor/, 'the line is the success green');
  assert.match(chart, /pointHoverBackgroundColor:\s*lineColor/, 'hover points follow it');
  assert.match(chart, /bodyColor:\s*lineColor/, 'the tooltip accent follows the same colour');
  assert.match(chart, /chartRgba\(lineColor/, 'the fill is derived from the same colour');
});

test('7. the widgets stay sandbox-only and the handlers write no colour', function () {
  const fn = INDEX.slice(INDEX.indexOf('function updateSandboxBadge'), INDEX.indexOf('function botUiState'));
  assert.match(fn, /APP\.environment === 'MARKETING_SANDBOX'/, 'gated on the sandbox environment');
  assert.match(fn, /sandboxBadgeHidden/);
  assert.strictEqual(/style\.(color|background|border)\s*=/.test(fn), false,
    'JavaScript never paints the widget; it only shows/hides it');
});

test('8. no sandbox-only surface reintroduces the old blue', function () {
  const sandboxBlocks = [
    INDEX.slice(INDEX.indexOf('function updateSandboxBadge'), INDEX.indexOf('function botUiState')),
    ruleFor('.kx-sandbox-badge'),
    ruleFor('.kx-sandbox-chip')
  ].join('\n');
  assert.strictEqual(BLUE.test(sandboxBlocks), false, 'the sandbox accent is green, not blue');
});

test('9. sandbox trading behaviour is untouched by this styling change', function () {
  // The green is presentation only. The sandbox trading handler still lives in
  // server.js and still cannot reach a real payment or production wallet path.
  const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const start = SERVER.indexOf('async function handleSandboxTrade');
  assert.ok(start > 0, 'the sandbox handler exists');
  const trade = SERVER.slice(start, start + 6000);
  assert.strictEqual(/PaymentService|q8qpay|create-invoice/i.test(trade), false,
    'the sandbox never reaches a real payment path');
  assert.strictEqual(/from\('wallets'\)/.test(trade), false, 'it never writes a production wallet');
  assert.match(INDEX, /APP\.environment === 'MARKETING_SANDBOX'/);
});
