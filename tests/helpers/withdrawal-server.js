'use strict';

/**
 * Shared boot harness for the withdrawal email/refund end-to-end suites.
 *
 * It starts the REAL `server.js` with the offline Supabase + Resend substitute
 * (tests/helpers/fake-sandbox-email.js) preloaded, so the routes, the Supabase
 * client and the Resend SDK all run unmodified while no network, database or
 * mailer is touched.
 *
 * Every fixture below is invented.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');

const ROOT = path.resolve(__dirname, '..', '..');
const PRELOAD = path.join(__dirname, 'fake-sandbox-email.js');
const JWT_SECRET = 'withdrawal-completion-secret';

/** Sandbox account (MARKETING_SANDBOX environment). */
const OWNER = { id: 4242, name: 'Sandbox Owner', email: 'owner@example.test', is_admin: 0, environment: 'MARKETING_SANDBOX' };
/** Production customer. */
const BUYER = { id: 5252, name: 'Production Customer', email: 'customer@example.test', is_admin: 0, environment: 'PRODUCTION' };
/** Administrator. */
const ADMIN = { id: 6161, name: 'Operations Admin', email: 'admin@example.test', is_admin: 1, environment: 'PRODUCTION' };
const ADDRESS = 'TXyzExampleAddress000000000000000001';

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function tokenFor(user) {
  return jwt.sign(
    { id: user.id, email: user.email, name: user.name, isAdmin: user.is_admin === 1, environment: user.environment },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
}

async function freePort() {
  return new Promise(function (resolve, reject) {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', function () {
      const port = srv.address().port;
      srv.close(function () { resolve(port); });
    });
  });
}

function recipientOf(mail) {
  return Array.isArray(mail.to) ? mail.to[0] : mail.to;
}

function readCapture(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(function (line) { return JSON.parse(line); });
  } catch (e) {
    return [];
  }
}

async function waitForCapture(file, count, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 6000);
  let rows = readCapture(file);
  while (rows.length < count && Date.now() < deadline) {
    await sleep(60);
    rows = readCapture(file);
  }
  return rows;
}

async function boot(options) {
  const opts = options || {};
  const port = await freePort();
  const stamp = process.pid + '-' + port;
  const scenarioFile = path.join(os.tmpdir(), 'withdrawal-email-scenario-' + stamp + '.json');
  const captureFile = path.join(os.tmpdir(), 'withdrawal-email-capture-' + stamp + '.jsonl');
  const scenario = Object.assign({
    users: [OWNER, BUYER, ADMIN],
    sandbox_wallets: [{ user_id: OWNER.id, balance: 500 }]
  }, opts.scenario || {});
  fs.writeFileSync(scenarioFile, JSON.stringify(scenario));

  const base = 'http://127.0.0.1:' + port;
  let output = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      NODE_ENV: 'test',
      PORT: String(port),
      JWT_SECRET: JWT_SECRET,
      BASE_URL: base,
      SUPABASE_URL: 'http://127.0.0.1:1',
      SUPABASE_ANON_KEY: 'withdrawal-email-anon',
      SUPABASE_SERVICE_KEY: 'withdrawal-email-service',
      RESEND_API_KEY: 're_platform_test_key',
      EMAIL_FROM: 'Kalderix <noreply@example.test>',
      SANDBOX_RESEND_API_KEY: '',
      SANDBOX_EMAIL_FROM: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_SUPPORT_CHAT_ID: '',
      TELEGRAM_ADMIN_IDS: '',
      PAYHIP_ENABLED: 'false',
      SANDBOX_EMAIL_SCENARIO_FILE: scenarioFile,
      SANDBOX_EMAIL_CAPTURE_FILE: captureFile,
      NODE_OPTIONS: '--require ' + JSON.stringify(PRELOAD)
    }, opts.env || {}),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', function (d) { output += d.toString(); });
  child.stderr.on('data', function (d) { output += d.toString(); });

  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) break;
    } catch (e) { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('server did not start:\n' + output);
    await sleep(100);
  }

  async function stop() {
    if (child.exitCode === null) {
      try { child.kill('SIGTERM'); } catch (e) { /* gone */ }
      await Promise.race([once(child, 'exit'), sleep(4000)]);
    }
    try { fs.unlinkSync(scenarioFile); } catch (e) { /* optional */ }
    try { fs.unlinkSync(captureFile); } catch (e) { /* optional */ }
  }

  return { base: base, captureFile: captureFile, output: function () { return output; }, stop: stop };
}

function authFetch(server, user, pathname, init) {
  return fetch(server.base + pathname, Object.assign({}, init || {}, {
    headers: Object.assign({ Authorization: 'Bearer ' + tokenFor(user) }, (init && init.headers) || {})
  }));
}

module.exports = {
  ROOT,
  PRELOAD,
  JWT_SECRET,
  OWNER,
  BUYER,
  ADMIN,
  ADDRESS,
  sleep,
  tokenFor,
  freePort,
  recipientOf,
  readCapture,
  waitForCapture,
  boot,
  authFetch
};
