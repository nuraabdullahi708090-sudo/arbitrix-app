/**
 * KYC admin document viewing regression tests.
 *
 * Root cause these tests pin: verification_profiles has two foreign keys to
 * users (user_id and reviewed_by). An embed written as `users:id(...)` is not
 * an alias for the users table - PostgREST resolves `id` as the embedded
 * resource and answers PGRST201 (ambiguous/missing relationship). The admin
 * list and detail endpoints then return 500 and the SPA leaves its initial
 * "Loading..." row in the KYC table forever.
 *
 * PII RULE: no real names, emails, document paths or document content appear
 * here. Only table/column/route names and code shapes are asserted.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const KYC_SERVICE = fs.readFileSync(path.join(ROOT, 'services/KYCService.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const MIGRATION_010 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/010_kyc_rls_security.sql'), 'utf8');
const MIGRATION_017 = fs.readFileSync(
  path.join(ROOT, 'supabase/migrations/017_kyc_privilege_lockdown.sql'), 'utf8');

// -----------------------------------------------
// 1. The admin queries disambiguate the users embed
// -----------------------------------------------
test('KYC admin queries name the user_id FK when embedding users', () => {
  assert.match(KYC_SERVICE,
    /const PROFILE_WITH_USER_SELECT = '\*, users!user_id\(name, email, created_at\)';/);
  assert.strictEqual(
    (KYC_SERVICE.match(/\.select\(PROFILE_WITH_USER_SELECT\)/g) || []).length,
    3,
    'pending list, search list and verification details must all use the hinted select');
});

test('KYCService no longer uses the invalid users:id embed', () => {
  assert.ok(!KYC_SERVICE.includes('users:id('),
    'users:id(...) embeds the resource "id"; PostgREST returns PGRST201');
});

test('the FK hint matches a real relationship in the KYC migration', () => {
  assert.match(
    fs.readFileSync(path.join(ROOT, 'supabase/migrations/003_kyc_verification.sql'), 'utf8'),
    /user_id BIGINT NOT NULL UNIQUE REFERENCES public\.users\(id\)/);
  assert.match(
    fs.readFileSync(path.join(ROOT, 'supabase/migrations/003_kyc_verification.sql'), 'utf8'),
    /reviewed_by BIGINT REFERENCES public\.users\(id\)/);
});

// -----------------------------------------------
// 2. Admin KYC routes stay admin-only and metadata-only
// -----------------------------------------------
test('admin KYC list, detail and document routes are auth + admin gated', () => {
  for (const route of [
    "app.get('/api/admin/kyc/verifications'",
    "app.get('/api/admin/kyc/verification/:id'",
    "app.get('/api/admin/kyc/document/:documentId'",
    "app.post('/api/admin/kyc/verification/:id/approve'",
    "app.post('/api/admin/kyc/verification/:id/reject'",
    "app.post('/api/admin/kyc/verification/:id/resubmission'",
  ]) {
    const start = SERVER.indexOf(route);
    assert.ok(start !== -1, 'route missing: ' + route);
    const declaration = SERVER.slice(start, SERVER.indexOf('{', start));
    assert.match(declaration, /authMiddleware,\s*adminMiddleware/,
      'route must require authMiddleware and adminMiddleware: ' + route);
  }
});

test('admin document route returns a short-lived signed URL, never file bytes', () => {
  const start = SERVER.indexOf("app.get('/api/admin/kyc/document/:documentId'");
  const end = SERVER.indexOf('});', start);
  const route = SERVER.slice(start, end);
  assert.match(route, /kycService\.getDocument\(null,\s*documentId,\s*true\)/,
    'admin bypass must be explicit');
  assert.match(route, /signedUrl:\s*document\.signed_url/);
  assert.match(route, /signedUrlExpiresIn:\s*document\.signed_url_expires_in/);
  assert.ok(!/res\.send\(.*buffer|base64/i.test(route),
    'the endpoint must not stream or inline the document');
});

test('KYCService signs private-bucket URLs with a bounded expiry', () => {
  assert.match(KYC_SERVICE, /SIGNED_URL_EXPIRY_SECONDS:\s*300/);
  assert.match(KYC_SERVICE, /\.createSignedUrl\(data\.storage_path,\s*CONFIG\.SIGNED_URL_EXPIRY_SECONDS\)/);
  assert.match(KYC_SERVICE, /STORAGE_BUCKET:\s*'kyc-documents'/);
  assert.match(KYC_SERVICE, /if \(!data\.is_active\)/,
    'soft-deleted documents must not be signed');
});

// -----------------------------------------------
// 3. The SPA surfaces list/detail/document failures
// -----------------------------------------------
test('the KYC table never stays on the initial Loading row after a failure', () => {
  const start = INDEX_HTML.indexOf('async function loadKYCVerifications()');
  const end = INDEX_HTML.indexOf('function renderKYCVerifications(', start);
  const fn = INDEX_HTML.slice(start, end);
  assert.match(fn, /if \(res\.ok\)/);
  assert.match(fn, /else \{\s*renderKYCListError\(\);/);
  assert.match(fn, /catch \(e\) \{[\s\S]*renderKYCListError\(\);/);
  assert.match(INDEX_HTML,
    /function renderKYCListError\(\) \{[\s\S]*kycTableBody[\s\S]*admin\.kyc\.loadDetailsFailed/);
});

test('review details and document viewer reject non-OK responses', () => {
  const details = INDEX_HTML.indexOf('async function loadKYCDetails(');
  assert.match(INDEX_HTML.slice(details, details + 800), /if \(!res\.ok\) throw new Error/);

  const viewer = INDEX_HTML.indexOf('function viewKYCDocument(');
  assert.match(INDEX_HTML.slice(viewer, viewer + 700), /if \(!res\.ok\) throw new Error/);
});

test('the KYC list error state reuses an existing localized key', () => {
  assert.match(INDEX_HTML, /'admin\.kyc\.loadDetailsFailed':\s*'[^']+'/,
    'the error row must resolve to a real translation');
});

// -----------------------------------------------
// 4. The bucket stays private and service-role-only
// -----------------------------------------------
test('kyc-documents bucket remains private', () => {
  const bucketSql = fs.readFileSync(
    path.join(ROOT, 'supabase/migrations/003_kyc_verification.sql'), 'utf8');
  assert.match(bucketSql,
    /VALUES \('kyc-documents', 'kyc-documents', false,/);
  assert.match(MIGRATION_010, /ON CONFLICT \(id\) DO UPDATE SET\s*public = false/);
  assert.ok(!/DO UPDATE SET[\s\S]{0,120}public = true/i.test(MIGRATION_010),
    'the idempotent update must keep the KYC bucket private');
  assert.ok(!/INSERT INTO storage\.buckets[\s\S]{0,160}public = true/i.test(MIGRATION_010));
  assert.match(MIGRATION_010, /CREATE POLICY svc_kyc_manage ON storage\.objects FOR ALL TO service_role/);
  assert.ok(!/CREATE POLICY[^;]*ON storage\.objects[^;]*TO (anon|authenticated)/i.test(MIGRATION_010));
});

test('KYC table privileges stay with service_role only', () => {
  for (const table of ['verification_profiles', 'verification_documents',
    'verification_history', 'admin_review_history']) {
    assert.match(MIGRATION_017,
      new RegExp(`REVOKE ALL ON public\\.${table}\\s+FROM anon;`));
    assert.match(MIGRATION_017,
      new RegExp(`GRANT SELECT, INSERT, UPDATE, DELETE ON public\\.${table}\\s+TO service_role;`));
  }
});
