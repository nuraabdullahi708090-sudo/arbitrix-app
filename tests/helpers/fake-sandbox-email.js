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
  wallets: Array.isArray(seed.wallets) ? seed.wallets.slice() : [],
  transactions: [],
  email_change_requests: Array.isArray(seed.email_change_requests) ? seed.email_change_requests.slice() : []
};
// Fixture knob: age a newly created sandbox withdrawal so the lazy lifecycle
// (pending -> processing -> completed) advances on the next read without a wait.
const backdateWithdrawalsSeconds = Math.max(0, Number(seed.backdateWithdrawalsSeconds) || 0);
const resendMode = seed.resend === 'fail' ? 'fail' : 'ok';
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
