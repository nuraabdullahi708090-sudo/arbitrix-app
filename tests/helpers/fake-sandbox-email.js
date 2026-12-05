'use strict';

/**
 * Offline Supabase + Resend substitute for the sandbox withdrawal-email tests.
 *
 * The REAL server boots; only the network is replaced (loaded with
 * NODE_OPTIONS=--require, so this patches globalThis.fetch inside the child).
 * No database, no mailer and no production traffic is involved.
 *
 * State comes from SANDBOX_EMAIL_SCENARIO_FILE (read once at spawn):
 *   {
 *     users: [{ id, name, email, is_admin, environment }],
 *     sandbox_wallets: [{ user_id, balance }],
 *     sandbox_withdrawals: [],
 *     withdrawals: [],                  // production rows (admin approve/reject)
 *     withdrawal_email_log: [],
 *     resend: 'ok' | 'fail',            // provider behaviour
 *     failWalletWrites: true,           // every wallets PATCH answers 500
 *     failTransactionWrites: true,      // every transactions POST answers 500
 *     emailLogTable: 'present' | 'missing',
 *     rpcMissing: true,                 // reject_withdrawal_safe does not exist
 *     failRejectRpc: true,              // the reject RPC answers 500 (rollback)
 *     crashAfterStep: 'wallet' | 'ledger' | 'status' | 'enqueue'
 *                                       // simulate a process death inside the
 *                                       // reject RPC transaction: the state is
 *                                       // rolled back exactly like PostgreSQL
 *                                       // would and the caller sees a 500
 *     backdateWithdrawalsSeconds: 90    // fixture: age new rows so the lazy
 *                                       // sandbox lifecycle advances at once
 *   }
 *
 * Resend requests are appended to SANDBOX_EMAIL_CAPTURE_FILE as one JSON line
 * per attempt, including the Idempotency-Key header, so the test can assert the
 * exact message the customer would receive - and that a retry does not produce
 * a second one.
 */

const fs = require('fs');

const SCENARIO_FILE = process.env.SANDBOX_EMAIL_SCENARIO_FILE || '';
const CAPTURE_FILE = process.env.SANDBOX_EMAIL_CAPTURE_FILE || '';

function loadScenario() {
  try {
    return JSON.parse(fs.readFileSync(SCENARIO_FILE, 'utf8'));
  } catch (e) {
    return {};
  }
}

const seed = loadScenario();
const db = {
  users: Array.isArray(seed.users) ? seed.users.slice() : [],
  sandbox_wallets: Array.isArray(seed.sandbox_wallets) ? seed.sandbox_wallets.slice() : [],
  sandbox_withdrawals: Array.isArray(seed.sandbox_withdrawals) ? seed.sandbox_withdrawals.slice() : [],
  withdrawal_email_log: Array.isArray(seed.withdrawal_email_log) ? seed.withdrawal_email_log.slice() : [],
  withdrawals: Array.isArray(seed.withdrawals) ? seed.withdrawals.slice() : [],
  withdrawal_receipts: Array.isArray(seed.withdrawal_receipts) ? seed.withdrawal_receipts.slice() : [],
  wallets: Array.isArray(seed.wallets) ? seed.wallets.slice() : [],
  transactions: [],
  email_change_requests: Array.isArray(seed.email_change_requests) ? seed.email_change_requests.slice() : []
};
// Fixture knob: age a newly created sandbox withdrawal so the lazy lifecycle
// (pending -> processing -> completed) advances on the next read without a wait.
const backdateWithdrawalsSeconds = Math.max(0, Number(seed.backdateWithdrawalsSeconds) || 0);
const resendMode = seed.resend === 'fail' ? 'fail' : 'ok';
// The crash is one-shot: it models a process that died mid-transaction and was
// restarted, so the NEXT call runs normally against the rolled-back state.
let crashStep = typeof seed.crashAfterStep === 'string' ? seed.crashAfterStep : null;
const emailLogTable = seed.emailLogTable === 'missing' ? 'missing' : 'present';
let nextWithdrawalId = db.sandbox_withdrawals.reduce(function (max, row) {
  return Math.max(max, Number(row.id) || 0);
}, 0) + 1;

function log(line) {
  process.stderr.write('[fake-sandbox-email] ' + line + '\n');
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: { 'content-type': 'application/json' }
  });
}

function noRows() {
  return json(406, {
    code: 'PGRST116',
    details: 'The result contains 0 rows',
    hint: null,
    message: 'JSON object requested, multiple (or no) rows returned'
  });
}

function headerValue(init, name) {
  const headers = init && init.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return String(headers[key] || '');
  }
  return '';
}

function wantsSingle(init) {
  return headerValue(init, 'accept').indexOf('pgrst.object') !== -1;
}

function parseBody(init) {
  try {
    return JSON.parse((init && init.body) || 'null');
  } catch (e) {
    return null;
  }
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  return [value];
}

function matches(row, parsed) {
  for (const [key, raw] of parsed.searchParams.entries()) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key)) continue;
    const value = row[key];
    if (raw.startsWith('eq.')) {
      const wanted = raw.slice(3);
      if (String(value) === wanted) continue;
      if (wanted === 'true' && value === true) continue;
      if (wanted === 'false' && value === false) continue;
      return false;
    }
    if (raw.startsWith('lte.')) {
      const boundary = raw.slice(4);
      // ISO-8601 UTC strings compare lexicographically; NULL never matches.
      if (value !== null && value !== undefined && String(value) <= boundary) continue;
      return false;
    }
    if (raw.startsWith('gte.')) {
      const boundary = raw.slice(4);
      if (value !== null && value !== undefined && String(value) >= boundary) continue;
      return false;
    }
    if (raw.startsWith('ilike.')) {
      // The application re-filters case-insensitively in JS after this query, so
      // a permissive match keeps the double simple without hiding a real row.
      continue;
    }
    if (raw.startsWith('in.(')) {
      const list = raw.slice(4).replace(/^\(/, '').replace(/\)$/, '').split(',').map(function (v) {
        return v.replace(/^"|"$/g, '');
      });
      if (list.map(String).indexOf(String(value)) !== -1) continue;
      return false;
    }
    // Filters this harness does not model must not silently match everything.
    return false;
  }
  return true;
}

function pick(list, parsed, init) {
  let rows = list.filter(function (row) { return matches(row, parsed); });
  const limit = Number(parsed.searchParams.get('limit') || 0);
  if (limit > 0) rows = rows.slice(0, limit);
  if (wantsSingle(init)) return rows.length ? json(200, rows[0]) : noRows();
  return json(200, rows);
}

let nextRowId = 7000;

/** Generic insert for the non-financial tables this harness models. */
function insertRow(list, init) {
  const body = asArray(parseBody(init));
  const stored = body.map(function (row) {
    const copy = Object.assign({ id: nextRowId++, created_at: new Date().toISOString() }, row);
    list.push(copy);
    return copy;
  });
  return json(201, wantsSingle(init) ? (stored[0] || null) : stored);
}

function applyPatch(list, parsed, init) {
  const patch = parseBody(init) || {};
  const updated = [];
  list.forEach(function (row) {
    if (!matches(row, parsed)) return;
    Object.assign(row, patch);
    updated.push(row);
  });
  if (wantsSingle(init)) return updated.length ? json(200, updated[0]) : noRows();
  return json(200, updated);
}

function capture(init) {
  if (!CAPTURE_FILE) return;
  const body = parseBody(init) || {};
  fs.appendFileSync(CAPTURE_FILE, JSON.stringify({
    to: body.to || null,
    from: body.from || null,
    subject: body.subject || null,
    html: body.html || null,
    text: body.text || null,
    idempotencyKey: headerValue(init, 'idempotency-key') || null,
    outcome: resendMode
  }) + '\n');
}

function snapshotDb() {
  return JSON.parse(JSON.stringify(db));
}

/** Restore every table in place, the way a rolled-back transaction would. */
function restoreDb(snapshot) {
  Object.keys(db).forEach(function (key) {
    if (!Array.isArray(db[key]) || !Array.isArray(snapshot[key])) return;
    db[key].length = 0;
    snapshot[key].forEach(function (row) { db[key].push(row); });
  });
}

/** The completion RPC (migration 069): approved -> completed, idempotent. */
function completeWithdrawalSafe(init) {
  const body = parseBody(init) || {};
  const id = Number(body.p_withdrawal_id);
  const reference = String(body.p_payout_reference || '').trim();

  if (seed.completionRpcMissing === true) {
    return json(404, {
      code: 'PGRST202',
      message: 'Could not find the public.complete_withdrawal_safe(p_withdrawal_id, p_payout_reference, p_admin_id) function in the schema cache'
    });
  }
  if (seed.failCompleteRpc === true) {
    return json(500, { code: '08006', message: 'connection terminated unexpectedly' });
  }
  if (!(id > 0)) return json(200, { success: false, reason: 'invalid-id' });
  if (reference.length < 4 || reference.length > 200) {
    return json(200, { success: false, reason: 'invalid-reference' });
  }

  const row = db.withdrawals.find(function (entry) { return Number(entry.id) === id; });
  if (!row) return json(200, { success: false, reason: 'not-found' });

  if (row.status === 'completed') {
    if (String(row.payout_reference || '') === reference) {
      return json(200, {
        success: true, duplicate: true, withdrawal_id: id, user_id: row.user_id,
        amount: row.amount, address: row.address, created_at: row.created_at,
        status: 'completed', payout_reference: row.payout_reference, completed_at: row.completed_at
      });
    }
    return json(200, { success: false, reason: 'already-completed', status: 'completed' });
  }
  if (row.status === 'rejected') {
    return json(200, { success: false, reason: 'already-rejected', status: 'rejected' });
  }
  if (row.status !== 'approved') {
    return json(200, { success: false, reason: 'not-approved', status: row.status });
  }

  row.status = 'completed';
  row.completed_at = new Date().toISOString();
  row.payout_reference = reference;
  row.completed_by = body.p_admin_id === undefined ? null : Number(body.p_admin_id);
  return json(200, {
    success: true, duplicate: false, withdrawal_id: id, user_id: row.user_id,
    amount: row.amount, address: row.address, created_at: row.created_at,
    status: 'completed', payout_reference: reference, completed_at: row.completed_at
  });
}

/** The reject RPC (migration 067), modelled with real rollback semantics. */
function rejectWithdrawalSafe(init) {
  const body = parseBody(init) || {};
  const id = Number(body.p_withdrawal_id);

  if (seed.rpcMissing === true) {
    // PostgREST's answer for a function that is not in the schema cache.
    return json(404, {
      code: 'PGRST202',
      message: 'Could not find the public.reject_withdrawal_safe(p_withdrawal_id) function in the schema cache'
    });
  }
  if (seed.failRejectRpc === true) {
    return json(500, { code: '08006', message: 'connection terminated unexpectedly' });
  }

  const snapshot = snapshotDb();
  try {
    if (!(id > 0)) return json(200, { success: false, reason: 'invalid-id' });

    const row = db.withdrawals.find(function (entry) { return Number(entry.id) === id; });
    if (!row) return json(200, { success: false, reason: 'not-found' });

    if (row.status === 'rejected') {
      if (row.refunded_at) {
        return json(200, {
          success: true, duplicate: true, withdrawal_id: id, user_id: row.user_id,
          amount: row.amount, status: 'rejected',
          address: row.address, created_at: row.created_at, balance: null
        });
      }
      return json(200, { success: false, reason: 'refund-state-unknown', withdrawal_id: id, status: 'rejected' });
    }
    if (row.status !== 'pending') {
      return json(200, { success: false, reason: 'not-pending', withdrawal_id: id, status: row.status });
    }

    const amount = Number(row.amount);
    if (!(amount > 0)) return json(200, { success: false, reason: 'invalid-amount', withdrawal_id: id });

    const wallet = db.wallets.find(function (entry) { return Number(entry.user_id) === Number(row.user_id); });
    if (!wallet) return json(200, { success: false, reason: 'wallet-missing', withdrawal_id: id });

    // 1. wallet credit
    wallet.live_balance = Math.round((Number(wallet.live_balance) + amount) * 100) / 100;
    if (crashStep === 'wallet') { crashStep = null; throw Object.assign(new Error('crash'), { __crash: true }); }

    // 2. ledger row
    const tx = {
      id: nextRowId++,
      user_id: row.user_id,
      type: 'Withdraw Rejected',
      amount: amount,
      detail: 'Rejected withdrawal refund',
      created_at: new Date().toISOString()
    };
    db.transactions.push(tx);
    if (crashStep === 'ledger') { crashStep = null; throw Object.assign(new Error('crash'), { __crash: true }); }

    // 3. terminal status + refund marker
    row.status = 'rejected';
    row.refunded_at = new Date().toISOString();
    row.refund_transaction_id = tx.id;
    if (crashStep === 'status') { crashStep = null; throw Object.assign(new Error('crash'), { __crash: true }); }

    // 4. queue the rejection email in the same transaction
    if (emailLogTable !== 'missing') {
      const key = 'withdrawal:' + id + ':rejected';
      if (!db.withdrawal_email_log.some(function (entry) { return entry.event_key === key; })) {
        const stamp = new Date(Date.now() - 1000).toISOString();
        db.withdrawal_email_log.push({
          id: nextRowId++,
          event_key: key,
          user_id: row.user_id,
          environment: 'PRODUCTION',
          withdrawal_id: id,
          status: 'failed',
          reason: 'enqueued',
          attempts: 0,
          last_attempt_at: stamp,
          next_attempt_at: stamp,
          created_at: stamp,
          updated_at: stamp
        });
      }
    }
    if (crashStep === 'enqueue') { crashStep = null; throw Object.assign(new Error('crash'), { __crash: true }); }

    return json(200, {
      success: true, duplicate: false, withdrawal_id: id, user_id: row.user_id,
      amount: amount, status: 'rejected',
      address: row.address, created_at: row.created_at,
      balance: wallet.live_balance, transaction_id: tx.id
    });
  } catch (error) {
    if (error && error.__crash) {
      // A process death mid-transaction: PostgreSQL discards every write.
      restoreDb(snapshot);
      return json(500, { code: '08006', message: 'connection terminated unexpectedly' });
    }
    throw error;
  }
}

globalThis.fetch = async function fakeSandboxEmailFetch(input, init) {
  const url = typeof input === 'string' ? input : (input && input.url) || String(input);
  const parsed = new URL(url);
  const method = ((init && init.method) || 'GET').toUpperCase();
  log(method + ' ' + parsed.pathname);

  // Resend: captured to a file, answered per scenario, never sent.
  if (parsed.hostname === 'api.resend.com') {
    if (method === 'POST') {
      capture(init);
      if (resendMode === 'fail') {
        return json(500, { statusCode: 500, name: 'internal_server_error', message: 'provider unavailable' });
      }
      return json(200, { id: 'fake-email-' + Date.now() });
    }
    return json(200, { data: [] });
  }

  if (!/\/rest\/v1\//.test(parsed.pathname)) {
    log('BLOCKED ' + parsed.hostname + parsed.pathname);
    throw new Error('offline sandbox-email harness blocked ' + parsed.hostname);
  }

  const table = parsed.pathname.replace('/rest/v1/', '').replace(/^\//, '');

  if (table === 'rpc/sandbox_request_withdrawal') {
    const body = parseBody(init) || {};
    const userId = Number(body.p_user_id);
    const amount = Math.round(Number(body.p_amount) * 100) / 100;
    const address = String(body.p_address || '');
    const wallet = db.sandbox_wallets.find(function (row) { return Number(row.user_id) === userId; });
    if (!wallet) return json(200, { success: false, error: 'Insufficient balance' });
    if (!(amount > 0)) return json(200, { success: false, error: 'Amount must be greater than 0' });
    if (Number(wallet.balance) < amount) return json(200, { success: false, error: 'Insufficient balance' });
    wallet.balance = Math.round((Number(wallet.balance) - amount) * 100) / 100;
    const row = {
      id: nextWithdrawalId++,
      user_id: userId,
      amount: amount,
      address: address,
      status: 'pending',
      is_simulated: true,
      created_at: new Date(Date.now() - backdateWithdrawalsSeconds * 1000).toISOString()
    };
    db.sandbox_withdrawals.push(row);
    return json(200, { success: true, id: row.id, amount: row.amount, status: 'pending', new_balance: wallet.balance });
  }

  if (table === 'rpc/reject_withdrawal_safe') {
    return rejectWithdrawalSafe(init);
  }

  if (table === 'rpc/complete_withdrawal_safe') {
    return completeWithdrawalSafe(init);
  }

  // ---- migration 068: public withdrawal receipts (mirrors the SQL exactly) ----
  if (table === 'rpc/ensure_withdrawal_receipt') {
    const body = parseBody(init) || {};
    const withdrawalId = Number(body.p_withdrawal_id);
    const token = String(body.p_token || '');
    if (seed.rpcMissing === 'receipts') {
      return json(404, {
        code: 'PGRST202',
        message: 'Could not find the public.ensure_withdrawal_receipt(p_withdrawal_id, p_token) function in the schema cache'
      });
    }
    if (!(withdrawalId > 0)) return json(200, { created: false, reason: 'invalid-withdrawal' });
    if (!/^[A-Za-z0-9_-]{32,64}$/.test(token)) return json(200, { created: false, reason: 'invalid-token' });
    const row = db.withdrawals.find(function (entry) { return Number(entry.id) === withdrawalId; });
    if (!row) return json(200, { created: false, reason: 'not-found' });
    if (String(row.status || '').toLowerCase() !== 'completed') {
      return json(200, { created: false, reason: 'not-completed' });
    }
    const owner = db.users.find(function (entry) { return Number(entry.id) === Number(row.user_id); });
    if (owner && String(owner.environment || 'PRODUCTION').toUpperCase() === 'MARKETING_SANDBOX') {
      return json(200, { created: false, reason: 'sandbox-account' });
    }
    let existing = db.withdrawal_receipts.find(function (entry) {
      return Number(entry.withdrawal_id) === withdrawalId;
    });
    if (existing) {
      return json(200, {
        created: false, token: existing.token, withdrawal_id: withdrawalId,
        revoked: Boolean(existing.revoked_at)
      });
    }
    existing = {
      id: db.withdrawal_receipts.length + 1,
      withdrawal_id: withdrawalId,
      token: token,
      created_at: new Date().toISOString(),
      revoked_at: null
    };
    db.withdrawal_receipts.push(existing);
    return json(200, { created: true, token: token, withdrawal_id: withdrawalId, revoked: false });
  }

  if (table === 'rpc/get_withdrawal_receipt') {
    const body = parseBody(init) || {};
    const token = String(body.p_token || '');
    if (seed.rpcMissing === 'receipts') {
      return json(404, { code: 'PGRST202', message: 'Could not find public.get_withdrawal_receipt in the schema cache' });
    }
    if (!/^[A-Za-z0-9_-]{32,64}$/.test(token)) return json(200, { found: false });
    const receipt = db.withdrawal_receipts.find(function (entry) { return entry.token === token; });
    if (!receipt) return json(200, { found: false });
    const row = db.withdrawals.find(function (entry) {
      return Number(entry.id) === Number(receipt.withdrawal_id);
    });
    if (!row) return json(200, { found: false });
    if (receipt.revoked_at || String(row.status || '').toLowerCase() !== 'completed') {
      return json(200, { found: false });
    }
    return json(200, {
      found: true,
      amount: Number(row.amount),
      currency: 'USDT',
      network: 'TRC20',
      status: 'completed',
      recorded_at: row.created_at
    });
  }

  if (table === 'rpc/revoke_withdrawal_receipt') {
    const body = parseBody(init) || {};
    const withdrawalId = Number(body.p_withdrawal_id);
    const receipt = db.withdrawal_receipts.find(function (entry) {
      return Number(entry.withdrawal_id) === withdrawalId;
    });
    if (!receipt) return json(200, { revoked: false, reason: 'not-found' });
    if (receipt.revoked_at) return json(200, { revoked: true, already_revoked: true });
    receipt.revoked_at = new Date().toISOString();
    return json(200, { revoked: true, already_revoked: false });
  }

  if (table === 'withdrawal_receipts') {
    if (method === 'GET') return pick(db.withdrawal_receipts, parsed, init);
    if (method === 'PATCH') return applyPatch(db.withdrawal_receipts, parsed, init);
    if (method === 'POST') return insertRow(db.withdrawal_receipts, init);
  }

  if (table === 'users') {
    if (method === 'GET') {
      const select = parsed.searchParams.get('select') || '';
      const decorate = select === 'id, is_admin' ? function (row) { return { id: row.id, is_admin: row.is_admin }; } : null;
      if (!decorate) return pick(db.users, parsed, init);
      const rows = db.users.filter(function (row) { return matches(row, parsed); });
      if (wantsSingle(init)) return rows.length ? json(200, decorate(rows[0])) : noRows();
      return json(200, rows.map(decorate));
    }
    if (method === 'PATCH') return applyPatch(db.users, parsed, init);
    if (method === 'POST') return insertRow(db.users, init);
  }

  if (table === 'revoked_tokens') {
    return json(200, method === 'GET' ? [] : []);
  }

  if (table === 'sandbox_wallets') {
    if (method === 'GET') return pick(db.sandbox_wallets, parsed, init);
    if (method === 'PATCH') return applyPatch(db.sandbox_wallets, parsed, init);
    if (method === 'POST') return insertRow(db.sandbox_wallets, init);
  }

  if (table === 'sandbox_withdrawals') {
    if (method === 'GET') return pick(db.sandbox_withdrawals, parsed, init);
    if (method === 'PATCH') return applyPatch(db.sandbox_withdrawals, parsed, init);
  }

  if (table === 'rpc/sandbox_set_withdrawal_status') {
    const body = parseBody(init) || {};
    const userId = Number(body.p_user_id);
    const withdrawalId = Number(body.p_withdrawal_id);
    const status = String(body.p_status || '');
    if (['pending', 'processing', 'completed', 'rejected'].indexOf(status) === -1) {
      return json(200, { success: false, error: 'Invalid status' });
    }
    const row = db.sandbox_withdrawals.find(function (entry) {
      return Number(entry.id) === withdrawalId && Number(entry.user_id) === userId;
    });
    if (!row) return json(200, { success: false, error: 'Withdrawal not found' });
    // Mirror migration 013 exactly: 'rejected' is terminal and a completed
    // withdrawal cannot be rejected (its simulated funds were already "sent").
    if (row.status === 'rejected' && status !== 'rejected') {
      return json(200, { success: false, error: 'Rejected withdrawals are final' });
    }
    if (status === 'rejected') {
      if (row.status === 'completed') {
        return json(200, { success: false, error: 'Cannot reject a completed withdrawal' });
      }
      if (row.status !== 'rejected') {
        const wallet = db.sandbox_wallets.find(function (entry) { return Number(entry.user_id) === userId; });
        if (wallet) wallet.balance = Math.round((Number(wallet.balance) + Number(row.amount)) * 100) / 100;
        db.sandbox_transactions = db.sandbox_transactions || [];
        db.sandbox_transactions.push({
          user_id: userId, type: 'Withdraw Rejected', amount: Number(row.amount),
          detail: 'SIMULATED MARKETING WITHDRAWAL REJECTED - refund', created_at: new Date().toISOString()
        });
      }
    }
    row.status = status;
    return json(200, { success: true, status: status });
  }

  if (table === 'withdrawals') {
    if (method === 'GET') return pick(db.withdrawals, parsed, init);
    if (method === 'PATCH') return applyPatch(db.withdrawals, parsed, init);
    if (method === 'POST') return insertRow(db.withdrawals, init);
  }

  if (table === 'wallets') {
    if (method === 'GET') return pick(db.wallets, parsed, init);
    if (method === 'POST') return insertRow(db.wallets, init);
    if (method === 'PATCH') {
      if (seed.failWalletWrites === true) {
        return json(500, { code: 'XX000', message: 'simulated wallet write failure' });
      }
      return applyPatch(db.wallets, parsed, init);
    }
  }

  if (table === 'transactions') {
    if (method === 'POST') {
      if (seed.failTransactionWrites === true) {
        return json(500, { code: 'XX000', message: 'simulated ledger write failure' });
      }
      return insertRow(db.transactions, init);
    }
    if (method === 'GET') return pick(db.transactions, parsed, init);
  }

  if (table === 'email_change_requests') {
    if (method === 'POST') return insertRow(db.email_change_requests, init);
    if (method === 'GET') return pick(db.email_change_requests, parsed, init);
    if (method === 'PATCH') return applyPatch(db.email_change_requests, parsed, init);
    if (method === 'DELETE') {
      const before = db.email_change_requests.length;
      db.email_change_requests = db.email_change_requests.filter(function (row) { return !matches(row, parsed); });
      return json(200, new Array(before - db.email_change_requests.length).fill({}));
    }
  }

  if (table === 'withdrawal_email_log') {
    if (emailLogTable === 'missing') {
      return json(404, {
        code: 'PGRST205',
        message: "Could not find the table 'public.withdrawal_email_log' in the schema cache"
      });
    }
    if (method === 'POST') {
      const rows = asArray(parseBody(init));
      for (const row of rows) {
        const exists = db.withdrawal_email_log.some(function (existing) {
          return existing.event_key === row.event_key;
        });
        if (exists) {
          return json(409, {
            code: '23505',
            message: 'duplicate key value violates unique constraint "withdrawal_email_log_event_key_key"',
            details: 'Key (event_key)=(' + row.event_key + ') already exists.'
          });
        }
      }
      const stored = rows.map(function (row, i) {
        const copy = Object.assign({ id: 8000 + db.withdrawal_email_log.length + i, created_at: new Date().toISOString() }, row);
        db.withdrawal_email_log.push(copy);
        return copy;
      });
      return json(201, stored);
    }
    if (method === 'PATCH') return applyPatch(db.withdrawal_email_log, parsed, init);
    if (method === 'GET') return pick(db.withdrawal_email_log, parsed, init);
  }

  // Everything else: an empty result, which is what unrelated boot reads expect.
  return json(200, wantsSingle(init) ? {} : []);
};
