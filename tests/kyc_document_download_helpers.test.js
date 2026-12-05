'use strict';

/**
 * Pure unit tests for the helpers behind the admin KYC download route.
 * No server, no storage, no fixtures on disk.
 */

const test = require('node:test');
const assert = require('node:assert');

const helpers = require('../services/kycDocumentDownload');

// ---------------------------------------------------------------------------
// Filenames
// ---------------------------------------------------------------------------
test('1. a normal name becomes kyc-<type>-<stem><ext>', function () {
  assert.strictEqual(
    helpers.sanitizeDownloadFilename('Passport Scan.PNG', { documentType: 'passport', documentId: 900, extension: '.png' }),
    'kyc-passport-passport-scan.png'
  );
  assert.strictEqual(
    helpers.sanitizeDownloadFilename('selfie.jpg', { documentType: 'selfie_with_id', documentId: 901, extension: '.jpg' }),
    'kyc-selfie_with_id-selfie.jpg'
  );
});

test('2. path traversal and separators cannot survive', function () {
  const cases = [
    '../../etc/passwd',
    '..\\..\\windows\\system32',
    '/absolute/path/scan',
    'C:\\temp\\scan.jpg'
  ];
  cases.forEach(function (name) {
    const out = helpers.sanitizeDownloadFilename(name, { documentType: 'passport', documentId: 1, extension: '.png' });
    assert.strictEqual(out.indexOf('/'), -1, name + ' -> ' + out);
    assert.strictEqual(out.indexOf('\\'), -1, name + ' -> ' + out);
    assert.strictEqual(out.indexOf('..'), -1, name + ' -> ' + out);
    assert.match(out, /^kyc-passport-[a-z0-9._-]+\.png$/, name + ' -> ' + out);
  });
});

test('3. header injection characters are removed', function () {
  const hostile = 'scan"\r\nX-Injected: 1;\x00.jpg';
  const out = helpers.sanitizeDownloadFilename(hostile, { documentType: 'passport', documentId: 1, extension: '.jpg' });
  assert.strictEqual(/[\r\n"\x00;:]/.test(out), false, out);
  assert.match(out, /^kyc-passport-[a-z0-9._-]+\.jpg$/);
});

test('4. accents are folded and other scripts are replaced, never emitted raw', function () {
  const out = helpers.sanitizeDownloadFilename('Pässfötö Ünïcode.png', { documentType: 'passport', documentId: 1, extension: '.png' });
  assert.strictEqual(/[^\x20-\x7e]/.test(out), false, 'ASCII only: ' + out);
  assert.match(out, /passfoto/);

  const arabic = helpers.sanitizeDownloadFilename('هوية.png', { documentType: 'passport', documentId: 7, extension: '.png' });
  assert.strictEqual(/[^\x20-\x7e]/.test(arabic), false);
  assert.match(arabic, /^kyc-passport-document-7\.png$/);
});

test('5. empty and dot names fall back to the document id', function () {
  [null, '', '   ', '...', '.hidden'].forEach(function (name) {
    const out = helpers.sanitizeDownloadFilename(name, { documentType: 'passport', documentId: 42, extension: '.png' });
    assert.match(out, /^kyc-passport-[a-z0-9._-]+\.png$/, String(name) + ' -> ' + out);
  });
  assert.strictEqual(
    helpers.sanitizeDownloadFilename('', { documentType: 'passport', documentId: 42, extension: '.png' }),
    'kyc-passport-document-42.png'
  );
});

test('6. a very long name is bounded', function () {
  const out = helpers.sanitizeDownloadFilename('a'.repeat(400) + '.png', { documentType: 'passport', documentId: 1, extension: '.png' });
  assert.ok(out.length <= 120, 'length ' + out.length);
  assert.match(out, /^kyc-passport-a+\.png$/);
});

test('7. the extension comes from the storage path, never from the client name', function () {
  const out = helpers.sanitizeDownloadFilename('payload.exe', { documentType: 'passport', documentId: 1, extension: '.png' });
  assert.strictEqual(out.slice(-4), '.png');
  assert.strictEqual(out.indexOf('.exe'), -1);

  const untrusted = helpers.sanitizeDownloadFilename('payload.exe', { documentType: 'passport', documentId: 1, extension: '.exe' });
  assert.strictEqual(/\.exe$/.test(untrusted), false, 'an untrusted extension is never appended');
});

// ---------------------------------------------------------------------------
// Content-Disposition
// ---------------------------------------------------------------------------
test('8. the attachment header carries an ASCII name and an RFC 5987 copy', function () {
  const header = helpers.buildContentDisposition('kyc-passport-scan.png');
  assert.strictEqual(header, 'attachment; filename="kyc-passport-scan.png"; filename*=UTF-8\'\'kyc-passport-scan.png');
});

test('9. the header refuses CRLF and quote injection', function () {
  const header = helpers.buildContentDisposition('a"\r\nB: c;d\\e.png');
  assert.strictEqual(header.split('\n').length, 1);
  assert.strictEqual(header.indexOf('\r'), -1);
  assert.match(header, /^attachment; filename="[A-Za-z0-9._-]+"; filename\*=UTF-8''[A-Za-z0-9._-]+$/);
});

// ---------------------------------------------------------------------------
// Storage paths
// ---------------------------------------------------------------------------
test('10. only <user>/<file>.<supported-ext> paths are accepted', function () {
  const ok = ['54/abc123.png', '54/a_b-c.jpg', '54/x.jpeg', '54/y.webp', '54/z.pdf', '54/UPPER.PNG'];
  ok.forEach(function (p) {
    assert.strictEqual(helpers.isSafeStoragePath(p, 54), true, p);
    assert.strictEqual(helpers.isSafeStoragePath(p, '54'), true, p + ' (string user id)');
  });

  const bad = [
    '77/abc123.png',
    '54/sub/abc.png',
    '../54/abc.png',
    '/54/abc.png',
    '54\\abc.png',
    '54/abc.exe',
    '54/abc',
    '54/',
    '',
    null,
    42
  ];
  bad.forEach(function (p) {
    assert.strictEqual(helpers.isSafeStoragePath(p, 54), false, String(p));
  });
});

// ---------------------------------------------------------------------------
// MIME selection
// ---------------------------------------------------------------------------
test('11. the MIME type follows the trusted extension', function () {
  assert.strictEqual(helpers.trustedMimeType('image/png', '.png'), 'image/png');
  assert.strictEqual(helpers.trustedMimeType('image/jpeg', '.jpg'), 'image/jpeg');
  assert.strictEqual(helpers.trustedMimeType('image/webp', '.webp'), 'image/webp');
  assert.strictEqual(helpers.trustedMimeType('application/pdf', '.pdf'), 'application/pdf');
});

test('12. a mismatched or hostile stored type can never reach the browser', function () {
  assert.strictEqual(helpers.trustedMimeType('text/html', '.png'), 'image/png');
  assert.strictEqual(helpers.trustedMimeType('image/svg+xml', '.png'), 'image/png');
  assert.strictEqual(helpers.trustedMimeType('image/png', '.jpg'), 'image/jpeg', 'the path wins');
  assert.strictEqual(helpers.trustedMimeType(null, '.webp'), 'image/webp');
  assert.strictEqual(helpers.trustedMimeType(undefined, '.exe'), 'application/octet-stream');
  assert.strictEqual(helpers.trustedMimeType('image/png', ''), 'application/octet-stream');
});

test('13. extensionOf reads only the last segment', function () {
  assert.strictEqual(helpers.extensionOf('54/abc.PNG'), '.png');
  assert.strictEqual(helpers.extensionOf('54/a.b.jpg'), '.jpg');
  assert.strictEqual(helpers.extensionOf('54/noext'), '');
  assert.strictEqual(helpers.extensionOf(null), '');
});
