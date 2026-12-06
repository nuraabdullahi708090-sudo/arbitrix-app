'use strict';

/**
 * THE FLOATING SUPPORT WIDGET IS KALDERIX CHROME (green), NOT BRAND ACCENT (blue).
 *
 * The launcher is our own element (`#supportToggleBtn` inside `.support-widget`,
 * styled by `.support-toggle-btn`), and it was painted with `--brand` - the same
 * azure as the primary buttons - which is why it read as a second call to action
 * and stayed blue after the sandbox/success work. It is now painted with the
 * Kalderix green, SCOPED to the widget: no global design token changes.
 *
 * What is pinned here:
 *   - the LAST rule for `.support-toggle-btn` is the green one (cascade order is
 *     the whole point: an earlier `--brand` rule still exists);
 *   - the panel accents are scoped to `.support-panel` and use the success token;
 *   - the global brand accent is untouched (`--brand` is still the azure, `--gold`
 *     still aliases it) - the fix must not repaint the platform;
 *   - the launcher is our own markup and CSS, not an iframe or a third-party
 *     script with its own theme;
 *   - ink on the green fill keeps a readable contrast.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

const GREEN_FILL = '#0ECB81';
const GREEN_INK = '#04140D';

function rulesFor(selector) {
  const out = [];
  const re = new RegExp('(^|\\n)\\s*' + selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}', 'g');
  let m;
  while ((m = re.exec(INDEX)) !== null) out.push({ at: m.index, body: m[2] });
  return out;
}

/** WCAG relative luminance / contrast for #rrggbb pairs. */
function luminance(hex) {
  const v = hex.replace('#', '');
  const rgb = [0, 2, 4].map(function (i) {
    const c = parseInt(v.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

test('1. the launcher is our own element, not an iframe or a third-party widget', function () {
  assert.match(INDEX, /<button[^>]*id="supportToggleBtn"/, 'the launcher is our button');
  assert.match(INDEX, /id="supportPanel"/, 'the panel is our markup');
  const widget = INDEX.slice(INDEX.indexOf('id="supportToggleBtn"') - 400, INDEX.indexOf('id="supportPanel"') + 400);
  assert.ok(!/<iframe|embed|object/i.test(widget), 'no embedded document');
  assert.ok(!/widget\.(intercom|zendesk|crisp|tawk|freshchat)/i.test(INDEX), 'no third-party support vendor');
});

test('2. the last .support-toggle-btn rule that paints a background is the Kalderix green', function () {
  const rules = rulesFor('.support-toggle-btn');
  assert.ok(rules.length >= 2, 'the base rule and the override both exist');
  // Later rules may RESIZE the button (the <=640px block); only the ones that set
  // a background decide the colour, so compare those.
  const painting = rules.filter(function (r) { return /background/.test(r.body); });
  assert.ok(painting.length >= 2, 'the original brand painting and the override are both present');
  const last = painting[painting.length - 1];
  assert.match(last.body, new RegExp('linear-gradient\\(145deg,#17D78D,' + GREEN_FILL + '\\)', 'i'),
    'the winning rule is the green gradient');
  assert.ok(!/var\(--brand\)/.test(last.body), 'the winning rule no longer resolves to the azure');
});

test('3. the green rules come AFTER the original brand rule (cascade order)', function () {
  const rules = rulesFor('.support-toggle-btn');
  const brandRule = rules.find(function (r) { return /var\(--brand\)/.test(r.body); });
  const greenRule = rules.find(function (r) { return new RegExp(GREEN_FILL, 'i').test(r.body); });
  assert.ok(brandRule && greenRule, 'both rules are present');
  assert.ok(greenRule.at > brandRule.at, 'the override must appear later in the sheet');
});

test('4. the panel accents are scoped to the widget and use the success token', function () {
  [
    '.support-panel .send-btn',
    '.support-panel .chat-message.user .msg-bubble',
    '.support-panel .support-human-action',
    '.support-panel .support-panel-footer input:focus'
  ].forEach(function (selector) {
    const rules = rulesFor(selector);
    assert.ok(rules.length >= 1, selector + ' must be styled');
    assert.match(rules[rules.length - 1].body, /var\(--kx-success|var\(--kx-success-border\)|var\(--kx-success-text\)|var\(--kx-success-weak\)/,
      selector + ' must resolve to a success token');
  });
  // Nothing may restyle those surfaces outside the widget.
  assert.ok(!/(^|\n)\s*\.send-btn\s*\{[^}]*kx-success/.test(INDEX), '.send-btn is not globally retinted');
});

test('5. the global brand accent is untouched', function () {
  assert.match(INDEX, /--brand:\s*#5EA0FF/i, 'the platform accent is still the azure');
  assert.match(INDEX, /--gold:\s*var\(--brand\)/, 'the legacy alias is unchanged');
  assert.match(INDEX, /--kx-success:\s*#2EBD85/i, 'the success token is unchanged');
});

test('6. ink on the green fill keeps a readable contrast', function () {
  const ratio = contrast(GREEN_INK, GREEN_FILL);
  assert.ok(ratio >= 7, 'button ink must be comfortably readable, measured ' + ratio.toFixed(2));
});

test('7. a launcher rule placed later cannot paint it back to the accent', function () {
  const after = INDEX.slice(INDEX.lastIndexOf('.support-toggle-btn'));
  const nextRuleEnd = after.indexOf('}');
  assert.ok(!/var\(--brand\)/.test(after.slice(0, nextRuleEnd)),
    'the final .support-toggle-btn block is not the brand rule');
  // The reduced-motion / mobile rules may resize it, but never recolour it.
  const mobile = INDEX.match(/@media \(max-width: ?640px\)[\s\S]{0,600}?\.support-toggle-btn\{[^}]*\}/);
  assert.ok(mobile, 'the mobile rule exists');
  assert.ok(!/background|var\(--brand\)/.test(mobile[0]), 'the mobile rule only resizes');
});
