'use strict';
/**
 * Second inline URL button (optional support DM) under every automated
 * Telegram post in daily_tg_proof.sh.
 *
 * SUPPORT_TG_URL comes from the environment or the local .env (the script
 * sources .env before building the markup). Empty falls back to the single
 * signup button; a non-https value is rejected with a warning.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readLf } = require('./helpers/text');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'daily_tg_proof.sh');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'tg-proof.yml');
const ENV_EXAMPLE = path.join(ROOT, '.env.example');
const SRC = readLf(SCRIPT);
const WF = readLf(WORKFLOW);
const ENV_EXAMPLE_SRC = readLf(ENV_EXAMPLE);

const hasBash = !spawnSync('bash', ['--version'], { encoding: 'utf8' }).error;
const BUILD_MARKUP = SRC.match(/build_markup\(\) \{[\s\S]*?\n\}/);
assert.ok(BUILD_MARKUP, 'build_markup is present');

function buildMarkup(env) {
  const merged = Object.assign({}, process.env, env);
  delete merged.SUPPORT_TG_URL;
  delete merged.SIGNUP_URL;
  Object.assign(merged, env);
  const res = spawnSync('bash', ['-c', `${BUILD_MARKUP[0]}\nbuild_markup`], {
    encoding: 'utf8',
    env: merged,
  });
  assert.strictEqual(res.status, 0, res.stderr);
  return res.stdout.trim();
}

test('empty SUPPORT_TG_URL falls back to the single signup button', (t) => {
  if (!hasBash) return t.skip('bash is not available');
  const raw = buildMarkup({ SIGNUP_URL: 'https://kalderix.co/signup?ref=ABC' });
  const markup = JSON.parse(raw);
  assert.deepStrictEqual(markup, {
    inline_keyboard: [[{ text: '\u26a1 Claim $50 Promo Credit', url: 'https://kalderix.co/signup?ref=ABC' }]],
  });
});

test('SUPPORT_TG_URL adds a second stacked DM row with the exact approved label', (t) => {
  if (!hasBash) return t.skip('bash is not available');
  const raw = buildMarkup({
    SIGNUP_URL: 'https://kalderix.co/signup?ref=ABC',
    SUPPORT_TG_URL: 'https://t.me/YourUsername',
  });
  const markup = JSON.parse(raw);
  assert.deepStrictEqual(markup, {
    inline_keyboard: [
      [{ text: '\u26a1 Claim $50 Promo Credit', url: 'https://kalderix.co/signup?ref=ABC' }],
      [{ text: '\ud83d\udcac Questions / Deposit Help? DM Me', url: 'https://t.me/YourUsername' }],
    ],
  });
  assert.strictEqual(markup.inline_keyboard.length, 2, 'two rows, stacked (not side by side)');
  assert.strictEqual(markup.inline_keyboard[0].length, 1);
  assert.strictEqual(markup.inline_keyboard[1].length, 1);
});

test('missing SIGNUP_URL posts no markup (existing fallback preserved)', (t) => {
  if (!hasBash) return t.skip('bash is not available');
  assert.strictEqual(buildMarkup({ SUPPORT_TG_URL: 'https://t.me/YourUsername' }), '');
});

test('script reads .env before validating SUPPORT_TG_URL and building REPLY_MARKUP', () => {
  const envLoad = SRC.indexOf('. "$ROOT/.env"');
  const validate = SRC.indexOf('SUPPORT_TG_URL="${SUPPORT_TG_URL:-}"');
  const build = SRC.indexOf('REPLY_MARKUP="$(build_markup)"');
  assert.ok(envLoad > 0, '.env is sourced');
  assert.ok(validate > envLoad, 'SUPPORT_TG_URL validation runs after .env is loaded');
  assert.ok(build > validate, 'REPLY_MARKUP is built after validation');
  assert.match(SRC, /SUPPORT_TG_URL is not an https URL .* omitting the DM button/);
  assert.match(SRC, /https:\/\/\*\)/);
});

test('both sendMessage (recap) and sendVideo (video) attach the same REPLY_MARKUP', () => {
  assert.match(SRC, /MSG_ARGS\+=\(--form-string "reply_markup=\$REPLY_MARKUP"\)/);
  assert.match(SRC, /VIDEO_ARGS\+=\(--form-string "reply_markup=\$REPLY_MARKUP"\)/);
  assert.match(SRC, /api\.telegram\.org\/bot\$\{TG_BOT_TOKEN\}\/sendMessage/);
  assert.match(SRC, /api\.telegram\.org\/bot\$\{TG_BOT_TOKEN\}\/sendVideo/);
});

test('workflow passes SUPPORT_TG_URL from repository secrets into the job env', () => {
  assert.match(WF, /^  SUPPORT_TG_URL: \$\{\{ secrets\.SUPPORT_TG_URL \}\}$/m);
  assert.match(WF, /#   SUPPORT_TG_URL  \(optional second inline button/);
  assert.match(ENV_EXAMPLE_SRC, /^SUPPORT_TG_URL=$/m);
  assert.match(ENV_EXAMPLE_SRC, /Optional second inline button for direct DMs/);
});
