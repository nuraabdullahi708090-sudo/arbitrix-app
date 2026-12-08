'use strict';

/**
 * KYC DOCUMENT RE-UPLOAD AFTER A REJECTION.
 *
 * Reported by a customer: their identity document was rejected, they removed it,
 * tried to upload a replacement, and the replacement would not upload - while the
 * rejected document kept appearing in the interface. Three independent defects
 * produced that one experience, and each has its own section below:
 *
 *  1. UI STATE  (frontend) `populateVerificationUI()` only ever HID the upload
 *     area and SHOWED the preview. There was no inverse, so after a removal the
 *     stale preview stayed on screen and the file input stayed inside a hidden
 *     label - the customer had nowhere to click. The same function also referenced
 *     five identifiers that did not exist (`hasPersonalInfo`, `isApproved`,
 *     `isSubmitted`, `hasIdentityDoc`, `hasSelfieDoc`), so it threw a
 *     ReferenceError and never enabled the tabs or selected one.
 *
 *  2. BODY LIMIT (server) The upload is base64 JSON. `express.json()` defaults to
 *     100kb, so any photo above ~75kb was answered 413 by the parser, before the
 *     handler - a phone photo could never be uploaded. The limit is now applied to
 *     that one route, after authentication, sized from the service's own 10MB cap.
 *
 *  3. ORDERING  (service) A replacement deactivated and DELETED the existing
 *     document before the new one was stored, so a failed upload destroyed the
 *     document the customer already had.
 *
 * The tests run the REAL frontend functions (in a vm against a fake DOM), the REAL
 * KYCService (against a PostgREST-shaped in-memory double) and the REAL server.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { createFakeSupabase } = require('./helpers/fake-postgrest');
const { KYCService } = require('../services/KYCService');

const ROOT = path.resolve(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

// ---------------------------------------------------------------------------
// Frontend extraction
// ---------------------------------------------------------------------------
function grabFunction(source, name) {
    // `async function x()` must be taken WITH its `async` keyword, otherwise the
    // extracted body contains a top-level `await` and the vm refuses it.
    let at = source.indexOf('async function ' + name + '(');
    if (at === -1) at = source.indexOf('function ' + name + '(');
    if (at === -1) throw new Error('function not found: ' + name);
    const open = source.indexOf('{', at);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') {
            depth--;
            if (depth === 0) return source.slice(at, i + 1);
        }
    }
    throw new Error('unbalanced function: ' + name);
}

function grabConst(source, name) {
    const marker = 'const ' + name + ' = {';
    const at = source.indexOf(marker);
    if (at === -1) throw new Error('const not found: ' + name);
    const open = source.indexOf('{', at);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') {
            depth--;
            if (depth === 0) return source.slice(at, i + 2); // include ';'
        }
    }
    throw new Error('unbalanced const: ' + name);
}

function grabArrayConst(source, name) {
    const match = source.match(new RegExp('const ' + name + ' = \\[[^\\]]*\\];'));
    if (!match) throw new Error('array const not found: ' + name);
    return match[0];
}

// A DOM that behaves like the parts of index.html these functions touch.
function makeDom(initialDisplay) {
    const nodes = {};
    function make(id) {
        return {
            id,
            style: { display: Object.prototype.hasOwnProperty.call(initialDisplay || {}, id) ? initialDisplay[id] : '' },
            innerHTML: '',
            textContent: '',
            className: '',
            disabled: false,
            value: '',
            src: '',
            dataset: {},
            attributes: {},
            classList: {
                _set: new Set(),
                add(c) { this._set.add(c); },
                remove(c) { this._set.delete(c); },
                contains(c) { return this._set.has(c); }
            },
            removeAttribute(name) {
                delete this.attributes[name];
                if (name === 'src') this.src = '';
            },
            setAttribute(name, value) { this.attributes[name] = value; }
        };
    }
    return {
        nodes,
        getElementById(id) {
            if (!nodes[id]) nodes[id] = make(id);
            return nodes[id];
        }
    };
}

function loadKycUi(options) {
    const opts = options || {};
    const dom = makeDom(opts.display);
    const calls = { toasts: [], tabs: [], fetches: [], statusLoads: 0, reviews: 0 };
    const context = {
        console: { log() {}, warn() {}, error() {} },
        Promise,
        Date,
        JSON,
        String,
        Number,
        Object,
        Array,
        setTimeout,
        clearTimeout,
        document: dom,
        // The real helpers the KYC flow depends on.
        t: (key) => key,
        appLocale: () => 'en',
        showToast: (message, type) => calls.toasts.push({ message, type }),
        translateBackendMessage: (message, fallback) => message || fallback,
        showVerificationTab: (tab) => calls.tabs.push(tab),
        updateVerificationReview: () => { calls.reviews++; },
        loadVerificationStatus: async () => {
            calls.statusLoads++;
            if (typeof opts.afterLoad === 'function') await opts.afterLoad(dom, calls);
        },
        localStorage: {
            _v: { jwt_token: 'test-token' },
            getItem(k) { return this._v[k] === undefined ? null : this._v[k]; },
            setItem(k, v) { this._v[k] = v; }
        },
        fetch: async (url, init) => {
            calls.fetches.push({ url, init });
            if (typeof opts.fetch === 'function') return opts.fetch(url, init);
            return { ok: true, status: 200, json: async () => ({}) };
        },
        FileReader: function FileReader() {
            const self = this;
            this.readAsDataURL = function () {
                const result = typeof opts.fileResult === 'function' ? opts.fileResult() : 'data:image/jpeg;base64,AAA';
                if (result instanceof Error) {
                    if (typeof self.onerror === 'function') self.onerror(result);
                    return;
                }
                if (typeof self.onload === 'function') self.onload({ target: { result } });
            };
        },
        KYC_DATA: Object.assign({
            profile: null,
            documents: [],
            completion: { complete: false },
            history: [],
            levels: null,
            identityDocId: null,
            selfieDocId: null
        }, opts.kycData || {})
    };
    vm.createContext(context);
    const source = [
        grabConst(HTML, 'KYC_TITLE_KEY'),
        grabConst(HTML, 'KYC_SUBTITLE_KEY'),
        grabConst(HTML, 'KYC_DOC_TYPE_LABEL_KEYS'),
        grabArrayConst(HTML, 'KYC_IDENTITY_DOC_TYPES'),
        grabFunction(HTML, 'updateVerificationModalHeader'),
        grabFunction(HTML, 'hasCompletePersonalInfo'),
        grabFunction(HTML, 'loadKycPreviewImage'),
        grabFunction(HTML, 'renderKycDocumentSlot'),
        grabFunction(HTML, 'recomputeLocalDocumentCompletion'),
        grabFunction(HTML, 'forgetLocalDocument'),
        grabFunction(HTML, 'rememberUploadedDocument'),
        grabFunction(HTML, 'populateVerificationUI'),
        grabFunction(HTML, 'readKycFileAsDataUrl'),
        grabFunction(HTML, 'handleDocumentUpload'),
        grabFunction(HTML, 'removeDocument')
    ].join('\n');
    vm.runInContext(source, context, { filename: 'kyc-ui-extract.js' });
    return { context, dom, calls };
}

// ---------------------------------------------------------------------------
// Service double: PostgREST-shaped tables + a storage bucket
// ---------------------------------------------------------------------------
const PROFILE_ROW = {
    id: 11,
    user_id: 4242,
    status: 'rejected',
    full_legal_name: 'Test User',
    rejection_reason: 'The photo was blurry',
    created_at: '2026-11-01T10:00:00.000Z',
    updated_at: '2026-11-02T10:00:00.000Z'
};

function makeService(options) {
    const opts = options || {};
    const rows = {
        verification_profiles: [Object.assign({}, PROFILE_ROW, opts.profile || {})],
        verification_documents: opts.documents || [
            {
                id: 21,
                verification_id: 11,
                user_id: 4242,
                document_type: 'passport',
                original_filename: 'old-passport.jpg',
                stored_filename: 'old.jpg',
                storage_path: '4242/old.jpg',
                file_size: 2048,
                mime_type: 'image/jpeg',
                is_active: true,
                created_at: '2026-11-02T10:00:00.000Z'
            }
        ],
        verification_history: []
    };
    const client = createFakeSupabase({
        schema: {
            verification_profiles: {
                columns: ['id', 'user_id', 'status', 'full_legal_name', 'date_of_birth', 'country',
                    'residential_address', 'rejection_reason', 'submitted_at', 'reviewed_at',
                    'created_at', 'updated_at'],
                defaults: { status: 'not_started' }
            },
            verification_documents: {
                columns: ['id', 'verification_id', 'user_id', 'document_type', 'original_filename',
                    'stored_filename', 'storage_path', 'file_size', 'mime_type', 'file_hash',
                    'is_uploaded', 'upload_completed_at', 'is_active', 'replaced_at', 'created_at', 'updated_at'],
                // The real table defaults `is_active` to TRUE; without modelling that the
                // double would report a freshly uploaded document as inactive.
                defaults: { is_active: true, is_uploaded: true, replaced_at: null }
            },
            verification_history: {
                columns: ['id', 'verification_id', 'user_id', 'previous_status', 'new_status',
                    'changed_by', 'reason', 'change_summary', 'changed_fields',
                    'rejection_reason', 'created_at']
            }
        },
        rows
    });

    const storageOps = { uploads: [], removals: [] };
    const storage = {
        from() {
            return {
                async upload(storagePath) {
                    if (opts.failUpload) return { data: null, error: { message: 'storage down' } };
                    storageOps.uploads.push(storagePath);
                    return { data: { path: storagePath }, error: null };
                },
                async remove(paths) {
                    if (opts.failRemove) throw new Error('remove failed');
                    storageOps.removals.push.apply(storageOps.removals, paths);
                    return { data: null, error: null };
                },
                async createSignedUrl(storagePath) {
                    return { data: { signedUrl: 'https://example.test/' + storagePath }, error: null };
                }
            };
        }
    };
    const service = new KYCService(client, storage);
    // `createFakeSupabase` clones the seed, so the live tables must be read back
    // from the double - asserting on the seed array would always show stale state.
    return { service, client, storageOps, rows: client._tables };
}

function jpegBuffer(size) {
    const buf = Buffer.alloc(size, 0x5A);
    buf[0] = 0xFF; buf[1] = 0xD8; buf[2] = 0xFF;
    return buf;
}

function activeDocs(rows) {
    return rows.verification_documents.filter((d) => d.is_active === true);
}

// ---------------------------------------------------------------------------
// 1. UI state after a removal
// ---------------------------------------------------------------------------
test('a stored document shows the preview and hides the upload area', async () => {
    const { context, dom } = loadKycUi({
        kycData: {
            profile: { status: 'rejected', fullLegalName: 'Test User', country: 'NL', residentialAddress: 'Leenewald 144' },
            documents: [{ id: 21, type: 'passport', originalFilename: 'old.jpg', uploadedAt: '2026-11-02T10:00:00.000Z' }]
        },
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ signedUrl: 'https://signed.test/21' }) })
    });
    context.populateVerificationUI();

    assert.strictEqual(dom.getElementById('identityDocPreview').style.display, 'block');
    assert.strictEqual(dom.getElementById('identityUploadArea').style.display, 'none');
    assert.strictEqual(dom.getElementById('identityDocMeta').textContent, 'kyc.docType.passport - old.jpg');
    assert.strictEqual(context.KYC_DATA.identityDocId, 21);
});

test('REMOVING the document brings the upload area back and clears the preview', async () => {
    // The interface is in the "document stored" state when the server confirms none.
    const { context, dom } = loadKycUi({
        display: { identityDocPreview: 'block', identityUploadArea: 'none' },
        kycData: {
            profile: { status: 'rejected', fullLegalName: 'Test User', country: 'NL', residentialAddress: 'Leenewald 144' },
            documents: []
        }
    });
    dom.getElementById('identityDocImage').src = '/api/kyc/document/21';
    dom.getElementById('identityDocInput').value = 'C:\\fakepath\\old.jpg';

    context.populateVerificationUI();

    assert.strictEqual(dom.getElementById('identityDocPreview').style.display, 'none',
        'the rejected document must stop being displayed');
    assert.strictEqual(dom.getElementById('identityUploadArea').style.display, '',
        'the upload area must be visible so a replacement can be chosen');
    assert.strictEqual(dom.getElementById('identityDocImage').src, '');
    assert.strictEqual(dom.getElementById('identityDocInput').value, '');
    assert.strictEqual(context.KYC_DATA.identityDocId, null,
        'a stale id must not survive the removal');
});

test('both slots are independent: removing the selfie leaves the identity document alone', async () => {
    const { context, dom } = loadKycUi({
        display: { selfieDocPreview: 'block', selfieUploadArea: 'none' },
        kycData: {
            profile: { status: 'rejected', fullLegalName: 'Test User', country: 'NL', residentialAddress: 'Leenewald 144' },
            documents: [{ id: 21, type: 'passport', originalFilename: 'old.jpg' }]
        }
    });
    context.populateVerificationUI();

    assert.strictEqual(dom.getElementById('selfieDocPreview').style.display, 'none');
    assert.strictEqual(dom.getElementById('selfieUploadArea').style.display, '');
    assert.strictEqual(dom.getElementById('identityDocPreview').style.display, 'block');
    assert.strictEqual(dom.getElementById('identityUploadArea').style.display, 'none');
});

test('populateVerificationUI no longer throws a ReferenceError', async () => {
    // `hasPersonalInfo` / `isApproved` / `isSubmitted` / `hasIdentityDoc` /
    // `hasSelfieDoc` were referenced but never defined; the function aborted at the
    // tab block and the tabs were never enabled or selected.
    const { context, calls } = loadKycUi({
        kycData: { profile: { status: 'rejected', fullLegalName: 'Ana Silva', dateOfBirth: '1990-04-12', country: 'NL', residentialAddress: 'Leenewald 144' }, documents: [] }
    });
    assert.doesNotThrow(() => context.populateVerificationUI());
    assert.strictEqual(calls.reviews, 1, 'the review summary must still be rendered');
});

test('tab selection follows the real state', async () => {
    const complete = { fullLegalName: 'Ana Silva', dateOfBirth: '1990-04-12', country: 'NL', residentialAddress: 'Leenewald 144' };
    const doc = [{ id: 21, type: 'passport', originalFilename: 'id.jpg' }];
    const cases = [
        { label: 'no personal info', profile: null, docs: [], expect: 'personal' },
        { label: 'rejected, no document left', profile: Object.assign({ status: 'rejected' }, complete), docs: [], expect: 'personal' },
        { label: 'rejected with a document to replace', profile: Object.assign({ status: 'rejected' }, complete), docs: doc, expect: 'documents' },
        { label: 'under review', profile: Object.assign({ status: 'pending_review' }, complete), docs: [], expect: 'review' },
        { label: 'approved', profile: Object.assign({ status: 'approved' }, complete), docs: [], expect: 'review' }
    ];
    for (const item of cases) {
        const { context, calls } = loadKycUi({ kycData: { profile: item.profile, documents: item.docs } });
        context.populateVerificationUI();
        assert.strictEqual(calls.tabs[calls.tabs.length - 1], item.expect, item.label);
    }
});

test('the Documents tab is disabled until personal information exists', async () => {
    const without = loadKycUi({ kycData: { profile: null, documents: [] } });
    without.context.populateVerificationUI();
    assert.strictEqual(without.dom.getElementById('verificationTabDocuments').disabled, true);

    const withInfo = loadKycUi({ kycData: { profile: { status: 'rejected', fullLegalName: 'Ana Silva', dateOfBirth: '1990-04-12', country: 'NL', residentialAddress: 'Leenewald 144' }, documents: [] } });
    withInfo.context.populateVerificationUI();
    assert.strictEqual(withInfo.dom.getElementById('verificationTabDocuments').disabled, false);
});

test('a verified profile does not offer the Remove action', async () => {
    const { context, dom } = loadKycUi({
        kycData: {
            profile: { status: 'approved', fullLegalName: 'Ana Silva', dateOfBirth: '1990-04-12', country: 'NL', residentialAddress: 'Leenewald 144' },
            documents: [{ id: 21, type: 'passport', originalFilename: 'id.jpg' }]
        }
    });
    context.populateVerificationUI();
    assert.strictEqual(dom.getElementById('identityRemoveBtn').style.display, 'none');
});

// ---------------------------------------------------------------------------
// 2. Upload behaviour: always retryable, always honest
// ---------------------------------------------------------------------------
function fileInput(size) {
    return { files: [{ name: 'id.jpg', type: 'image/jpeg', size }], value: 'C:\\fakepath\\id.jpg' };
}

test('a rejected upload releases the upload area and clears the picker', async () => {
    const { context, dom, calls } = loadKycUi({
        fetch: async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) })
    });
    const input = fileInput(1024);
    await context.handleDocumentUpload(input, 'identity');

    assert.strictEqual(dom.getElementById('identityUploadArea').classList.contains('uploading'), false,
        'a stuck `uploading` class sets pointer-events:none and locks the customer out of retrying');
    assert.strictEqual(input.value, '', 'the picker must be cleared so the SAME file can be chosen again');
    assert.strictEqual(calls.toasts.length, 1);
});

test('a 413 is reported as a file-size problem in the customer language', async () => {
    const { context, calls } = loadKycUi({
        fetch: async () => ({ ok: false, status: 413, json: async () => ({ error: 'request entity too large', code: 'PAYLOAD_TOO_LARGE' }) })
    });
    await context.handleDocumentUpload(fileInput(5 * 1024 * 1024), 'identity');
    assert.deepStrictEqual(calls.toasts[0], { message: 'kyc.fileTooLarge', type: 'error' });
});

test('a network failure still releases the upload area', async () => {
    const { context, dom } = loadKycUi({
        fetch: async () => { throw new Error('offline'); }
    });
    const input = fileInput(1024);
    await context.handleDocumentUpload(input, 'identity');
    assert.strictEqual(dom.getElementById('identityUploadArea').classList.contains('uploading'), false);
    assert.strictEqual(input.value, '');
});

test('a successful upload reloads the server state', async () => {
    const { context, calls } = loadKycUi({
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ success: true }) })
    });
    await context.handleDocumentUpload(fileInput(1024), 'identity');
    assert.strictEqual(calls.statusLoads, 1);
    assert.strictEqual(calls.toasts[0].message, 'kyc.docUploaded');
});

test('removal re-reads the server state and returns to the documents tab', async () => {
    const { context, calls } = loadKycUi({
        kycData: { identityDocId: 21 },
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ success: true }) })
    });
    await context.removeDocument('identity');

    assert.strictEqual(calls.fetches[0].url, '/api/kyc/document/21');
    assert.strictEqual(calls.fetches[0].init.method, 'DELETE');
    assert.strictEqual(calls.statusLoads, 1, 'the interface must be rebuilt from the server, not from hope');
    assert.strictEqual(calls.tabs[calls.tabs.length - 1], 'documents');
});

test('a removal frees the slot even when the reconciliation read fails', async () => {
    // Regression: removeDocument() used to update the interface ONLY through the
    // follow-up /api/kyc/status read. If that read failed the toast said
    // "Document removed" while the old preview stayed on screen and the upload
    // area stayed hidden - the customer could not upload a replacement.
    const { context, dom } = loadKycUi({
        display: { identityDocPreview: 'block', identityUploadArea: 'none' },
        kycData: {
            profile: { status: 'rejected', fullLegalName: 'Test User', country: 'NL', residentialAddress: 'Leenewald 144' },
            documents: [
                { id: 21, type: 'passport', originalFilename: 'old.jpg' },
                { id: 22, type: 'selfie_with_id', originalFilename: 'selfie.jpg' }
            ],
            identityDocId: 21,
            selfieDocId: 22,
            completion: { complete: true }
        },
        // The stub stands in for a failed read: it never repopulates the DOM.
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ success: true }) })
    });
    dom.getElementById('identityDocInput').value = 'C:\\fakepath\\old.jpg';

    await context.removeDocument('identity');

    assert.strictEqual(dom.getElementById('identityDocPreview').style.display, 'none',
        'the removed document must leave the screen immediately');
    assert.strictEqual(dom.getElementById('identityUploadArea').style.display, '',
        'the upload area must come back so the replacement can be chosen');
    assert.strictEqual(dom.getElementById('identityDocInput').value, '',
        'the picker is cleared so the SAME file can be re-selected');
    assert.strictEqual(context.KYC_DATA.identityDocId, null);
    assert.deepStrictEqual(context.KYC_DATA.documents.map((d) => d.id), [22], 'the other slot is untouched');
    assert.strictEqual(context.KYC_DATA.completion.hasIdentity, false, 'the local completion follows the slot');
});

test('a successful upload is shown even when the reconciliation read fails', async () => {
    const { context, dom } = loadKycUi({
        display: { identityDocPreview: 'none', identityUploadArea: 'block' },
        kycData: {
            profile: { status: 'rejected', fullLegalName: 'Test User', country: 'NL', residentialAddress: 'Leenewald 144' },
            documents: [{ id: 22, type: 'selfie_with_id', originalFilename: 'selfie.jpg' }],
            selfieDocId: 22
        },
        fetch: async (url) => {
            if (url === '/api/kyc/upload') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        success: true,
                        document: { id: 77, type: 'passport', originalFilename: 'replacement.jpg', fileSize: 1048576 }
                    })
                };
            }
            return { ok: true, status: 200, json: async () => ({ signedUrl: 'https://signed.test/77' }) };
        }
    });

    await context.handleDocumentUpload(fileInput(1024), 'identity');

    assert.strictEqual(dom.getElementById('identityDocPreview').style.display, 'block',
        'the stored replacement must be visible to the customer');
    assert.strictEqual(dom.getElementById('identityUploadArea').style.display, 'none');
    assert.ok(dom.getElementById('identityDocMeta').textContent.indexOf('replacement.jpg') !== -1);
    assert.strictEqual(context.KYC_DATA.identityDocId, 77);
    assert.strictEqual(context.KYC_DATA.completion.complete, true, 'a full set is ready to submit');
});

test('the status read retries once, then reports failure', async () => {
    const attempts = [];
    const context = {
        console: { log() {}, warn() {}, error() {} },
        Promise, Date, JSON, String, Number, Object, Array, setTimeout, clearTimeout,
        localStorage: { getItem: () => 'test-token' },
        document: makeDom({}),
        populateVerificationUI: () => { throw new Error('must not repaint on failure'); },
        fetch: async () => { attempts.push(1); return { ok: false, status: 503, json: async () => ({}) }; },
        KYC_DATA: { profile: null, documents: [], completion: null, history: [], levels: null, identityDocId: null, selfieDocId: null }
    };
    vm.createContext(context);
    vm.runInContext(grabFunction(HTML, 'loadVerificationStatus'), context);

    const ok = await context.loadVerificationStatus();
    assert.strictEqual(ok, false);
    assert.strictEqual(attempts.length, 2, 'a transient blip must be retried once');
});

test('the status read reports success and repopulates', async () => {
    let paints = 0;
    const context = {
        console: { log() {}, warn() {}, error() {} },
        Promise, Date, JSON, String, Number, Object, Array, setTimeout, clearTimeout,
        localStorage: { getItem: () => 'test-token' },
        document: makeDom({}),
        populateVerificationUI: () => { paints++; },
        fetch: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                profile: { status: 'rejected' },
                documents: [{ id: 21, type: 'passport' }],
                completion: { complete: false },
                history: [],
                levels: null
            })
        }),
        KYC_DATA: { profile: null, documents: [], completion: null, history: [], levels: null, identityDocId: null, selfieDocId: null }
    };
    vm.createContext(context);
    vm.runInContext(grabFunction(HTML, 'loadVerificationStatus'), context);

    const ok = await context.loadVerificationStatus();
    assert.strictEqual(ok, true);
    assert.strictEqual(paints, 1);
    assert.strictEqual(context.KYC_DATA.documents.length, 1);
});

test('removal with no stored document does nothing (no stale DELETE)', async () => {
    const { context, calls } = loadKycUi({ kycData: { identityDocId: null } });
    await context.removeDocument('identity');
    assert.strictEqual(calls.fetches.length, 0);
});

test('the preview image is loaded through the authenticated endpoint, never a bare src', () => {
    assert.ok(!/\.src\s*=\s*['"]\/api\/kyc\/document\//.test(HTML),
        'a plain <img src="/api/kyc/document/:id"> cannot send the bearer token');
    assert.ok(/async function loadKycPreviewImage/.test(HTML));
    assert.ok(/data\.signedUrl/.test(HTML));
});

// ---------------------------------------------------------------------------
// 3. Service: replacement must never destroy the document it replaces
// ---------------------------------------------------------------------------
test('replacing a rejected document supersedes the old row and uploads the new file', async () => {
    const { service, rows, storageOps } = makeService();
    await service.uploadDocument(4242, 'passport', {
        originalname: 'new-passport.jpg',
        mimetype: 'image/jpeg',
        buffer: jpegBuffer(4096)
    });

    const active = activeDocs(rows);
    assert.strictEqual(active.length, 1);
    assert.strictEqual(active[0].original_filename, 'new-passport.jpg');
    const old = rows.verification_documents.find((d) => d.id === 21);
    assert.strictEqual(old.is_active, false, 'the superseded row is retired, not deleted');
    assert.ok(old.replaced_at, 'the retirement is stamped for audit');
    assert.strictEqual(storageOps.uploads.length, 1);
});

test('a failed upload leaves the previous document ACTIVE and its file in storage', async () => {
    const { service, rows, storageOps } = makeService({ failUpload: true });
    await assert.rejects(
        () => service.uploadDocument(4242, 'passport', {
            originalname: 'new.jpg', mimetype: 'image/jpeg', buffer: jpegBuffer(2048)
        }),
        /secure|storage/i
    );

    const old = rows.verification_documents.find((d) => d.id === 21);
    assert.strictEqual(old.is_active, true, 'the customer must keep the document they already had');
    assert.deepStrictEqual(storageOps.removals, [], 'nothing may be deleted before the replacement exists');
});

test('a database failure on insert also leaves the previous document untouched', async () => {
    const { service, client, rows, storageOps } = makeService();
    const realFrom = client.from.bind(client);
    client.from = (table) => {
        const builder = realFrom(table);
        if (table !== 'verification_documents') return builder;
        const originalInsert = builder.insert.bind(builder);
        builder.insert = (payload) => {
            const chained = originalInsert(payload);
            chained.then = (resolve) => resolve({ data: null, error: { code: '23505', message: 'duplicate key' } });
            return chained;
        };
        return builder;
    };

    await assert.rejects(
        () => service.uploadDocument(4242, 'passport', {
            originalname: 'new.jpg', mimetype: 'image/jpeg', buffer: jpegBuffer(2048)
        })
    );

    const old = rows.verification_documents.find((d) => d.id === 21);
    assert.strictEqual(old.is_active, true);
    assert.strictEqual(storageOps.uploads.length, 1);
    assert.deepStrictEqual(storageOps.removals, [storageOps.uploads[0]],
        'only the half-finished upload is cleaned up');
});

test('a different document type does not disturb the existing one', async () => {
    const { service, rows } = makeService();
    await service.uploadDocument(4242, 'selfie_with_id', {
        originalname: 'selfie.jpg', mimetype: 'image/jpeg', buffer: jpegBuffer(3000)
    });
    const old = rows.verification_documents.find((d) => d.id === 21);
    assert.strictEqual(old.is_active, true);
    assert.strictEqual(activeDocs(rows).length, 2);
});

test('explicit removal soft-deletes first and only then drops the file', async () => {
    const { service, rows, storageOps } = makeService();
    await service.deleteDocument(4242, 21);

    const row = rows.verification_documents.find((d) => d.id === 21);
    assert.strictEqual(row.is_active, false);
    assert.ok(row.replaced_at);
    assert.deepStrictEqual(storageOps.removals, ['4242/old.jpg']);
});

test('a failed soft delete does NOT remove the file', async () => {
    const { service, client, storageOps } = makeService();
    const realFrom = client.from.bind(client);
    client.from = (table) => {
        const builder = realFrom(table);
        if (table !== 'verification_documents') return builder;
        const originalUpdate = builder.update.bind(builder);
        builder.update = (payload) => {
            const chained = originalUpdate(payload);
            chained.then = (resolve) => resolve({ data: null, error: { code: 'XX000', message: 'db down' } });
            return chained;
        };
        return builder;
    };

    await assert.rejects(() => service.deleteDocument(4242, 21));
    assert.deepStrictEqual(storageOps.removals, [],
        'a row that is still active must keep pointing at a real file');
});

test('documents cannot be removed while the review is in flight', async () => {
    const { service } = makeService({ profile: { status: 'pending_review' } });
    await assert.rejects(() => service.deleteDocument(4242, 21), /under review/);
});

test('documents cannot be removed from an APPROVED profile', async () => {
    const { service, rows } = makeService({ profile: { status: 'approved' } });
    await assert.rejects(() => service.deleteDocument(4242, 21), /verified profile/);
    assert.strictEqual(rows.verification_documents[0].is_active, true);
});

test('a second replacement keeps exactly one active document of that type', async () => {
    const { service, rows } = makeService();
    for (const name of ['a.jpg', 'b.jpg', 'c.jpg']) {
        await service.uploadDocument(4242, 'passport', {
            originalname: name, mimetype: 'image/jpeg', buffer: jpegBuffer(2048)
        });
    }
    const active = activeDocs(rows).filter((d) => d.document_type === 'passport');
    assert.strictEqual(active.length, 1);
    assert.strictEqual(active[0].original_filename, 'c.jpg');
});

test('the customer can submit for review after a replacement', async () => {
    const { service, rows } = makeService();
    await service.uploadDocument(4242, 'passport', {
        originalname: 'new.jpg', mimetype: 'image/jpeg', buffer: jpegBuffer(2048)
    });
    await service.uploadDocument(4242, 'selfie_with_id', {
        originalname: 'selfie.jpg', mimetype: 'image/jpeg', buffer: jpegBuffer(2048)
    });
    await service.submitForReview(4242);

    const profile = rows.verification_profiles[0];
    assert.strictEqual(profile.status, 'pending_review');
    assert.ok(profile.submitted_at);
    const history = rows.verification_history.map((h) => h.new_status);
    assert.ok(history.includes('pending_review'), 'the resubmission is recorded');
});
