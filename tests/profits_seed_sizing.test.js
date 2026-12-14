'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { readLf } = require('./helpers/text');

const ROOT = path.join(__dirname, '..');
const SHELL = path.join(ROOT, 'daily_tg_proof.sh');
const SHELL_SRC = readLf(SHELL);
const PYTHON_OK = !spawnSync('python3', ['--version'], { encoding: 'utf8' }).error;

const MIN_SEED_NET = 12.39;
const MIN_TRADE = 0.4;
const EXPECTED_TRADES = [
  ['XAU/USD', 'Spot\u2192Futures'],
  ['EUR/USD', 'OANDA\u2192FXCM'],
  ['AAPL', 'NYSE\u2192NASDAQ'],
  ['BTC/USDT', 'Binance\u2192Bybit'],
  ['SPX500', 'CME\u2192ICE'],
  ['ETH/USDT', 'Binance\u2192Coinbase'],
  ['WTI/USD', 'NYMEX\u2192ICE'],
  ['GBP/USD', 'OANDA\u2192FXCM'],
  ['NVDA', 'NYSE\u2192NASDAQ'],
  ['XAG/USD', 'Spot\u2192Futures'],
  ['SOL/USDT', 'Kraken\u2192OKX'],
  ['XAU/USD', 'Spot\u2192Futures'],
];

function extractSeedPython() {
  const fnStart = SHELL_SRC.indexOf('profits_seed_pnl() {');
  assert.ok(fnStart >= 0, 'profits_seed_pnl() must exist');
  const marker = "<<'PY'\n";
  const pyStart = SHELL_SRC.indexOf(marker, fnStart);
  assert.ok(pyStart >= 0, 'profits_seed_pnl must contain its embedded Python block');
  const start = pyStart + marker.length;
  const end = SHELL_SRC.indexOf('\nPY\n', start);
  assert.ok(end > start, 'embedded Python block must terminate');
  return SHELL_SRC.slice(start, end);
}

const SEED_PY = extractSeedPython();

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

function startFakeSite(initial) {
  return new Promise((resolve) => {
    const state = {
      balance: initial.balance ?? 0,
      pnl: initial.pnl ?? 0,
      windowTrades: initial.windowTrades ?? 0,
      initialPnl: initial.pnl ?? 0,
      trades: [],
      calls: [],
      resetCalled: false,
      balanceSetTo: null,
    };
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = {};
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {
          body = {};
        }
        const url = new URL(req.url, 'http://127.0.0.1');
        state.calls.push({ method: req.method, path: url.pathname, body });
        const send = (code, payload) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        if (req.method === 'POST' && url.pathname === '/api/2fa/login-initiate') {
          return send(200, { token: 'test-token' });
        }
        if (req.method === 'GET' && url.pathname === '/api/auth/me') {
          return send(200, {
            environment: 'MARKETING_SANDBOX',
            wallet: { live_balance: state.balance },
            todayRealizedPnl: state.pnl,
          });
        }
        if (req.method === 'GET' && url.pathname === '/api/equity/performance') {
          return send(200, {
            trades: state.windowTrades + state.trades.length,
            change: state.pnl - state.initialPnl,
            changePct: 0,
          });
        }
        if (req.method === 'POST' && url.pathname === '/api/sandbox/reset') {
          state.resetCalled = true;
          state.balance = 0;
          state.pnl = 0;
          state.windowTrades = 0;
          state.trades = [];
          return send(200, { success: true });
        }
        if (req.method === 'POST' && url.pathname === '/api/sandbox/balance') {
          state.balance = Number(body.amount);
          state.balanceSetTo = state.balance;
          return send(200, { success: true, balance: state.balance });
        }
        if (req.method === 'POST' && url.pathname === '/api/trade') {
          const amount = Number(body.amount);
          state.trades.push({
            amount,
            asset: body.asset,
            detail: body.detail,
            idempotencyKey: body.idempotencyKey,
          });
          state.balance = round2(state.balance + amount);
          state.pnl = round2(state.pnl + amount);
          return send(200, { success: true });
        }
        return send(404, { error: 'not found' });
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const site = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, state, site });
    });
  });
}

function runSeed({ pnl = 0, balance = 0, windowTrades = 0, target = '68', goal = '3000' }) {
  return new Promise((resolve, reject) => {
    startFakeSite({ pnl, balance, windowTrades }).then(({ server, state, site }) => {
      const child = spawn(
        'python3',
        ['-', site, 'sandbox@example.invalid', 'password', String(target), String(goal)],
        { stdio: ['pipe', 'pipe', 'pipe'] }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', (err) => {
        server.close();
        reject(err);
      });
      child.on('close', (code) => {
        server.close(() => resolve({ code, stdout, stderr, state }));
      });
      child.stdin.end(SEED_PY);
    }).catch(reject);
  });
}

function assertValidSeedRun(result, expectedSeedNet = MIN_SEED_NET) {
  assert.strictEqual(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^SEEDED /m);
  assert.strictEqual(result.state.trades.length, 12);
  assert.deepStrictEqual(
    result.state.trades.map((trade) => [trade.asset, trade.detail]),
    EXPECTED_TRADES
  );
  for (const trade of result.state.trades) {
    assert.ok(
      Math.abs(trade.amount) >= MIN_TRADE,
      `trade ${trade.asset} amount ${trade.amount} is below ${MIN_TRADE}`
    );
  }
  const total = round2(result.state.trades.reduce((sum, trade) => sum + trade.amount, 0));
  assert.strictEqual(total, expectedSeedNet);
  assert.ok(!/scaled trade too small/.test(result.stdout + result.stderr));
}

function assertSkipsWithoutSeeding(result) {
  assert.strictEqual(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^OK /m);
  assert.strictEqual(result.state.trades.length, 0);
  assert.strictEqual(result.state.calls.filter((call) => call.path === '/api/trade').length, 0);
  assert.strictEqual(result.state.balanceSetTo, null);
}

test('seed source derives the minimum viable seed from the template and keeps the 0.4 guard', () => {
  assert.match(SEED_PY, /template = \[/);
  assert.match(SEED_PY, /base_sum = sum\(t\[2\] for t in template\)/);
  assert.match(SEED_PY, /min_leg = min\(abs\(t\[2\]\) for t in template\)/);
  assert.match(SEED_PY, /min_seed_net = math\.ceil\(\(0\.4 \* base_sum \/ min_leg\) \* 100\) \/ 100/);
  assert.match(SEED_PY, /if abs\(amt\) < 0\.4:\n\s+raise SystemExit\('scaled trade too small: \{\}'\.format\(amt\)\)/);
  assert.ok(!SEED_PY.includes('max(target - pnl, 10.0)'), 'hardcoded $10 floor must be gone');
  assert.match(SEED_PY, /target = min\(max\(float\(target_raw\), 55\.0\), 140\.0\)/);
  assert.match(SEED_PY, /room = 135\.0 - pnl/);
  assert.match(SHELL_SRC, /OK\*\)\s+say "profits seed: \$out"/);
  assert.ok(SEED_PY.includes("('AAPL', 'NYSE\\u2192NASDAQ', -3.10)"));
  assert.ok(SEED_PY.includes("('WTI/USD', 'NYMEX\\u2192ICE', -4.05)"));
});

test('previously failing state ($68 P&L, zero 30m trades) seeds valid trades instead of -0.32', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  const result = await runSeed({ pnl: 68, balance: 2990, windowTrades: 0 });
  assertValidSeedRun(result, MIN_SEED_NET);
  assert.strictEqual(round2(result.state.pnl), round2(68 + MIN_SEED_NET));
  assert.ok(result.state.pnl >= 55 && result.state.pnl <= 140);
  const aapl = result.state.trades.find((trade) => trade.asset === 'AAPL');
  assert.ok(Math.abs(aapl.amount) >= MIN_TRADE);
  assert.notStrictEqual(aapl.amount, -0.32);
});

test('lower boundary P&L values around $55 seed valid batches without going below 0.40', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  const cases = [
    [54.99, 13.01],
    [55.0, 13.0],
    [56.0, MIN_SEED_NET],
  ];
  for (const [pnl, expected] of cases) {
    const result = await runSeed({ pnl, balance: 2990, windowTrades: 0 });
    assertValidSeedRun(result, expected);
    assert.ok(result.state.pnl >= 55 && result.state.pnl <= 140);
  }
});

test('upper boundary P&L seeds when room is sufficient and skips cleanly when room is insufficient', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  const seeded = await runSeed({ pnl: 122.5, balance: 2990, windowTrades: 0 });
  assertValidSeedRun(seeded, MIN_SEED_NET);
  assert.strictEqual(round2(seeded.state.pnl), round2(122.5 + MIN_SEED_NET));
  assert.ok(seeded.state.pnl <= 135);

  for (const pnl of [122.7, 125.0, 140.0]) {
    const skipped = await runSeed({ pnl, balance: 2990, windowTrades: 0 });
    assertSkipsWithoutSeeding(skipped);
    assert.match(skipped.stdout, /already in range; available room \$[\d.]+ is below minimum viable seed \$12\.39; not seeding/);
  }
});

test('existing profits-mode behavior outside the affected range is preserved', async (t) => {
  if (!PYTHON_OK) return t.skip('python3 is not available');
  const enoughTrades = await runSeed({ pnl: 68, balance: 2990, windowTrades: 3 });
  assertSkipsWithoutSeeding(enoughTrades);
  assert.match(enoughTrades.stdout, /already in range/);

  const aboveRange = await runSeed({ pnl: 150, balance: 2990, windowTrades: 0 });
  assert.strictEqual(aboveRange.code, 0, aboveRange.stderr || aboveRange.stdout);
  assert.match(aboveRange.stdout, /^WARN pnl=\+?150\.00 is above \+\$140; not seeding/m);
  assert.strictEqual(aboveRange.state.trades.length, 0);
  assert.strictEqual(aboveRange.state.balanceSetTo, null);

  const resetThenSeed = await runSeed({ pnl: 40, balance: 600, windowTrades: 5 });
  assert.strictEqual(resetThenSeed.state.resetCalled, true);
  assertValidSeedRun(resetThenSeed, 68);
  assert.ok(resetThenSeed.state.pnl >= 55 && resetThenSeed.state.pnl <= 140);
});
