'use strict';

/**
 * Offline Supabase + Resend substitute for the KYC resubmission tests.
 *
 * The REAL server is booted; only the network is replaced (this file is loaded
 * with NODE_OPTIONS=--require, so it patches globalThis.fetch inside the child).
 * No database, no mailer and no production traffic is involved.
 *
 * State comes from KYC_SCENARIO_FILE (read once at spawn):
 *   {
 *     users:    [{ id, name, email, is_admin, environment }],
 *     profiles: [{ id, user_id, status, rejection_reason, created_at, ... }],
 *     documents:[{ id, user_id, verification_id, document_type, is_active, ... }],
 *     history:  [{ id, user_id, previous_status, new_status, rejection_reason, ... }]
 *   }
 *
 * Writes are kept in memory for the life of the child, so a test can drive the
 * whole flow (admin requests a resubmission -> the customer reads the status ->
 * the customer resubmits) through real HTTP.
 *
 * Resend is only stubbed when KYC_FAKE_EMAIL_FILE is set: a POST to
 * /emails is appended to that file as one JSON line, so the test can assert the
 * exact subject/HTML the customer would have received. Every other host is
 * blocked rather than silently reached.
 */

const fs = require('fs');

const SCENARIO_FILE = process.env.KYC_SCENARIO_FILE || '';
const EMAIL_FILE = process.env.KYC_FAKE_EMAIL_FILE || '';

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
  profiles: Array.isArray(seed.profiles) ? seed.profiles.slice() : [],
  documents: Array.isArray(seed.documents) ? seed.documents.slice() : [],
  history: Array.isArray(seed.history) ? seed.history.slice() : []
};

// Private KYC bucket contents for the download tests:
//   storage: { "<bucket>/<path>": { base64, contentType } }
// Anything not listed answers 404, exactly like a missing object.
const storage = seed.storage && typeof seed.storage === 'object' ? seed.storage : {};
let nextId = 9000;

function log(line) {
  process.stderr.write('[fake-supabase-kyc] ' + line + '\n');
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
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
    const parsed = JSON.parse((init && init.body) || 'null');
    return parsed;
  } catch (e) {
    return null;
  }
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  return [value];
}

/** Apply PostgREST `col=eq.value` style filters found in the query string. */
function matches(row, parsed) {
  for (const [key, raw] of parsed.searchParams.entries()) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key)) continue;
    if (!raw.startsWith('eq.')) continue;
    const wanted = raw.slice(3);
    const actual = row[key];
    if (String(actual) === String(wanted)) continue;
    if (wanted === 'true' && actual === true) continue;
    if (wanted === 'false' && actual === false) continue;
    return false;
  }
  return true;
}

function compareValues(left, right) {
  if (left === right) return 0;
  if (left === null || left === undefined) return -1;
  if (right === null || right === undefined) return 1;
  return left < right ? -1 : 1;
}

/** Apply PostgREST `order=column.desc` so reads mirror production queries. */
function ordered(rows, parsed) {
  const order = parsed.searchParams.get('order');
  if (!order) return rows;
  const parts = order.split('.');
  const column = parts[0];
  const descending = parts[1] === 'desc';
  return rows.slice().sort(function (a, b) {
    const result = compareValues(a[column], b[column]);
    return descending ? -result : result;
  });
}

function pick(list, parsed, init, decorate) {
  const rows = ordered(list.filter(function (row) { return matches(row, parsed); }), parsed)
    .map(function (row) { return decorate ? decorate(row) : row; });
  if (wantsSingle(init)) return rows.length ? json(200, rows[0]) : noRows();
  return json(200, rows);
}

function withUser(row) {
  const user = db.users.find(function (u) { return Number(u.id) === Number(row.user_id); });
  return Object.assign({}, row, {
    users: user ? { name: user.name, email: user.email, created_at: user.created_at } : null
  });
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

function insertRow(list, init, extra) {
  const body = parseBody(init);
  const rows = asArray(body).map(function (row) {
    const stored = Object.assign({ id: nextId++ }, row, extra || {});
    list.push(stored);
    return stored;
  });
  return json(201, wantsSingle(init) ? (rows[0] || null) : rows);
}

globalThis.fetch = async function fakeKycFetch(input, init) {
  const url = typeof input === 'string' ? input : (input && input.url) || String(input);
  const parsed = new URL(url);
  const method = ((init && init.method) || 'GET').toUpperCase();
  log(method + ' ' + parsed.pathname + (parsed.search || ''));

  // Resend (transactional email): captured to a file, never sent.
  if (parsed.hostname === 'api.resend.com') {
    if (method === 'POST' && EMAIL_FILE) {
      const body = parseBody(init) || {};
      fs.appendFileSync(EMAIL_FILE, JSON.stringify({
        to: body.to || null,
        subject: body.subject || null,
        html: body.html || null
      }) + '\n');
    }
    return json(200, { id: 'fake-email-' + Date.now() });
  }

  // Supabase Storage (private KYC bucket): only the two calls the app makes.
  if (parsed.pathname.indexOf('/storage/v1/') === 0) {
    const rest = parsed.pathname.slice('/storage/v1/'.length);
    log('STORAGE ' + method + ' ' + rest);

    if (rest.indexOf('object/sign/') === 0) {
      const key = rest.slice('object/sign/'.length).split('?')[0];
      if (!storage[key]) {
        return json(404, { statusCode: '404', error: 'not_found', message: 'Object not found' });
      }
      return json(200, { signedURL: '/object/sign/' + key + '?token=fake-signed-token' });
    }

    if (rest.indexOf('object/') === 0 && method === 'GET') {
      const key = rest.slice('object/'.length).split('?')[0];
      const entry = storage[key];
      if (!entry) {
        return json(404, { statusCode: '404', error: 'not_found', message: 'Object not found' });
      }
      return new Response(Buffer.from(String(entry.base64 || ''), 'base64'), {
        status: 200,
        headers: { 'content-type': entry.contentType || 'application/octet-stream' }
      });
    }

    return json(400, { error: 'unsupported-storage-call' });
  }

  if (!/\/rest\/v1\//.test(parsed.pathname)) {
    log('BLOCKED ' + parsed.hostname + parsed.pathname);
    throw new Error('offline KYC harness blocked ' + parsed.hostname);
  }

  const table = parsed.pathname.replace('/rest/v1/', '').replace(/^\//, '');

  if (table === 'verification_profiles') {
    if (method === 'GET') {
      const select = parsed.searchParams.get('select') || '';
      const decorate = select.indexOf('users!user_id') !== -1 ? withUser : null;
      return pick(db.profiles, parsed, init, decorate);
    }
    if (method === 'PATCH') return applyPatch(db.profiles, parsed, init);
    if (method === 'POST') return insertRow(db.profiles, init);
  }

  if (table === 'verification_documents') {
    if (method === 'GET') return pick(db.documents, parsed, init);
    if (method === 'POST') return insertRow(db.documents, init);
    if (method === 'DELETE') {
      const before = db.documents.length;
      db.documents = db.documents.filter(function (row) { return !matches(row, parsed); });
      return json(200, new Array(before - db.documents.length).fill({}));
    }
  }

  if (table === 'verification_history') {
    if (method === 'GET') return pick(db.history, parsed, init);
    if (method === 'POST') return insertRow(db.history, init);
  }

  if (table === 'admin_review_history') {
    if (method === 'POST') return insertRow([], init);
    return json(200, []);
  }

  if (table === 'users') {
    if (method === 'GET') {
      const select = parsed.searchParams.get('select') || '';
      const decorate = select.indexOf('id, is_admin') !== -1 || select === 'id, is_admin'
        ? function (row) { return { id: row.id, is_admin: row.is_admin }; }
        : null;
      return pick(db.users, parsed, init, decorate);
    }
    if (method === 'PATCH') return applyPatch(db.users, parsed, init);
    if (method === 'POST') return insertRow(db.users, init);
  }

  if (table === 'revoked_tokens') {
    return json(200, method === 'GET' ? [] : []);
  }

  // Everything else: an empty result, which is what unrelated boot reads expect.
  return json(200, wantsSingle(init) ? {} : []);
};
