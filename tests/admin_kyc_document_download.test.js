'use strict';

/**
 * Admin KYC document download.
 *
 * The REAL server is booted; only the network is replaced by
 * tests/helpers/fake-supabase-kyc.js (loaded with NODE_OPTIONS=--require), so
 * every assertion runs against the shipped route, service and helpers. The
 * fixtures are invented bytes; no production document is involved.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');
const PRELOAD = path.join(__dirname, 'helpers', 'fake-supabase-kyc.js');
const SCENARIO_FILE = path.join(os.tmpdir(), 'kx-kyc-download-scenario.json');
const JWT_SECRET = 'kyc-download-test-secret';

// Invented document bytes. Signatures are real enough to be recognisable, the
// payload is a fixture marker so a byte comparison is meaningful.
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('kalderix-test-identity-document-fixture')
]);
const JPG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('kalderix-test-selfie-fixture')
]);

const CUSTOMER_ID = 54;
const OTHER_CUSTOMER_ID = 77;
const ADMIN_ID = 1;

function writeScenario() {
  fs.writeFileSync(SCENARIO_FILE, JSON.stringify({
    users: [
      { id: ADMIN_ID, name: 'Admin Person', email: 'admin@example.test', is_admin: 1, environment: 'PRODUCTION' },
      { id: CUSTOMER_ID, name: 'Ada Customer', email: 'ada@example.test', is_admin: 0, environment: 'PRODUCTION' },
      { id: OTHER_CUSTOMER_ID, name: 'Other Customer', email: 'other@example.test', is_admin: 0, environment: 'PRODUCTION' }
    ],
    profiles: [
      { id: 300, user_id: CUSTOMER_ID, status: 'pending_review', full_legal_name: 'Ada Customer', country: 'NL', created_at: '2026-12-01T10:00:00.000Z' },
      { id: 301, user_id: OTHER_CUSTOMER_ID, status: 'pending_review', full_legal_name: 'Other Customer', country: 'NL', created_at: '2026-12-01T10:05:00.000Z' }
    ],
    documents: [
      {
        id: 900, user_id: CUSTOMER_ID, verification_id: 300,
        document_type: 'passport', original_filename: 'Passport Scan.PNG',
        mime_type: 'image/png', storage_path: '54/abc123.png',
        is_active: true, file_size: PNG_BYTES.length
      },
      {
        id: 901, user_id: CUSTOMER_ID, verification_id: 300,
        document_type: 'selfie_with_id',
        original_filename: '../../etc/passwd"\r\nX-Injected: 1.jpg',
        mime_type: 'image/jpeg', storage_path: '54/def456.jpg',
        is_active: true, file_size: JPG_BYTES.length
      },
      {
        id: 902, user_id: CUSTOMER_ID, verification_id: 300,
        document_type: 'utility_bill', original_filename: 'bill.png',
        mime_type: 'image/png', storage_path: '54/ghi789.png',
        is_active: true, file_size: 12
      },
      {
        id: 903, user_id: OTHER_CUSTOMER_ID, verification_id: 301,
        document_type: 'passport', original_filename: 'other-passport.png',
        mime_type: 'image/png', storage_path: '77/other.png',
        is_active: true, file_size: 12
      },
      {
        id: 904, user_id: CUSTOMER_ID, verification_id: 300,
        document_type: 'national_id_front', original_filename: 'id.png',
        mime_type: 'image/png', storage_path: '../../secrets.txt',
        is_active: true, file_size: 12
      },
      {
        id: 905, user_id: CUSTOMER_ID, verification_id: 300,
        document_type: 'drivers_license_front', original_filename: 'licence.png',
        mime_type: 'image/png', storage_path: '54/removed.png',
        is_active: false, file_size: 12
      },
      {
        id: 906, user_id: CUSTOMER_ID, verification_id: 300,
        document_type: 'national_id_front', original_filename: 'scan.bmp',
        mime_type: 'image/bmp', storage_path: '54/scan.bmp',
        is_active: true, file_size: 12
      }
    ],
    history: [],
    storage: {
      'kyc-documents/54/abc123.png': { base64: PNG_BYTES.toString('base64'), contentType: 'image/png' },
      'kyc-documents/54/def456.jpg': { base64: JPG_BYTES.toString('base64'), contentType: 'image/jpeg' },
      'kyc-documents/77/other.png': { base64: PNG_BYTES.toString('base64'), contentType: 'image/png' }
    }
  }, null, 2));
}

function tokenFor(user) {
  return jwt.sign(
    { id: user.id, email: user.email, name: user.name, isAdmin: user.is_admin === 1, environment: user.environment },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
}

function freePort() {
  return new Promise(function (resolve) {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', function () {
      const port = server.address().port;
      server.close(function () { resolve(port); });
    });
  });
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

let child = null;
let base = '';
let output = '';

async function waitForHealth(timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 25000);
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error('server exited early with code ' + child.exitCode + '\n' + output);
    }
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return;
    } catch (e) { /* not listening yet */ }
    await sleep(120);
  }
  throw new Error('server did not become healthy\n' + output);
}

async function get(route, token) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(base + route, { headers: headers });
  const buffer = Buffer.from(await res.arrayBuffer());
  const text = buffer.toString('utf8');
  let json = null;
  try { json = JSON.parse(text); } catch (e) { json = null; }
  return { status: res.status, headers: res.headers, buffer: buffer, text: text, json: json };
}

/** Count storage object GETs the child performed for a given key. */
function storageGets(needle) {
  return output.split('\n').filter(function (line) {
    return line.indexOf('STORAGE GET object/' + needle) !== -1;
  }).length;
}

test.before(async function () {
  writeScenario();
  const port = await freePort();
  base = 'http://127.0.0.1:' + port;

  child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      NODE_ENV: 'test',
      PORT: String(port),
      JWT_SECRET: JWT_SECRET,
      BASE_URL: base,
      SUPABASE_URL: 'http://127.0.0.1:1',
      SUPABASE_ANON_KEY: 'kyc-download-anon',
      SUPABASE_SERVICE_KEY: 'kyc-download-service',
      RESEND_API_KEY: '',
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_SUPPORT_CHAT_ID: '',
      TELEGRAM_ADMIN_IDS: '',
      PAYHIP_ENABLED: 'false',
      KYC_SCENARIO_FILE: SCENARIO_FILE,
      NODE_OPTIONS: '--require ' + JSON.stringify(PRELOAD)
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', function (d) { output += d.toString(); });
  child.stderr.on('data', function (d) { output += d.toString(); });

  await waitForHealth();
});

test.after(async function () {
  if (child && child.exitCode === null) {
    try { child.kill('SIGTERM'); } catch (e) { /* already gone */ }
    await Promise.race([once(child, 'exit'), sleep(3000)]);
  }
  try { fs.unlinkSync(SCENARIO_FILE); } catch (e) { /* optional */ }
});

const adminToken = function () { return tokenFor({ id: ADMIN_ID, email: 'admin@example.test', name: 'Admin Person', is_admin: 1, environment: 'PRODUCTION' }); };
const customerToken = function () { return tokenFor({ id: CUSTOMER_ID, email: 'ada@example.test', name: 'Ada Customer', is_admin: 0, environment: 'PRODUCTION' }); };

const DOWNLOAD = function (verificationId, documentId) {
  return '/api/admin/kyc/verification/' + verificationId + '/documents/' + documentId + '/download';
};

// ===========================================================================
// 1. The happy path
// ===========================================================================
test('1. an authorized admin downloads a document with attachment headers', async function () {
  const res = await get(DOWNLOAD(300, 900), adminToken());
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-type'), 'image/png');
  assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('cache-control'), /no-store/);
  const disposition = res.headers.get('content-disposition');
  assert.ok(disposition, 'Content-Disposition is required');
  assert.match(disposition, /^attachment;/);
  assert.match(disposition, /filename="kyc-passport-passport-scan\.png"/);
  assert.match(disposition, /filename\*=UTF-8''kyc-passport-passport-scan\.png/);
  assert.strictEqual(Number(res.headers.get('content-length')), PNG_BYTES.length);
});

test('2. the downloaded bytes are the stored bytes', async function () {
  const res = await get(DOWNLOAD(300, 900), adminToken());
  assert.ok(res.buffer.equals(PNG_BYTES), 'body must be byte-identical to the fixture');
  assert.strictEqual(res.text.indexOf('signed'), -1, 'no URL or envelope in the body');
});

test('3. the document type drives the filename prefix and the MIME type', async function () {
  const res = await get(DOWNLOAD(300, 901), adminToken());
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-type'), 'image/jpeg');
  assert.ok(res.buffer.equals(JPG_BYTES));
  const disposition = res.headers.get('content-disposition');
  assert.match(disposition, /^attachment; filename="kyc-selfie_with_id-/);
  assert.match(disposition, /\.jpg"/);
});

// ===========================================================================
// 2. Authorization
// ===========================================================================
test('4. an unauthenticated request is rejected', async function () {
  const res = await get(DOWNLOAD(300, 900));
  assert.strictEqual(res.status, 401);
  assert.strictEqual(JSON.parse(res.text).error, 'Unauthorized');
});

test('5. a customer (non-admin) is rejected even for their own document', async function () {
  const res = await get(DOWNLOAD(300, 900), customerToken());
  assert.strictEqual(res.status, 403);
});

test('6. an admin cannot fetch another submission\'s document by changing the id', async function () {
  // Document 903 belongs to verification 301 (another customer).
  const wrongSubmission = await get(DOWNLOAD(301, 903), adminToken());
  assert.strictEqual(wrongSubmission.status, 200, 'the legitimately reviewed submission is downloadable');

  const swappedIntoThisSubmission = await get(DOWNLOAD(300, 903), adminToken());
  assert.strictEqual(swappedIntoThisSubmission.status, 404);
  assert.strictEqual(swappedIntoThisSubmission.json.error, 'Document not found');
});

test('7. a document cannot be downloaded under a different verification submission', async function () {
  const res = await get(DOWNLOAD(301, 900), adminToken());
  assert.strictEqual(res.status, 404);
  assert.strictEqual(storageGets('kyc-documents/54/abc123.png') >= 1, true, 'the fixture is reachable when authorized');
});

// ===========================================================================
// 3. Validation
// ===========================================================================
test('8. an unsupported document type is rejected', async function () {
  const res = await get(DOWNLOAD(300, 902), adminToken());
  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.json.error, 'Unsupported document type');
});

test('9. a missing document answers a safe 404', async function () {
  const res = await get(DOWNLOAD(300, 999), adminToken());
  assert.strictEqual(res.status, 404);
  assert.strictEqual(res.json.error, 'Document not found');
  assert.strictEqual(res.text.indexOf('storage'), -1, 'no storage detail in the response');
});

test('10. an inactive (replaced) document answers 404', async function () {
  const res = await get(DOWNLOAD(300, 905), adminToken());
  assert.strictEqual(res.status, 404);
});

test('11. an unexpected storage path is refused and never read', async function () {
  const before = storageGets('secrets.txt');
  const res = await get(DOWNLOAD(300, 904), adminToken());
  assert.strictEqual(res.status, 404);
  assert.strictEqual(storageGets('secrets.txt'), before, 'storage must not be touched');
});

test('12. an unsupported file extension is refused before storage', async function () {
  const before = storageGets('scan.bmp');
  const res = await get(DOWNLOAD(300, 906), adminToken());
  assert.strictEqual(res.status, 404);
  assert.strictEqual(storageGets('scan.bmp'), before);
});

test('13. non-numeric ids are rejected without a query', async function () {
  for (const pair of [['abc', '900'], ['300', '9.5'], ['300', '99999999999999999999']]) {
    const res = await get(DOWNLOAD(pair[0], pair[1]), adminToken());
    assert.strictEqual(res.status, 400, pair.join('/'));
    assert.strictEqual(res.json.error, 'Invalid document reference');
  }
});

// ===========================================================================
// 4. Filename hardening
// ===========================================================================
test('14. a hostile original filename cannot inject headers or escape the name', async function () {
  const res = await get(DOWNLOAD(300, 901), adminToken());
  assert.strictEqual(res.status, 200);
  const disposition = res.headers.get('content-disposition');
  assert.strictEqual(disposition.indexOf('\n'), -1, 'no LF in the header');
  assert.strictEqual(disposition.indexOf('\r'), -1, 'no CR in the header');
  assert.strictEqual(disposition.indexOf('..'), -1, 'no parent traversal');
  assert.strictEqual(disposition.indexOf('/etc/'), -1, 'no absolute path');

  const match = /filename="([^"]+)"/.exec(disposition);
  assert.ok(match, 'the ASCII filename parameter is present');
  const name = match[1];
  assert.match(name, /^kyc-selfie_with_id-[a-z0-9._-]+\.jpg$/, name);
  assert.strictEqual(/[\r\n":;\\/]/.test(name), false, 'no separators, quotes or control characters');
  assert.strictEqual(disposition.split('\n').length, 1, 'exactly one header line');
});

// ===========================================================================
// 5. Existing behaviour + audit
// ===========================================================================
test('15. the existing admin document VIEW endpoint still works', async function () {
  const res = await get('/api/admin/kyc/document/900', adminToken());
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.type, 'passport');
  assert.ok(res.json.signedUrl, 'the view flow still returns a short-lived signed URL');
  assert.match(res.json.signedUrl, /token=fake-signed-token/);
  assert.strictEqual(res.json.signedUrlExpiresIn > 0, true);
});

test('16. the download is written to the admin audit trail', async function () {
  const before = (output.match(/POST \/rest\/v1\/admin_review_history/g) || []).length;
  const res = await get(DOWNLOAD(300, 900), adminToken());
  assert.strictEqual(res.status, 200);
  const after = (output.match(/POST \/rest\/v1\/admin_review_history/g) || []).length;
  assert.ok(after > before, 'logDocumentAccess must run before the bytes are sent');
});

// ===========================================================================
// 6. Storage privacy and route shape (source pins)
// ===========================================================================
test('17. the KYC bucket stays private and no public URL is ever produced', function () {
  const service = fs.readFileSync(path.join(ROOT, 'services', 'KYCService.js'), 'utf8');
  assert.strictEqual(service.indexOf('getPublicUrl'), -1, 'no public URL for KYC documents');
  assert.match(service, /STORAGE_BUCKET: 'kyc-documents'/);

  const migration = fs.readFileSync(path.join(ROOT, 'supabase', 'migrations', '010_kyc_rls_security.sql'), 'utf8');
  assert.match(migration, /public\s*=\s*false/i, 'the bucket must be re-asserted private');

  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const routeStart = server.indexOf("app.get('/api/admin/kyc/verification/:verificationId/documents/:documentId/download'");
  assert.ok(routeStart !== -1, 'the download route exists');
  const route = server.slice(routeStart, routeStart + 2600);
  assert.match(route, /authMiddleware,\s*adminMiddleware/, 'admin-only');
  assert.strictEqual(route.indexOf('req.query'), -1, 'no path/type comes from the query string');
  assert.strictEqual(route.indexOf('req.body'), -1, 'no path/type comes from the body');
  assert.match(route, /Content-Disposition/, 'attachment header');
  assert.match(route, /X-Content-Type-Options', 'nosniff'/);
});

test('18. the admin UI offers a Download action beside each document', function () {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /data-kyc-download="/);
  assert.match(html, /function downloadKYCDocument\(btn\)/);
  assert.match(html, /documents\/' \+ encodeURIComponent\(documentId\) \+ '\/download'/);
  assert.match(html, /function kycDownloadFilename\(headers, fallback\)/);
  // Disabled while a download runs, restored afterwards.
  assert.match(html, /btn\.disabled = true;/);
  assert.match(html, /btn\.disabled = false;/);
});
