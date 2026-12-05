/**
 * KYC resubmission reason regression tests.
 *
 * The admin resubmission action used to clear verification_profiles
 * .rejection_reason because only the REJECTED action persisted the reason. The
 * history tables kept it, but the user status endpoint and the Verification
 * Center both read the profile column, so the reviewer's reason disappeared.
 *
 * These tests use an in-memory Supabase-shaped fake for the service because the
 * suite runs without a database. No names, emails, documents, signed URLs or
 * real KYC records appear here.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { KYCService, resolveReviewReason, VERIFICATION_STATUS, REVIEW_ACTIONS } =
  require('../services/KYCService');

const ROOT = path.join(__dirname, '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const KYC_SERVICE_SRC = fs.readFileSync(path.join(ROOT, 'services/KYCService.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

/* ------------------------------------------------------------------ *
 * In-memory Supabase query fake
 * ------------------------------------------------------------------ */

class FakeQuery {
  constructor(db, table) {
    this.db = db;
    this.table = table;
    this.filters = [];
    this.mode = 'select';
    this.payload = null;
    this.returning = false;
    this.singleMode = false;
    this.countMode = false;
    this.orderBy = null;
  }

  select(_columns, options = {}) {
    if (options.count) this.countMode = true;
    if (this.mode === 'insert' || this.mode === 'update') this.returning = true;
    else this.mode = 'select';
    return this;
  }

  insert(payload) {
    this.mode = 'insert';
    this.payload = payload;
    return this;
  }

  update(payload) {
    this.mode = 'update';
    this.payload = payload;
    return this;
  }

  eq(column, value) {
    this.filters.push([column, value]);
    return this;
  }

  order(column, options = {}) {
    this.orderBy = [column, options.ascending !== false];
    return this;
  }

  single() {
    this.singleMode = true;
    return this;
  }

  then(resolve, reject) {
    return Promise.resolve().then(() => this.execute()).then(resolve, reject);
  }

  matches(row) {
    return this.filters.every(([column, value]) => String(row[column]) === String(value));
  }

  execute() {
    const rows = this.db.tables[this.table] || [];
    if (this.mode === 'insert') {
      const inserted = Array.isArray(this.payload) ? this.payload : [this.payload];
      inserted.forEach((row) => rows.push({ ...row }));
      this.db.inserts.push({ table: this.table, payload: this.payload });
      return { data: this.singleMode ? inserted[0] : inserted, error: null };
    }

    if (this.mode === 'update') {
      const matched = rows.filter((row) => this.matches(row));
      matched.forEach((row) => Object.assign(row, this.payload));
      this.db.updates.push({
        table: this.table,
        payload: this.payload,
        filters: this.filters.map(([column, value]) => [column, value])
      });
      if (this.returning || this.singleMode) {
        return { data: matched[0] || null, error: matched.length ? null : { code: 'PGRST116' } };
      }
      return { data: null, error: null };
    }

    let matched = rows.filter((row) => this.matches(row));
    if (this.orderBy) {
      const [column, ascending] = this.orderBy;
      matched = [...matched].sort((a, b) => {
        if (a[column] === b[column]) return 0;
        return (a[column] < b[column] ? -1 : 1) * (ascending ? 1 : -1);
      });
    }
    if (this.countMode) return { count: matched.length, error: null };
    if (this.singleMode) {
      return matched.length
        ? { data: { ...matched[0] }, error: null }
        : { data: null, error: { code: 'PGRST116' } };
    }
    return { data: matched.map((row) => ({ ...row })), error: null };
  }
}

class FakeSupabase {
  constructor({ profiles = [], history = [], adminHistory = [] } = {}) {
    this.tables = {
      verification_profiles: profiles.map((row) => ({ ...row })),
      verification_history: history.map((row) => ({ ...row })),
      admin_review_history: adminHistory.map((row) => ({ ...row }))
    };
    this.updates = [];
    this.inserts = [];
  }

  from(table) {
    if (!this.tables[table]) this.tables[table] = [];
    return new FakeQuery(this, table);
  }
}

const PROFILE_ID = 101;
const USER_ID = 7;
const OTHER_USER_ID = 8;
const ADMIN_ID = 900;

function pendingProfile(overrides = {}) {
  return {
    id: PROFILE_ID,
    user_id: USER_ID,
    status: VERIFICATION_STATUS.PENDING_REVIEW,
    rejection_reason: null,
    ...overrides
  };
}

/* ------------------------------------------------------------------ *
 * 1. Persistence
 * ------------------------------------------------------------------ */

test('admin resubmission persists the exact reason on the profile', async () => {
  const reason = 'The ID photo is blurry and the expiry date is unreadable.';
  const db = new FakeSupabase({ profiles: [pendingProfile()] });
  const service = new KYCService(db);

  const updated = await service.adminReview(
    ADMIN_ID, PROFILE_ID, REVIEW_ACTIONS.REQUESTED_RESUBMISSION, reason, '127.0.0.1', 'test-agent');

  assert.strictEqual(updated.status, VERIFICATION_STATUS.RESUBMISSION_REQUIRED);
  assert.strictEqual(updated.rejection_reason, reason);
  assert.strictEqual(db.tables.verification_profiles[0].rejection_reason, reason);
  assert.strictEqual(db.tables.verification_history[0].rejection_reason, reason);
  assert.strictEqual(db.tables.admin_review_history[0].reason, reason);
  assert.strictEqual(db.tables.admin_review_history[0].notes, reason);
});

test('rejected reviews still persist their reason', async () => {
  const reason = 'The selfie does not show the submitted identity document.';
  const db = new FakeSupabase({ profiles: [pendingProfile()] });
  const service = new KYCService(db);

  const updated = await service.adminReview(
    ADMIN_ID, PROFILE_ID, REVIEW_ACTIONS.REJECTED, reason, null, null);

  assert.strictEqual(updated.status, VERIFICATION_STATUS.REJECTED);
  assert.strictEqual(updated.rejection_reason, reason);
});

test('approved reviews keep the existing status and clear the review reason', async () => {
  const db = new FakeSupabase({
    profiles: [pendingProfile({ rejection_reason: 'stale reason' })]
  });
  const service = new KYCService(db);

  const updated = await service.adminReview(
    ADMIN_ID, PROFILE_ID, REVIEW_ACTIONS.APPROVED, '', null, null);

  assert.strictEqual(updated.status, VERIFICATION_STATUS.APPROVED);
  assert.strictEqual(updated.rejection_reason, null);
});

test('the profile must still be pending review before an admin action', async () => {
  const db = new FakeSupabase({
    profiles: [pendingProfile({ status: VERIFICATION_STATUS.APPROVED })]
  });
  const service = new KYCService(db);

  await assert.rejects(
    () => service.adminReview(ADMIN_ID, PROFILE_ID, REVIEW_ACTIONS.REJECTED, 'reason', null, null),
    /not pending review/);
});

/* ------------------------------------------------------------------ *
 * 2. User status API resolution and owner isolation
 * ------------------------------------------------------------------ */

test('the user status reason resolver returns the profile reason for rejected and resubmission', () => {
  assert.strictEqual(
    resolveReviewReason({ status: 'resubmission_required', rejection_reason: 'Retake the selfie' }),
    'Retake the selfie');
  assert.strictEqual(
    resolveReviewReason({ status: 'rejected', rejection_reason: 'Document expired' }),
    'Document expired');
});

test('legacy resubmission rows fall back to the matching history reason', () => {
  const profile = { status: 'resubmission_required', rejection_reason: null };
  const history = [
    { new_status: 'resubmission_required', rejection_reason: 'Use a clearer photo' },
    { new_status: 'pending_review', rejection_reason: null }
  ];
  assert.strictEqual(resolveReviewReason(profile, history), 'Use a clearer photo');
});

test('the resolver does not reuse an older reason when the latest matching review has none', () => {
  const profile = { status: 'resubmission_required', rejection_reason: null };
  const history = [
    { new_status: 'resubmission_required', rejection_reason: null },
    { new_status: 'resubmission_required', rejection_reason: 'old reason' }
  ];
  assert.strictEqual(resolveReviewReason(profile, history), null);
});

test('the resolver never exposes a review reason for pending or approved profiles', () => {
  const history = [{ new_status: 'resubmission_required', rejection_reason: 'old reason' }];
  assert.strictEqual(resolveReviewReason({ status: 'pending_review', rejection_reason: null }, history), null);
  assert.strictEqual(resolveReviewReason({ status: 'approved', rejection_reason: 'old reason' }, history), null);
  assert.strictEqual(resolveReviewReason(null, history), null);
});

test('history reads are scoped to the authenticated user id', async () => {
  const db = new FakeSupabase({
    profiles: [
      { id: 1, user_id: USER_ID, status: 'resubmission_required', rejection_reason: 'owner reason' },
      { id: 2, user_id: OTHER_USER_ID, status: 'resubmission_required', rejection_reason: 'other reason' }
    ],
    history: [
      { user_id: USER_ID, new_status: 'resubmission_required', rejection_reason: 'owner reason', created_at: '2026-01-01' },
      { user_id: OTHER_USER_ID, new_status: 'resubmission_required', rejection_reason: 'other reason', created_at: '2026-01-02' }
    ]
  });
  const service = new KYCService(db);

  const profile = await service.getVerificationProfile(USER_ID);
  const history = await service.getVerificationHistory(USER_ID);

  assert.strictEqual(profile.user_id, USER_ID);
  assert.deepStrictEqual(history.map((row) => row.user_id), [USER_ID]);
  assert.strictEqual(resolveReviewReason(profile, history), 'owner reason');
});

test('the user KYC status route uses the authenticated id and resolved reason', () => {
  const start = SERVER.indexOf("app.get('/api/kyc/status'");
  const end = SERVER.indexOf('// Save/update personal information', start);
  assert.ok(start !== -1 && end > start, 'status route must exist');
  const route = SERVER.slice(start, end);

  assert.match(route, /const userId = req\.user\.id;/);
  assert.match(route, /resolveReviewReason\(profile, history\)/);
  assert.match(route, /rejectionReason,/);
  assert.ok(!/req\.body\.userId|req\.query\.userId/.test(route),
    'the reason must not be selectable by another user id');
});

/* ------------------------------------------------------------------ *
 * 3. Verification Center
 * ------------------------------------------------------------------ */

test('the Verification Center renders the resubmission reason with existing translations', () => {
  const start = INDEX_HTML.indexOf('function populateVerificationUI()');
  const end = INDEX_HTML.indexOf('// Checklist - Using Verification Levels', start);
  assert.ok(start !== -1 && end > start, 'populateVerificationUI must exist');
  const block = INDEX_HTML.slice(start, end);

  assert.match(block, /profile\.status === 'resubmission_required' && profile\.rejectionReason/);
  assert.match(block, /escapeHtml\(profile\.rejectionReason\)/);
  assert.match(block, /t\('admin\.kyc\.reason'\)/);
  assert.match(block, /t\('kyc\.subtitle\.resubmission'\)/);
  assert.match(INDEX_HTML, /'admin\.kyc\.reason':\s*'[^']+'/,
    'the reason label must resolve to a real translation');
});

test('the rejected flow still renders its reason and is escaped too', () => {
  const start = INDEX_HTML.indexOf('function populateVerificationUI()');
  const end = INDEX_HTML.indexOf('// Checklist - Using Verification Levels', start);
  const block = INDEX_HTML.slice(start, end);
  assert.match(block, /profile\.status === 'rejected' && profile\.rejectionReason/);
  assert.match(block, /escapeHtml\(profile\.rejectionReason\)/);
});

test('a resubmission_required profile remains editable and resubmittable', () => {
  assert.match(INDEX_HTML,
    /const canEdit = !profile \|\| \['not_started', 'rejected', 'resubmission_required'\]\.includes\(profile\.status\);/);

  const uploadStart = KYC_SERVICE_SRC.indexOf('async uploadDocument(userId, documentType, file)');
  const uploadEnd = KYC_SERVICE_SRC.indexOf('async deleteDocument(', uploadStart);
  const uploadBlock = KYC_SERVICE_SRC.slice(uploadStart, uploadEnd);
  assert.match(uploadBlock, /profile\.status === VERIFICATION_STATUS\.PENDING_REVIEW/);
  assert.ok(!/RESUBMISSION_REQUIRED/.test(uploadBlock),
    'resubmission_required must not be blocked from uploading replacement documents');
});

test('submitting a resubmission moves the profile back to pending and clears the old reason', async () => {
  const db = new FakeSupabase({
    profiles: [pendingProfile({
      status: VERIFICATION_STATUS.RESUBMISSION_REQUIRED,
      rejection_reason: 'The address document is cut off.'
    })]
  });
  const service = new KYCService(db);
  service.checkDocumentCompletion = async () => ({
    complete: true,
    requiredCount: 2,
    documentCount: 2,
    hasSelfie: true,
    hasIdentity: true
  });

  const updated = await service.submitForReview(USER_ID);

  assert.strictEqual(updated.status, VERIFICATION_STATUS.PENDING_REVIEW);
  assert.strictEqual(updated.rejection_reason, null);
  assert.strictEqual(db.tables.verification_history[0].new_status, VERIFICATION_STATUS.PENDING_REVIEW);
});

/* ------------------------------------------------------------------ *
 * 4. Email reason and HTML escaping
 * ------------------------------------------------------------------ */

function extractFunction(name) {
  const start = SERVER.indexOf('function ' + name + '(');
  assert.ok(start !== -1, 'missing function: ' + name);
  const end = SERVER.indexOf('\n}', start);
  assert.ok(end > start, 'unterminated function: ' + name);
  return SERVER.slice(start, end + 2);
}

test('escapeEmailHtml neutralizes markup and quote characters', () => {
  const escapeEmailHtml = new Function('return (' + extractFunction('escapeEmailHtml') + ')')();
  assert.strictEqual(
    escapeEmailHtml('<img src=x onerror="alert(\'x\')"> & more'),
    '&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt; &amp; more');
});

test('the resubmission email contains the same escaped reason', () => {
  const routeStart = SERVER.indexOf("app.post('/api/admin/kyc/verification/:id/resubmission'");
  const routeEnd = SERVER.indexOf('// Get KYC statistics', routeStart);
  assert.ok(routeStart !== -1 && routeEnd > routeStart, 'resubmission route must exist');
  const route = SERVER.slice(routeStart, routeEnd);

  assert.match(route, /kycService\.adminReview\(adminId, id, 'requested_resubmission', reason,/);
  assert.match(route, /\$\{escapeEmailHtml\(reason\)\}/);

  const htmlStart = route.indexOf('html: `');
  const htmlEnd = route.indexOf('`', htmlStart + 'html: `'.length);
  assert.ok(htmlStart !== -1 && htmlEnd > htmlStart, 'resubmission email template must exist');
  const template = route.slice(htmlStart + 'html: `'.length, htmlEnd);
  const escapeEmailHtml = new Function('return (' + extractFunction('escapeEmailHtml') + ')')();
  const renderEmail = new Function(
    'reason', 'user', 'BRAND', 'escapeEmailHtml',
    'return `' + template + '`;');

  const reason = 'The photo is blurry and the ID number is cut off.';
  const rendered = renderEmail(reason, { name: 'Test User' }, { name: 'Kalderix' }, escapeEmailHtml);
  assert.ok(rendered.includes(reason), 'the exact admin reason must be present');
  assert.ok(rendered.includes(escapeEmailHtml(reason)));

  const hostile = '<img src=x onerror="alert(1)">';
  const hostileEmail = renderEmail(hostile, { name: 'Test User' }, { name: 'Kalderix' }, escapeEmailHtml);
  assert.ok(!hostileEmail.includes(hostile), 'raw markup must not be interpolated');
  assert.ok(hostileEmail.includes(escapeEmailHtml(hostile)));
});
