'use strict';
/**
 * --mode recap (global conversion text guides) contract.
 *
 * Pins the four text angles, the ISO week/day auto-rotation used by the Tuesday
 * and Saturday schedules, and the workflow wiring (two new crons, angle input
 * choices, optional angle for auto-rotation, sendMessage formatting + button).
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readLf } = require('./helpers/text');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'daily_tg_proof.sh');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'tg-proof.yml');
const SRC = readLf(SCRIPT);
const WF = readLf(WORKFLOW);

const RECAP_START = SRC.indexOf('write_recap() {');
const RECAP_END = SRC.indexOf('# ---------------------------------------------------------------------- record');
assert.ok(RECAP_START > 0 && RECAP_END > RECAP_START, 'write_recap block is present');
const RECAP = SRC.slice(RECAP_START, RECAP_END);

const ANGLES = ['usdt_guide', 'faq', 'starter_blueprint', 'arbitrage_edu'];

function angleBlock(name) {
  const next = ANGLES[ANGLES.indexOf(name) + 1] || '__end__';
  const start = RECAP.indexOf(`    ${name})`);
  const end = next === '__end__' ? RECAP.length : RECAP.indexOf(`    ${next})`);
  assert.ok(start >= 0 && end > start, `${name} branch exists`);
  return RECAP.slice(start, end);
}

test('recap supports exactly the four global text angles and calls write_recap with the angle', () => {
  ANGLES.forEach((name) => assert.ok(SRC.includes(name), `${name} is wired in the script`));
  assert.match(SRC, /write_recap "\$ANGLE"/, 'recap mode passes the resolved angle');
  ANGLES.forEach((name) => {
    const block = angleBlock(name);
    assert.ok(block.includes('<<\'CAP\''), `${name} writes an HTML heredoc`);
    assert.ok(block.includes('New here? Test the exact same engine free with the <b>$50 promo credit</b>'),
      `${name} has the conversion footer`);
  });
});

test('usdt_guide is a global 2-minute funding guide with the approved facts', () => {
  const b = angleBlock('usdt_guide');
  assert.match(b, /global 2-minute USDT \(TRC20\) funding guide/i);
  assert.match(b, /any exchange or self-custody wallet/);
  assert.match(b, /\$50\+ USDT \(TRC20\)/);
  assert.match(b, /platform minimum deposit is \$50/);
  assert.match(b, /14 days free, then \$7\/month/);
  assert.match(b, /\$50 promo credit/);
});

test('faq answers the four skeptic questions with the approved facts', () => {
  const b = angleBlock('faq');
  assert.match(b, /4-question FAQ/i);
  assert.match(b, /How does the \$50 promo credit work\?/);
  assert.match(b, /capped at <b>\$30<\/b>/);
  assert.match(b, /15\u201330 minutes/);
  assert.match(b, /flat <b>\$7\/month<\/b>/);
});

test('starter_blueprint gives the realistic $50-$100 three-phase roadmap', () => {
  const b = angleBlock('starter_blueprint');
  assert.match(b, /\$50\u2013\$100 starter roadmap/);
  assert.match(b, /Phase 1/);
  assert.match(b, /Phase 2/);
  assert.match(b, /Phase 3/);
  assert.match(b, /Deposit \$50\u2013\$100 USDT \(TRC20\)/);
  assert.match(b, /early payout/);
});

test('arbitrage_edu explains price-gap arbitrage across the five asset classes', () => {
  const b = angleBlock('arbitrage_edu');
  assert.match(b, /price-gap arbitrage/i);
  assert.match(b, /five asset classes/i);
  ['Crypto', 'Forex', 'Precious metals', 'Indices', 'Energy'].forEach((cls) => {
    assert.match(b, new RegExp(`\u2022 ${cls}`), `${cls} is listed`);
  });
  assert.match(b, /guessing direction/);
});

test('recap copy is global: no WhatsApp links and no country-specific references', () => {
  assert.ok(!/whatsapp/i.test(RECAP), 'no WhatsApp mention');
  assert.ok(!/wa\.me/i.test(RECAP), 'no wa.me link');
  assert.ok(!/t\.me\//i.test(RECAP), 'no Telegram invite link in the copy');
  assert.ok(!/https?:\/\//i.test(RECAP), 'no hard-coded external URL in the recap text');
  const countries = ['Nigeria', 'South Africa', 'Brazil', 'Netherlands', 'India', 'Kenya', 'Ghana', 'Pakistan', 'Philippines'];
  countries.forEach((country) => {
    assert.ok(!RECAP.includes(country), `no country-specific reference (${country})`);
  });
});

test('ISO week/day auto-rotation matches the Tuesday and Saturday schedule pairs', (t) => {
  const fn = SRC.match(/recap_auto_angle\(\) \{[\s\S]*?\n\}/);
  assert.ok(fn, 'recap_auto_angle exists');
  const probe = spawnSync('bash', ['--version'], { encoding: 'utf8' });
  if (probe.error) {
    t.skip('bash is not available on this platform');
    return;
  }
  const run = (week, dow) => {
    const script = `function date() {
  case "$1" in
    +%V) echo "$FAKE_WEEK" ;;
    +%u) echo "$FAKE_DOW" ;;
    *) command date "$@" ;;
  esac
}
${fn[0]}
recap_auto_angle
`;
    const res = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, { FAKE_WEEK: week, FAKE_DOW: dow }),
    });
    assert.strictEqual(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  // Tuesday: odd ISO week -> usdt_guide, even ISO week -> starter_blueprint
  assert.strictEqual(run('51', '2'), 'usdt_guide');
  assert.strictEqual(run('52', '2'), 'starter_blueprint');
  // Saturday: odd ISO week -> faq, even ISO week -> arbitrage_edu
  assert.strictEqual(run('51', '6'), 'faq');
  assert.strictEqual(run('52', '6'), 'arbitrage_edu');
  // Other days stay inside the four-guide rotation
  ANGLES.length && ['1', '3', '4', '5', '7'].forEach((dow) => {
    assert.ok(ANGLES.includes(run('51', dow)));
  });
});

test('angle validation rejects mismatched mode/angle pairs', (t) => {
  const probe = spawnSync('bash', ['--version'], { encoding: 'utf8' });
  if (probe.error) {
    t.skip('bash is not available on this platform');
    return;
  }
  const cases = [
    [['--mode', 'recap', '--angle', 'overnight', '--dry-run'], /belongs to --mode profits\/withdraw/],
    [['--mode', 'recap', '--angle', 'bogus', '--dry-run'], /--angle must be usdt_guide, faq, starter_blueprint or arbitrage_edu/],
    [['--mode', 'profits', '--angle', 'usdt_guide', '--dry-run'], /belongs to --mode recap/],
  ];
  cases.forEach(([args, pattern]) => {
    const res = spawnSync('bash', [SCRIPT].concat(args), { encoding: 'utf8' });
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, pattern);
  });
});

test('recap posts through sendMessage with HTML, no preview and the inline CTA button', () => {
  assert.match(SRC, /--form-string "parse_mode=HTML"/);
  assert.match(SRC, /--form-string "disable_web_page_preview=true"/);
  assert.match(SRC, /\[ -n "\$REPLY_MARKUP" \] && MSG_ARGS\+=\(--form-string "reply_markup=\$REPLY_MARKUP"\)/);
  assert.match(SRC, /"text=\<\$OUT_RECAP"/);
  assert.match(SRC, /telegram\.org\/bot\$\{TG_BOT_TOKEN\}\/sendMessage/);
});

test('workflow adds Tuesday 19:00 WAT and Saturday 12:00 WAT recap crons', () => {
  assert.match(WF, /- cron: '0 18 \* \* 2'/, 'Tuesday 18:00 UTC = 19:00 WAT cron');
  assert.match(WF, /- cron: '0 11 \* \* 6'/, 'Saturday 11:00 UTC = 12:00 WAT cron');
  assert.match(WF, /'0 18 \* \* 2'\)\s+MODE=recap;\s+ANGLE=''/, 'Tuesday schedule resolves to recap auto-rotate');
  assert.match(WF, /'0 11 \* \* 6'\)\s+MODE=recap;\s+ANGLE=''/, 'Saturday schedule resolves to recap auto-rotate');
  // Existing four video days remain
  ["'0 8 * * 1'", "'0 8 * * 3'", "'30 18 * * 5'", "'0 10 * * 0'"].forEach((cron) => {
    assert.ok(WF.includes(cron), `${cron} remains scheduled`);
  });
});

test('workflow exposes the four recap angles in the dispatch input and omits empty angles', () => {
  const inputBlock = WF.slice(WF.indexOf('      angle:'), WF.indexOf('      dry_run:'));
  ANGLES.forEach((name) => assert.match(inputBlock, new RegExp(`\\n          - ${name}\\b`), `${name} is selectable`));
  ['overnight', 'winrate', 'multiasset', 'withdraw'].forEach((name) => {
    assert.match(inputBlock, new RegExp(`\\n          - ${name}\\b`), `${name} remains selectable`);
  });
  assert.match(WF, /if \[ -n "\$\{\{ steps\.run\.outputs\.angle \}\}" \]; then ARGS="\$ARGS --angle \$\{\{ steps\.run\.outputs\.angle \}\}"; fi/);
  assert.match(WF, /recap\)\s*\n\s+case "\$ANGLE" in\s*\n\s+usdt_guide\|faq\|starter_blueprint\|arbitrage_edu\)/);
});

test('workflow shows recap text in the caption step and passes the validator', () => {
  assert.match(WF, /cat tg-caption-\*\.txt tg-recap-\*\.txt/);
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'validate-workflows.js')], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.strictEqual(res.status, 0, (res.stdout || '') + (res.stderr || ''));
  assert.match(res.stdout, /workflow validation passed: ci\.yml, tg-proof\.yml/);
});
