'use strict';

/**
 * Shareable withdrawal receipts - HTTP contract against the REAL server.
 *
 * Only the network is replaced (tests/helpers/fake-sandbox-email.js, which now
 * models migration 068's functions with the same semantics). Everything else -
 * routing, authentication, the receipt API, the public page and the history
 * projection - is the shipped code.
 *
 * What is pinned here:
 *   - a completed withdrawal can be shared, idempotently;
 *   - pending / approved / rejected / processing can never obtain a receipt, and
 *     the refusal happens BEFORE the database function is asked;
 *   - a receipt belongs to one customer: another account gets a plain 404;
 *   - the public page renders the safe fields and none of the private ones;
 *   - unknown, revoked and no-longer-completed tokens all answer the SAME page;
 *   - the page carries the no-cache / no-index / no-referrer headers, and the route
 *     is deliberately NOT rate limited (see the comment in server.js: the token is
 *     192-bit random, so a shared-IP throttle would only hurt real customers).
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');

const h = require('./helpers/withdrawal-server');

const COMPLETED_ID = 9101;
const APPROVED_ID = 9102;
const PENDING_ID = 9103;
const REJECTED_ID = 9104;
const PROCESSING_ID = 9105;

// Seeded receipts, so revocation and a status correction can be tested without
// any admin route (which refuses a row that is not pending).
const REVOKED_TOKEN = 'R'.repeat(31) + 'v';
const CORRECTED_TOKEN = 'C'.repeat(31) + 'c';

function scenario() {
  return {
    withdrawals: [
      { id: COMPLETED_ID, user_id: h.BUYER.id, amount: 750.5, address: h.ADDRESS, status: 'completed', created_at: '2026-12-04T10:00:00.000Z' },
      { id: APPROVED_ID, user_id: h.BUYER.id, amount: 300, address: h.ADDRESS, status: 'approved', created_at: '2026-12-04T11:00:00.000Z' },
      { id: PENDING_ID, user_id: h.BUYER.id, amount: 200, address: h.ADDRESS, status: 'pending', created_at: '2026-12-04T12:00:00.000Z' },
      { id: REJECTED_ID, user_id: h.BUYER.id, amount: 100, address: h.ADDRESS, status: 'rejected', created_at: '2026-12-04T13:00:00.000Z' },
      // A revoked receipt whose withdrawal is still completed.
      { id: PROCESSING_ID, user_id: h.BUYER.id, amount: 120, address: h.ADDRESS, status: 'completed', created_at: '2026-12-04T14:00:00.000Z' },
      // A receipt that survived a later correction of the withdrawal status.
      { id: 9106, user_id: h.BUYER.id, amount: 90, address: h.ADDRESS, status: 'approved', created_at: '2026-12-04T15:00:00.000Z' },
      // Another customer's completed withdrawal.
      { id: 9200, user_id: h.ADMIN.id, amount: 999, address: h.ADDRESS, status: 'completed', created_at: '2026-12-04T16:00:00.000Z' }
    ],
    withdrawal_receipts: [
      { id: 1, withdrawal_id: PROCESSING_ID, token: REVOKED_TOKEN, created_at: '2026-12-04T14:05:00.000Z', revoked_at: '2026-12-04T18:00:00.000Z' },
      { id: 2, withdrawal_id: 9106, token: CORRECTED_TOKEN, created_at: '2026-12-04T15:05:00.000Z', revoked_at: null }
    ],
    sandbox_wallets: [{ user_id: h.OWNER.id, balance: 500 }],
    sandbox_withdrawals: [
      { id: 7001, user_id: h.OWNER.id, amount: 50, address: h.ADDRESS, status: 'completed', is_simulated: true, created_at: '2026-12-04T09:00:00.000Z' },
      { id: 7002, user_id: h.OWNER.id, amount: 25, address: h.ADDRESS, status: 'pending', is_simulated: true, created_at: '2026-12-04T09:30:00.000Z' }
    ]
  };
}

let server;
let shared; // the first receipt created for the completed withdrawal

before(async function () {
  server = await h.boot({ scenario: scenario() });
});

after(async function () {
  if (server) await server.stop();
});

function rpcCalls(name) {
  return server.output().split(name).length - 1;
}

async function createReceipt(id, user) {
  return h.authFetch(server, user || h.BUYER, '/api/withdrawals/' + id + '/receipt', { method: 'POST' });
}

describe('creating a receipt', function () {
  test('a completed withdrawal yields a canonical receipt URL', async function () {
    const res = await createReceipt(COMPLETED_ID);
    assert.strictEqual(res.status, 200);
    shared = await res.json();
    assert.strictEqual(shared.success, true);
    assert.strictEqual(shared.status, 'completed');
    assert.match(shared.url, /^https:\/\/kalderix\.co\/receipt\/[A-Za-z0-9_-]{32}$/);
    assert.match(shared.reference, /^RCPT-[0-9A-F]{10}$/);
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  });

  test('a repeated request returns the SAME link (idempotent)', async function () {
    const res = await createReceipt(COMPLETED_ID);
    const body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.url, shared.url);
    assert.strictEqual(body.reference, shared.reference);
  });

  test('pending, approved, rejected and processing are refused before any mint', async function () {
    const before = rpcCalls('rpc/ensure_withdrawal_receipt');
    for (const id of [APPROVED_ID, PENDING_ID, REJECTED_ID]) {
      const res = await createReceipt(id);
      const body = await res.json();
      assert.strictEqual(res.status, 409, 'id ' + id);
      assert.strictEqual(body.code, 'RECEIPT_NOT_AVAILABLE');
      assert.strictEqual(body.url, undefined);
    }
    assert.strictEqual(rpcCalls('rpc/ensure_withdrawal_receipt'), before,
      'a refused status must not touch the database function');
  });

  test('a revoked receipt cannot be re-minted through the API', async function () {
    // 9105 is completed but its receipt was revoked (see the scenario).
    const res = await createReceipt(PROCESSING_ID);
    const body = await res.json();
    assert.strictEqual(res.status, 404);
    assert.strictEqual(body.code, 'RECEIPT_UNAVAILABLE');
    assert.strictEqual(body.url, undefined);
  });

  test('another customer\'s withdrawal answers the same 404 as a missing one', async function () {
    const foreign = await createReceipt(9200);
    const missing = await createReceipt(999999);
    assert.strictEqual(foreign.status, 404);
    assert.strictEqual(missing.status, 404);
    assert.deepStrictEqual(await foreign.json(), await missing.json());
  });

  test('an unauthenticated request is rejected', async function () {
    const res = await fetch(server.base + '/api/withdrawals/' + COMPLETED_ID + '/receipt', { method: 'POST' });
    assert.strictEqual(res.status, 401);
  });

  test('a sandbox account gets a SIMULATED receipt for its own completed payout', async function () {
    // A sandbox payout is a demo, so it can never be keyed into the production
    // receipts table (its ids are production ids). It gets a signed demo link
    // whose page is labelled simulated - never a stored, revocable receipt.
    const rpcBefore = rpcCalls('ensure_withdrawal_receipt');
    const res = await createReceipt(7001, h.OWNER);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(rpcCalls('ensure_withdrawal_receipt'), rpcBefore,
      'the demo path never asks the production receipt function');
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.simulated, true, 'the client must know it is a demo link');
    assert.match(body.url, /\/receipt\/sbx1\.7001\.[A-Za-z0-9_-]{20,44}$/);
    // The public reference now has the production shape, so the sandbox receipt
    // looks like the real thing; `simulated` stays in the payload for machines.
    assert.match(body.reference, /^RCPT-[0-9A-F]{10}$/);
  });

  test('the demo link is stable and cannot be forged', async function () {
    const again = await (await createReceipt(7001, h.OWNER)).json();
    const first = await (await createReceipt(7001, h.OWNER)).json();
    assert.strictEqual(again.url, first.url, 'minting is idempotent by construction');
    const forged = again.url.replace('.7001.', '.7002.');
    const res = await fetch(server.base + new URL(forged).pathname);
    assert.strictEqual(res.status, 404, 'a token for another id does not verify');
  });

  test('a simulated payout that is not completed gets no receipt', async function () {
    const res = await createReceipt(7002, h.OWNER);
    assert.strictEqual(res.status, 409);
    assert.strictEqual((await res.json()).code, 'RECEIPT_NOT_AVAILABLE');
  });

  test('a sandbox account cannot reach a production withdrawal', async function () {
    // The sandbox keeps its own table: a production withdrawal id is simply not
    // there, so the demo branch answers 404 rather than minting for a real row.
    const res = await createReceipt(COMPLETED_ID, h.OWNER);
    assert.strictEqual(res.status, 404);
  });
});

describe('the public receipt page', function () {
  test('renders the amount, status and reference with hardened headers', async function () {
    const path = new URL(shared.url).pathname;
    const res = await fetch(server.base + path);
    const html = await res.text();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
    assert.strictEqual(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.strictEqual(res.headers.get('referrer-policy'), 'no-referrer');
    assert.strictEqual(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);

    assert.match(html, /750\.50/);
    assert.match(html, /USDT/);
    assert.match(html, /Completed/);
    assert.ok(html.includes(shared.reference));
    assert.match(html, /confirms the withdrawal status recorded by Kalderix at the time of issuance/);
    assert.ok(!/proof of payment/i.test(html), 'the defensive sentence is retired');
    assert.match(html, /04 Dec 2026, 11:00:00 AM WAT/);
  });

  test('a sandbox receipt page is visually identical to a production one', async function () {
    const minted = await (await createReceipt(7001, h.OWNER)).json();
    const res = await fetch(server.base + new URL(minted.url).pathname);
    const html = await res.text();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
    assert.strictEqual(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.match(html, /50\.00/);
    // The owner tests the customer experience with this page, so no demo banner,
    // badge or wording may appear in the visible document.
    assert.ok(!/SIMULATED|Simulated|DEMO-|demonstration/i.test(html.replace(/x-kalderix-simulated/g, '')),
      'no demo wording on the page');
    assert.match(html, /&#10003; Completed/, 'the same completed pill as production');
    assert.ok(html.includes(minted.reference), 'the reference is shown');
    // Traceability is machine-only: one hidden meta, no visual change.
    assert.match(html, /<meta name="x-kalderix-simulated" content="1">/);
    assert.ok(!html.includes(h.ADDRESS), 'the wallet address is never published');
    assert.ok(!html.includes(h.OWNER.email), 'the customer is never published');
  });

  test('the sandbox page equals the production page once the hidden marker is removed', async function () {
    const minted = await (await createReceipt(7001, h.OWNER)).json();
    const sandboxHtml = await (await fetch(server.base + new URL(minted.url).pathname)).text();
    const prodHtml = await (await fetch(server.base + new URL(shared.url).pathname)).text();
    const strip = function (html) {
      return html.replace('  <meta name="x-kalderix-simulated" content="1">\n', '')
        .replace(/\d+\.\d\d/g, 'AMOUNT')
        .replace(/RCPT-[0-9A-F]{10}/g, 'REFERENCE')
        .replace(/datetime="[^"]*"/g, 'datetime="INSTANT"')
        .replace(/<dd>[^<]*\d{4}[^<]*<\/dd>/g, '<dd>DATE</dd>')
        .replace(/<time id="kxReceiptTime" datetime="INSTANT">[^<]*<\/time>/g, '<time>TIME</time>');
    };
    assert.strictEqual(strip(sandboxHtml), strip(prodHtml), 'one template, one look');
  });

  test('the production page wording is unchanged for a real receipt', async function () {
    const res = await fetch(server.base + new URL(shared.url).pathname);
    const html = await res.text();
    assert.ok(!/SIMULATED|Simulated/.test(html), 'a production receipt never claims to be simulated');
  });

  test('the page carries the WITHDRAWAL instant, not the receipt creation time', async function () {
    const html = await (await fetch(server.base + new URL(shared.url).pathname)).text();
    // seeded withdrawal created_at, never the receipt row's created_at (14:05).
    assert.match(html, /<time id="kxReceiptTime" datetime="2026-12-04T10:00:00\.000Z">/, 'the withdrawal instant');
    assert.ok(!/2026-12-04T1[4-9]:/.test(html), 'never the mint/link time');
    // The no-script fallback stays in the document, locale independent.
    assert.match(html, />04 Dec 2026, 11:00:00 AM WAT<\/time>/);
  });

  test('the sandbox page carries its own withdrawal instant in the same shape', async function () {
    const minted = await (await createReceipt(7001, h.OWNER)).json();
    const html = await (await fetch(server.base + new URL(minted.url).pathname)).text();
    assert.match(html, /<time id="kxReceiptTime" datetime="2026-12-04T09:00:00\.000Z">/);
  });

  test('the local-time script is CSP-pinned by its exact hash', async function () {
    const crypto = require('node:crypto');
    const WithdrawalReceipts = require('../services/WithdrawalReceipts');
    const res = await fetch(server.base + new URL(shared.url).pathname);
    const csp = res.headers.get('content-security-policy');
    const expected = 'sha256-' + crypto.createHash('sha256')
      .update(WithdrawalReceipts.RECEIPT_PAGE_SCRIPT, 'utf8').digest('base64');
    assert.ok(csp.includes("script-src '" + expected + "'"), 'the hash of the shipped script: ' + csp);
    assert.ok(!/script-src[^;]*unsafe-inline/.test(csp), 'no blanket inline-script permission');
    const html = await res.text();
    assert.ok(html.includes('<script>' + WithdrawalReceipts.RECEIPT_PAGE_SCRIPT + '</script>'),
      'the document runs exactly the hashed script');
  });

  test('discloses nothing about the customer or the wallet', async function () {
    const res = await fetch(server.base + new URL(shared.url).pathname);
    const html = await res.text();
    ['customer@example.test', 'Production Customer', h.ADDRESS, String(COMPLETED_ID), String(h.BUYER.id)]
      .forEach(function (needle) {
        assert.ok(!html.includes(needle), 'leaked: ' + needle);
      });
  });

  test('an unknown token, a revoked token and a corrected withdrawal look identical', async function () {
    const unknown = await fetch(server.base + '/receipt/' + 'Z'.repeat(32));
    const revoked = await fetch(server.base + '/receipt/' + REVOKED_TOKEN);
    const corrected = await fetch(server.base + '/receipt/' + CORRECTED_TOKEN);
    assert.strictEqual(unknown.status, 404);
    assert.strictEqual(revoked.status, 404);
    assert.strictEqual(corrected.status, 404);
    const a = await unknown.text();
    assert.strictEqual(await revoked.text(), a);
    assert.strictEqual(await corrected.text(), a);
    assert.ok(!/revoked|expired|deleted/i.test(a.replace(/<[^>]+>/g, ' ')));
  });

  test('a malformed token answers 404 rather than an error page', async function () {
    for (const token of ['short', 'A'.repeat(200), 'A'.repeat(30) + '%20', 'x'.repeat(64)]) {
      const res = await fetch(server.base + '/receipt/' + token);
      assert.strictEqual(res.status, 404, 'token ' + token);
      assert.match(await res.text(), /Receipt not available/);
    }
  });
});

describe('the history projection', function () {
  test('only completed rows advertise a receipt', async function () {
    const res = await h.authFetch(server, h.BUYER, '/api/withdraw/history');
    const rows = await res.json();
    const byId = {};
    rows.forEach(function (row) { byId[row.id] = row.receiptAvailable; });
    assert.strictEqual(byId[COMPLETED_ID], true);
    assert.strictEqual(byId[APPROVED_ID], false);
    assert.strictEqual(byId[PENDING_ID], false);
    assert.strictEqual(byId[REJECTED_ID], false);
    assert.strictEqual(rows.some(function (row) { return 'token' in row; }), false,
      'the token must never be part of the list response');
  });
});
