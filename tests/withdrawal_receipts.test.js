'use strict';

/**
 * Shareable withdrawal receipts - service contract.
 *
 * The receipt is the only public artefact this feature creates, so these tests
 * pin the properties that make it safe rather than the markup's good looks:
 *   - the token is 192 bits of randomness, base64url, never derived from the
 *     withdrawal id, and never repeated across receipts;
 *   - only a COMPLETED withdrawal qualifies ('approved' authorises a payout, it
 *     does not confirm one; the sandbox is simulated);
 *   - creation is idempotent, so a retried completion event cannot mint a second
 *     link;
 *   - the lookup answers the SAME failure for an unknown token, a revoked token
 *     and a withdrawal that stopped being completed, so a visitor cannot probe
 *     which withdrawal ids exist;
 *   - the rendered page carries six safe fields and none of the account, wallet
 *     or internal identifiers;
 *   - a missing migration degrades to "unavailable", never to a fake receipt.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const R = require('../services/WithdrawalReceipts');
const { BRAND } = require('../services/brand');

const VALID_TOKEN = 'A'.repeat(31) + 'b';

/** A fake supabase client that models migration 068's three functions. */
function fakeAdmin(options) {
  const opts = options || {};
  const state = { receipts: [], calls: [], errors: opts.errors || {} };
  return {
    state,
    rpc: async function (name, args) {
      state.calls.push({ name, args });
      if (state.errors[name]) return { data: null, error: state.errors[name] };
      if (name === 'ensure_withdrawal_receipt') {
        const id = Number(args.p_withdrawal_id);
        if (opts.missing) {
          return { data: null, error: { code: 'PGRST202', message: 'Could not find public.ensure_withdrawal_receipt in the schema cache' } };
        }
        if (opts.refuse) return { data: { created: false, reason: opts.refuse }, error: null };
        const existing = state.receipts.find(function (r) { return r.withdrawal_id === id; });
        if (existing) {
          return {
            data: { created: false, token: existing.token, withdrawal_id: id, revoked: Boolean(existing.revoked_at) },
            error: null
          };
        }
        if (opts.revoked) {
          // Models a withdrawal whose receipt was revoked before this call.
          return { data: { created: false, token: 'R'.repeat(31) + 'v', withdrawal_id: id, revoked: true }, error: null };
        }
        state.receipts.push({ withdrawal_id: id, token: args.p_token });
        return { data: { created: true, token: args.p_token, withdrawal_id: id, revoked: false }, error: null };
      }
      if (name === 'get_withdrawal_receipt') {
        if (opts.missing) {
          return { data: null, error: { code: 'PGRST202', message: 'Could not find public.get_withdrawal_receipt' } };
        }
        if (opts.lookup) return { data: opts.lookup, error: null };
        return { data: { found: false }, error: null };
      }
      return { data: null, error: { message: 'unknown function' } };
    }
  };
}

describe('token generation', function () {
  test('a token is 32 base64url characters (192 bits) and passes the format guard', function () {
    const token = R.generateReceiptToken();
    assert.strictEqual(token.length, 32);
    assert.match(token, /^[A-Za-z0-9_-]{32}$/);
    assert.ok(R.isValidReceiptToken(token));
    assert.strictEqual(R.RECEIPT_TOKEN_BYTES, 24);
  });

  test('tokens are unique and unpredictable across a large sample', function () {
    const seen = new Set();
    for (let i = 0; i < 2000; i += 1) seen.add(R.generateReceiptToken());
    assert.strictEqual(seen.size, 2000, 'two receipts must never share a token');
  });

  test('a token is never derived from the withdrawal id', function () {
    const ids = [1, 2, 3, 999999];
    const tokens = ids.map(function () {
      return R.generateReceiptToken();
    });
    tokens.forEach(function (token) {
      ids.forEach(function (id) {
        assert.ok(!token.includes(String(id).padStart(2, '0') + String(id).padStart(2, '0')), 'id fragment in token');
      });
    });
    assert.strictEqual(new Set(tokens).size, ids.length);
  });

  test('the format guard rejects short, padded, whitespace and non-string values', function () {
    [null, undefined, 12345, '', 'short', 'A'.repeat(31), 'A'.repeat(65), 'A'.repeat(30) + '==',
      'A'.repeat(30) + '!', ' ' + 'A'.repeat(32)].forEach(function (value) {
      assert.strictEqual(R.isValidReceiptToken(value), false, 'accepted: ' + String(value));
    });
  });

  test('the public reference is stable, opaque and free of the withdrawal id', function () {
    const ref = R.receiptReferenceFor(VALID_TOKEN);
    assert.match(ref, /^RCPT-[0-9A-F]{10}$/);
    assert.strictEqual(ref, R.receiptReferenceFor(VALID_TOKEN), 'deterministic');
    assert.notStrictEqual(ref, R.receiptReferenceFor('B'.repeat(32)));
    assert.ok(!/^\d+$/.test(ref.replace('RCPT-', '')), 'not sequential');
    assert.strictEqual(R.receiptReferenceFor('nope'), '');
  });

  test('the URL uses the canonical brand origin and the /receipt/ path', function () {
    const url = R.receiptUrlFor(VALID_TOKEN);
    assert.strictEqual(url, BRAND.origin + '/receipt/' + VALID_TOKEN);
    assert.match(url, /^https:\/\//);
    assert.strictEqual(R.receiptUrlFor('nope'), '');
  });
});

describe('eligibility', function () {
  test('only a completed production withdrawal qualifies', function () {
    assert.strictEqual(R.isReceiptEligible({ status: 'completed' }, 'PRODUCTION'), true);
    assert.strictEqual(R.isReceiptEligible({ status: 'COMPLETED' }, undefined), true);
    ['pending', 'approved', 'processing', 'rejected', 'cancelled', '', null].forEach(function (status) {
      assert.strictEqual(R.isReceiptEligible({ status: status }, 'PRODUCTION'), false, 'status ' + status);
    });
    assert.strictEqual(R.isReceiptEligible(null, 'PRODUCTION'), false);
  });

  test('a marketing-sandbox account never qualifies, even when completed', function () {
    assert.strictEqual(R.isReceiptEligible({ status: 'completed' }, 'MARKETING_SANDBOX'), false);
    assert.strictEqual(R.isReceiptEligible({ status: 'completed', environment: 'MARKETING_SANDBOX' }), false);
  });
});

describe('creation', function () {
  test('creates once and is idempotent for a repeated completion event', async function () {
    const admin = fakeAdmin();
    const first = await R.createWithdrawalReceipt({ admin: admin, withdrawalId: 4242 });
    const second = await R.createWithdrawalReceipt({ admin: admin, withdrawalId: 4242 });
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.created, true);
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.created, false);
    assert.strictEqual(second.token, first.token, 'the same link must be returned');
    assert.strictEqual(second.url, first.url);
    assert.strictEqual(admin.state.receipts.length, 1, 'one receipt per withdrawal');
    assert.strictEqual(first.reference, R.receiptReferenceFor(first.token));
  });

  test('concurrent creation for the same withdrawal yields one link', async function () {
    const admin = fakeAdmin();
    const results = await Promise.all([
      R.createWithdrawalReceipt({ admin: admin, withdrawalId: 77 }),
      R.createWithdrawalReceipt({ admin: admin, withdrawalId: 77 }),
      R.createWithdrawalReceipt({ admin: admin, withdrawalId: 77 })
    ]);
    assert.strictEqual(admin.state.receipts.length, 1);
    assert.strictEqual(new Set(results.map(function (r) { return r.token; })).size, 1);
    results.forEach(function (r) { assert.strictEqual(r.ok, true); });
  });

  test('a REVOKED receipt is never reissued (no dead link in an email)', async function () {
    const admin = fakeAdmin({ revoked: true });
    const result = await R.createWithdrawalReceipt({ admin: admin, withdrawalId: 31 });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'revoked');
    assert.strictEqual(result.url, undefined, 'a revoked token must never be returned');
    assert.strictEqual(admin.state.receipts.length, 0, 'nothing is minted');
  });

  test('a refused creation reports the machine reason and mints nothing', async function () {
    for (const reason of ['not-completed', 'not-found', 'sandbox-account']) {
      const admin = fakeAdmin({ refuse: reason });
      const result = await R.createWithdrawalReceipt({ admin: admin, withdrawalId: 12 });
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.reason, reason);
      assert.strictEqual(admin.state.receipts.length, 0);
    }
  });

  test('an invalid id never reaches the database', async function () {
    const admin = fakeAdmin();
    const result = await R.createWithdrawalReceipt({ admin: admin, withdrawalId: 'abc' });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(admin.state.calls.length, 0);
  });

  test('a missing migration degrades to unavailable (retryable), not to a receipt', async function () {
    const admin = fakeAdmin({ missing: true });
    const result = await R.createWithdrawalReceipt({ admin: admin, withdrawalId: 5 });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.missing, true);
    assert.strictEqual(result.reason, 'unavailable');
    assert.strictEqual(result.token, undefined);
  });

  test('a throwing client is contained', async function () {
    const admin = { rpc: function () { throw new Error('boom'); } };
    const result = await R.createWithdrawalReceipt({ admin: admin, withdrawalId: 5 });
    assert.strictEqual(result.ok, false);
  });
});

describe('lookup', function () {
  test('a valid token resolves to the six safe fields', async function () {
    const admin = fakeAdmin({
      lookup: { found: true, amount: 750.5, currency: 'USDT', network: 'TRC20', status: 'completed', recorded_at: '2026-12-04T10:00:00Z' }
    });
    const result = await R.loadWithdrawalReceipt({ admin: admin, token: VALID_TOKEN });
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(Object.keys(result.receipt).sort(),
      ['amount', 'currency', 'network', 'recordedAt', 'reference', 'status']);
    assert.strictEqual(result.receipt.amount, 750.5);
    assert.strictEqual(result.receipt.reference, R.receiptReferenceFor(VALID_TOKEN));
    assert.strictEqual(result.receipt.status, 'completed');
    assert.ok(!('user_id' in result.receipt) && !('address' in result.receipt) && !('id' in result.receipt));
  });

  test('a malformed token is rejected before any query', async function () {
    const admin = fakeAdmin();
    const result = await R.loadWithdrawalReceipt({ admin: admin, token: 'x' });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'invalid-token');
    assert.strictEqual(admin.state.calls.length, 0, 'no probe of the database');
  });

  test('unknown, revoked and no-longer-completed answer identically', async function () {
    const unknown = await R.loadWithdrawalReceipt({ admin: fakeAdmin(), token: VALID_TOKEN });
    const revoked = await R.loadWithdrawalReceipt({ admin: fakeAdmin({ lookup: { found: false } }), token: VALID_TOKEN });
    assert.strictEqual(unknown.ok, false);
    assert.strictEqual(unknown.reason, 'not-found');
    assert.deepStrictEqual(revoked, unknown, 'indistinguishable answers');
  });

  test('a storage failure is unavailable, not "not found"', async function () {
    const admin = fakeAdmin({ errors: { get_withdrawal_receipt: { code: '08006', message: 'connection reset' } } });
    const result = await R.loadWithdrawalReceipt({ admin: admin, token: VALID_TOKEN });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'unavailable');
  });
});

describe('the public page', function () {
  const receipt = {
    amount: 750.5,
    currency: 'USDT',
    network: 'TRC20',
    reference: R.receiptReferenceFor(VALID_TOKEN),
    status: 'completed',
    recordedAt: '2026-12-04T10:00:00Z'
  };

  test('renders the amount, status, date, reference and the confirmation statement', function () {
    const html = R.renderReceiptPage(receipt);
    assert.match(html, /750\.50/);
    assert.match(html, /USDT/);
    assert.match(html, /Completed/);
    assert.match(html, /04 Dec 2026, 11:00:00 AM WAT/);
    assert.ok(html.includes(receipt.reference));
    assert.match(html, /confirms the withdrawal status recorded by Kalderix at the time of issuance/);
    assert.ok(!/proof of payment/i.test(html), 'the defensive sentence is retired');
    assert.ok(html.includes(BRAND.name));
  });

  test('exposes no personal or internal data', function () {
    const html = R.renderReceiptPage(Object.assign({}, receipt, {
      // Even if a caller tries to smuggle extra fields through, they are not read.
      userName: 'Real Customer',
      email: 'customer@example.test',
      userId: 5252,
      address: 'TXyzExampleAddress000000000000000001',
      withdrawalId: 9101
    }));
    assert.ok(!/customer@example|Real Customer|TXyzExample|9101|5252/.test(html), 'leak: ' + html.slice(0, 80));
  });

  test('is indexable-safe: noindex, ONE hashed script, no external asset, no form', function () {
    const html = R.renderReceiptPage(receipt);
    assert.match(html, /name="robots" content="noindex, nofollow"/);
    assert.match(html, /name="referrer" content="no-referrer"/);
    // Exactly one inline script - it restates the date in the reader's own zone -
    // and the route pins it with a SHA-256 CSP hash, so nothing else can run.
    assert.strictEqual((html.match(/<script/gi) || []).length, 1, 'one script element');
    assert.ok(html.includes('<script>' + R.RECEIPT_PAGE_SCRIPT + '</script>'));
    assert.ok(!/<script[^>]+src=/i.test(html), 'never an external script');
    assert.ok(!/<form|<input|<iframe/i.test(html));
    assert.ok(!/https?:\/\/(?!kalderix\.co)/.test(html), 'no third-party host');
    assert.ok(!/url\(/.test(html), 'no external CSS asset');
  });

  test('escapes anything that reaches the markup', function () {
    const html = R.renderReceiptPage({ amount: 1, reference: '<script>alert(1)</script>', recordedAt: null });
    assert.ok(!/<script>alert/.test(html));
    assert.ok(html.includes('&lt;script&gt;'));
  });

  test('the not-found page says nothing about why the token failed', function () {
    const html = R.renderReceiptNotFoundPage();
    assert.match(html, /Receipt not available/);
    // 'completed' appears only in the generic explanation ("no longer recorded as
    // completed"), which is identical for every failure; no cause-specific word
    // may appear, because that would tell a visitor WHAT went wrong.
    ['revoked', 'expired', 'unknown', 'deleted', 'rejected', 'pending'].forEach(function (word) {
      assert.ok(!new RegExp(word, 'i').test(html.replace(/<[^>]+>/g, ' ')), 'hints at "' + word + '"');
    });
  });

  test('formats the instant in WAT, the single customer-facing zone', function () {
    // Server-rendered, so the page reads the same string whatever the reader's
    // device is set to; the database keeps UTC (03:04:05Z is 04:04:05 AM in Lagos).
    assert.strictEqual(R.formatRecordedAt('2026-01-02T03:04:05Z'), '02 Jan 2026, 4:04:05 AM WAT');
    assert.strictEqual(R.formatRecordedAt(null), '');
    assert.strictEqual(R.formatRecordedAt('not a date'), '');
  });

  test('the page renders for a zero amount without inventing a value', function () {
    const html = R.renderReceiptPage({ amount: undefined, reference: 'RCPT-AAAAAAAAAA' });
    assert.match(html, /0\.00/);
  });
});
