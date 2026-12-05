'use strict';

/**
 * Pure helpers for the admin KYC document download route.
 *
 * The browser never supplies a storage path or a MIME type: the route receives
 * ids only, and these helpers validate what the DATABASE says about the record
 * before a single byte is streamed.
 */

const MAX_STEM_LENGTH = 80;
const MAX_FILENAME_LENGTH = 120;

// Uploads are images only (CONFIG.ALLOWED_MIME_TYPES in services/KYCService.js).
// PDF is accepted here for forward compatibility: if a record ever stores one,
// it must still download as an attachment with a trusted type.
const MIME_BY_EXTENSION = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf'
};

const TRUSTED_MIME_TYPES = new Set(Object.values(MIME_BY_EXTENSION));

const STORAGE_FILE_PATTERN = /^[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp|pdf)$/i;

/** Lower-cased extension of a storage path, or '' when there is none. */
function extensionOf(storagePath) {
    if (typeof storagePath !== 'string') return '';
    const name = storagePath.split('/').pop() || '';
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return '';
    return name.slice(dot).toLowerCase();
}

/**
 * A storage path is trusted only when it matches what uploadDocument() writes:
 * `<user_id>/<generated-name><ext>`, one level deep, no traversal, no absolute
 * path, a safe file stem and a supported extension.
 */
function isSafeStoragePath(storagePath, userId) {
    if (typeof storagePath !== 'string' || !storagePath) return false;
    if (storagePath.length > 200) return false;
    if (storagePath.indexOf('..') !== -1) return false;
    if (storagePath.indexOf('\\') !== -1) return false;
    if (storagePath.charAt(0) === '/') return false;

    const segments = storagePath.split('/');
    if (segments.length !== 2) return false;
    if (!segments[0] || segments[0] !== String(userId)) return false;
    return STORAGE_FILE_PATTERN.test(segments[1]);
}

/**
 * The Content-Type sent to the browser. It is derived from the storage path's
 * extension (server-side) and only accepts the stored mime_type when that value
 * is itself trusted AND agrees with the extension. Anything else falls back to
 * the extension's type, never to a client-supplied string.
 */
function trustedMimeType(storedMimeType, extension) {
    const expected = MIME_BY_EXTENSION[extension] || 'application/octet-stream';
    const mime = String(storedMimeType || '').trim().toLowerCase();
    if (mime && TRUSTED_MIME_TYPES.has(mime) && mime === expected) return mime;
    return expected;
}

/**
 * Build an ASCII-only download filename: `kyc-<type>-<stem><ext>`.
 * The stem comes from the customer's original filename, so it is reduced to
 * [A-Za-z0-9._-]: no path separators, no CR/LF (header injection), no quotes,
 * no control characters, no leading dot, no '..'. The extension is the trusted
 * one from the storage path, never the client's.
 */
function sanitizeDownloadFilename(originalFilename, options) {
    const opts = options || {};
    const extension = String(opts.extension || '').toLowerCase();
    const safeExtension = MIME_BY_EXTENSION[extension] ? extension : '';
    const type = String(opts.documentType || 'document').toLowerCase().replace(/[^a-z0-9_]+/g, '-').replace(/^-+|-+$/g, '') || 'document';
    const id = String(opts.documentId === undefined || opts.documentId === null ? '' : opts.documentId).replace(/[^0-9]/g, '');

    const raw = typeof originalFilename === 'string' ? originalFilename : '';
    const base = raw.split(/[\\/]/).pop() || '';
    const dot = base.lastIndexOf('.');
    const withoutExtension = dot > 0 ? base.slice(0, dot) : base;

    let stem = withoutExtension
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/[-_.]{2,}/g, '-')
        .replace(/^[-_.]+/, '')
        .replace(/[-_.]+$/, '');

    if (stem.length > MAX_STEM_LENGTH) {
        stem = stem.slice(0, MAX_STEM_LENGTH).replace(/[-_.]+$/, '');
    }
    if (!stem || stem === '.' || stem === '..') {
        stem = id ? 'document-' + id : 'document';
    }

    return ('kyc-' + type + '-' + stem + safeExtension).slice(0, MAX_FILENAME_LENGTH);
}

/**
 * RFC 6266 attachment header. `filename` stays ASCII (already sanitized) and
 * `filename*` repeats the same value percent-encoded, so no raw byte from the
 * customer can reach the header line.
 */
function buildContentDisposition(filename) {
    const safe = String(filename || 'kyc-document')
        .replace(/[^A-Za-z0-9._-]/g, '-')
        .slice(0, MAX_FILENAME_LENGTH) || 'kyc-document';
    return 'attachment; filename="' + safe + '"; filename*=UTF-8\'\'' + encodeURIComponent(safe);
}

module.exports = {
    MIME_BY_EXTENSION,
    TRUSTED_MIME_TYPES,
    extensionOf,
    isSafeStoragePath,
    trustedMimeType,
    sanitizeDownloadFilename,
    buildContentDisposition
};
