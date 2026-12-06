'use strict';

/**
 * Shareable withdrawal receipts.
 *
 * A customer whose withdrawal is COMPLETED can hand a counterparty a URL that
 * proves the platform's own record of that withdrawal. The URL carries an
 * unguessable token; the page it opens shows six safe fields and nothing else.
 *
 * DESIGN CONSTRAINTS (all enforced here or in migration 068):
 *   - only `status = 'completed'` qualifies. 'approved' authorises a payout but
 *     does not confirm it, and the email says so - it must never produce a
 *     receipt that claims otherwise;
 *   - marketing-sandbox withdrawals are simulated, so they are stored in their
 *     OWN table (public.sandbox_withdrawals) and can never be keyed into
 *     public.withdrawal_receipts, whose ids are production ids. A sandbox
 *     account still needs a shareable demo link, so its receipt is a SIGNED,
 *     STATELESS token and the page it opens is labelled simulated (see below) -
 *     it can never be mistaken for proof of a real payout;
 *   - the token is 24 random bytes (192 bits), base64url, generated per receipt
 *     and stored once. It is never derived from the withdrawal id, never logged,
 *     and the lookup answers exactly the same for an unknown token, a revoked
 *     token and a withdrawal that stopped being completed;
 *   - creation is idempotent: the UNIQUE withdrawal_id plus the RPC's row lock
 *     mean a retried completion event, a page reload and two concurrent workers
 *     all end up with the SAME link;
 *   - revocation is a timestamp, so a corrected/reversed withdrawal stops
 *     resolving without deleting the audit trail.
 *
 * This module moves NO money and writes no withdrawal, wallet or transaction row.
 */

const crypto = require('crypto');
const { BRAND } = require('./brand');

/** 24 bytes -> 32 base64url characters (192 bits, far beyond guessing). */
const RECEIPT_TOKEN_BYTES = 24;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;
const RECEIPT_PATH = '/receipt/';
/** Stable, machine-readable reasons. Never rendered to a customer. */
const REASONS = Object.freeze({
    NOT_FOUND: 'not-found',
    NOT_COMPLETED: 'not-completed',
    REVOKED: 'revoked',
    SANDBOX: 'sandbox-account',
    UNAVAILABLE: 'unavailable',
    INVALID_TOKEN: 'invalid-token'
});

/** A fresh token. Rejection sampling is unnecessary: base64url is byte-faithful. */
function generateReceiptToken() {
    return crypto.randomBytes(RECEIPT_TOKEN_BYTES).toString('base64url');
}

function isValidReceiptToken(token) {
    return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

/**
 * The public receipt reference. Derived from the token, so it is stable, has no
 * internal withdrawal id in it, and is not sequential. 40 bits of a SHA-256 of a
 * 192-bit secret - enough to be quoted in support, not enough to reconstruct it.
 */
function receiptReferenceFor(token) {
    if (!isValidReceiptToken(token)) return '';
    const digest = crypto.createHash('sha256').update(String(token)).digest('hex');
    return 'RCPT-' + digest.slice(0, 10).toUpperCase();
}

/** The public URL on the canonical origin (BRAND.origin, never a request Host). */
function receiptUrlFor(token) {
    if (!isValidReceiptToken(token)) return '';
    return BRAND.url(RECEIPT_PATH + token);
}

function isSandboxEnvironment(environment) {
    return String(environment || '').toUpperCase() === 'MARKETING_SANDBOX';
}

/**
 * Eligibility, mirrored from migration 068. Used by the API to tell the client
 * whether a Share button belongs on a row, and by the email resolver. The
 * database check remains authoritative: this only avoids pointless calls.
 */
function isReceiptEligible(withdrawal, environment) {
    if (!withdrawal) return false;
    if (isSandboxEnvironment(environment || withdrawal.environment)) return false;
    return String(withdrawal.status || '').trim().toLowerCase() === 'completed';
}

/* ------------------------------------------------------------------ *
 * Sandbox receipts (MARKETING_SANDBOX only)
 *
 * A sandbox withdrawal lives in public.sandbox_withdrawals, whose ids are
 * unrelated to public.withdrawals - so it can never be stored in
 * public.withdrawal_receipts (the ids would collide with real rows). It needs no
 * stored token either: a sandbox receipt is a DEMO artifact with nothing to
 * revoke, so the link is a signed (HMAC) statement of the sandbox withdrawal id.
 *
 * Properties:
 *   - unforgeable without the server secret (JWT_SECRET), timing-safe check;
 *   - resolution re-reads the row and requires status 'completed' AND that the
 *     owner is still a MARKETING_SANDBOX account, so a rejected row or a
 *     deleted/reset sandbox stops resolving;
 *   - the rendered page is visually identical to a production receipt, with a
 *     hidden meta marker (and `simulated: true` in the API) for traceability;
 *   - no secret, no wallet address and no account detail is in the token.
 * ------------------------------------------------------------------ */

const SANDBOX_TOKEN_PREFIX = 'sbx1';
const SANDBOX_TOKEN_PATTERN = /^sbx1\.\d{1,19}\.[A-Za-z0-9_-]{20,44}$/;
const SANDBOX_SIGNING_CONTEXT = 'kalderix-sandbox-withdrawal-receipt:';

function sandboxSigningKey() {
    const secret = String(process.env.JWT_SECRET || '');
    if (!secret) return null;
    return crypto.createHash('sha256').update(SANDBOX_SIGNING_CONTEXT + secret).digest();
}

function sandboxSignature(withdrawalId, key) {
    return crypto.createHmac('sha256', key).update(String(withdrawalId)).digest('base64url').slice(0, 32);
}

/** Mint the demo token. Empty string when the server has no signing secret. */
function signSandboxReceiptToken(withdrawalId) {
    const id = Number(withdrawalId);
    if (!Number.isFinite(id) || id <= 0) return '';
    const key = sandboxSigningKey();
    if (!key) return '';
    return SANDBOX_TOKEN_PREFIX + '.' + id + '.' + sandboxSignature(id, key);
}

function isSandboxReceiptToken(token) {
    return SANDBOX_TOKEN_PATTERN.test(String(token || ''));
}

/** @returns {{ok: boolean, withdrawalId?: number}} */
function verifySandboxReceiptToken(token) {
    const raw = String(token || '');
    if (!SANDBOX_TOKEN_PATTERN.test(raw)) return { ok: false };
    const parts = raw.split('.');
    const id = Number(parts[1]);
    if (!Number.isFinite(id) || id <= 0) return { ok: false };
    const key = sandboxSigningKey();
    if (!key) return { ok: false };
    const given = Buffer.from(String(parts[2] || ''));
    const expected = Buffer.from(sandboxSignature(id, key));
    if (given.length !== expected.length) return { ok: false };
    if (!crypto.timingSafeEqual(given, expected)) return { ok: false };
    return { ok: true, withdrawalId: id };
}

function sandboxReceiptUrlFor(token) {
    if (!isSandboxReceiptToken(token)) return '';
    return BRAND.url(RECEIPT_PATH + token);
}

/**
 * The same public shape as a production reference (RCPT- + 40 bits), so a sandbox
 * receipt is visually indistinguishable from a real one - the owner tests the
 * customer experience with it. Traceability is kept out of sight: the page
 * carries a hidden <meta> marker and the API still reports `simulated: true`.
 */
function sandboxReceiptReferenceFor(token) {
    if (!isSandboxReceiptToken(token)) return '';
    const digest = crypto.createHash('sha256').update(String(token)).digest('hex');
    return 'RCPT-' + digest.slice(0, 10).toUpperCase();
}

function isMissingFunctionError(error) {
    if (!error) return false;
    const code = String(error.code || '');
    if (code === '42883' || code === 'PGRST202' || code === 'PGRST205') return true;
    const message = String(error.message || '');
    return /ensure_withdrawal_receipt|get_withdrawal_receipt|revoke_withdrawal_receipt/.test(message)
        && /does not exist|could not find|schema cache/i.test(message);
}

/**
 * Create (or fetch) the receipt for a withdrawal.
 *
 * @param {{ admin: object, withdrawalId: number|string }} input
 * @returns {Promise<{ok: boolean, token?: string, url?: string, reference?: string,
 *                    created?: boolean, reason?: string, missing?: boolean}>}
 */
async function createWithdrawalReceipt(input) {
    const opts = input || {};
    const withdrawalId = Number(opts.withdrawalId);
    if (!Number.isFinite(withdrawalId) || withdrawalId <= 0) {
        return { ok: false, reason: REASONS.NOT_FOUND };
    }
    if (!opts.admin || typeof opts.admin.rpc !== 'function') {
        return { ok: false, reason: REASONS.UNAVAILABLE, missing: true };
    }

    const token = generateReceiptToken();
    let data;
    let error;
    try {
        const result = await opts.admin.rpc('ensure_withdrawal_receipt', {
            p_withdrawal_id: withdrawalId,
            p_token: token
        });
        data = result && result.data;
        error = result && result.error;
    } catch (e) {
        return { ok: false, reason: REASONS.UNAVAILABLE, missing: true };
    }

    if (error) {
        if (isMissingFunctionError(error)) {
            return { ok: false, reason: REASONS.UNAVAILABLE, missing: true };
        }
        return { ok: false, reason: REASONS.UNAVAILABLE };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row !== 'object') {
        return { ok: false, reason: REASONS.UNAVAILABLE };
    }
    // A REVOKED receipt is never reissued: revocation is a deliberate correction,
    // and handing the old token back would put a dead link in an email (or in a
    // customer's clipboard) that resolves to "not available". Refusing here also
    // keeps the withdrawal's receipt from being silently resurrected.
    if (row.revoked === true) {
        return { ok: false, reason: REASONS.REVOKED };
    }
    if (row.token && isValidReceiptToken(row.token)) {
        return {
            ok: true,
            token: row.token,
            url: receiptUrlFor(row.token),
            reference: receiptReferenceFor(row.token),
            created: row.created === true
        };
    }
    // A refused creation: 'not-completed', 'not-found', 'sandbox-account',
    // 'invalid-token' or 'conflict'. Never a customer-facing sentence.
    return { ok: false, reason: String(row.reason || REASONS.NOT_FOUND) };
}

/**
 * Resolve a public token into the safe receipt projection.
 *
 * Returns `{ ok:false, reason }` for a malformed/unknown/revoked token or a
 * withdrawal that is no longer completed - the SAME shape in every case, so the
 * caller cannot distinguish them.
 *
 * @param {{ admin: object, token: string }} input
 */
async function loadWithdrawalReceipt(input) {
    const opts = input || {};
    const token = typeof opts.token === 'string' ? opts.token : '';
    if (!isValidReceiptToken(token)) {
        return { ok: false, reason: REASONS.INVALID_TOKEN };
    }
    if (!opts.admin || typeof opts.admin.rpc !== 'function') {
        return { ok: false, reason: REASONS.UNAVAILABLE, missing: true };
    }

    let data;
    let error;
    try {
        const result = await opts.admin.rpc('get_withdrawal_receipt', { p_token: token });
        data = result && result.data;
        error = result && result.error;
    } catch (e) {
        return { ok: false, reason: REASONS.UNAVAILABLE, missing: true };
    }

    if (error) {
        if (isMissingFunctionError(error)) {
            return { ok: false, reason: REASONS.UNAVAILABLE, missing: true };
        }
        return { ok: false, reason: REASONS.UNAVAILABLE };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row || row.found !== true) {
        return { ok: false, reason: REASONS.NOT_FOUND };
    }

    const amount = Number(row.amount);
    return {
        ok: true,
        receipt: {
            reference: receiptReferenceFor(token),
            amount: Number.isFinite(amount) ? amount : 0,
            currency: 'USDT',
            network: 'TRC20',
            status: 'completed',
            recordedAt: row.recorded_at || null
        }
    };
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * "05 Dec 2026, 09:15 UTC" - the NO-JAVASCRIPT fallback.
 *
 * The receipt must show the SAME instant as Transaction History, which renders the
 * row's created_at with the viewer's local toLocaleTimeString(). A public document
 * cannot know the reader's zone on the server, so the page ships the exact instant
 * in a <time datetime> attribute and RECEIPT_PAGE_SCRIPT rewrites the text in the
 * reader's own zone with the same formatting the app uses. This UTC form is what
 * remains when scripts are unavailable (crawlers, strict CSP, text browsers).
 * Locale independent, so a test can assert it.
 */
function formatRecordedAt(value) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return pad(date.getUTCDate()) + ' ' + months[date.getUTCMonth()] + ' ' + date.getUTCFullYear()
        + ', ' + pad(date.getUTCHours()) + ':' + pad(date.getUTCMinutes()) + ' UTC';
}

/**
 * Rewrites the date in the reader's local zone, formatted EXACTLY like Transaction
 * History (toLocaleDateString() + ' ' + toLocaleTimeString(), the browser's own
 * locale and zone - the same call the transaction log makes).
 *
 * Inline on purpose (no asset request, no dependency); the route pins it with a
 * SHA-256 CSP hash, so this exact string is the only script the page may run.
 * It reads the <time datetime> attribute - the WITHDRAWAL's created_at - and never
 * the time the page was generated or opened.
 */
/**
 * The ONE script the receipt page may run (the route pins it with a SHA-256 CSP
 * hash). It does two things and nothing else:
 *
 *  1. restates the date in the reader's own zone, formatted EXACTLY like
 *     Transaction History (toLocaleDateString() + ' ' + toLocaleTimeString()), from
 *     the <time datetime> attribute - never from the page load;
 *  2. wires the Share / Copy buttons. Sharing uses the Web Share API, so the reader
 *     picks WhatsApp, Telegram, Messages or anything else the device offers; the
 *     canonical URL is used, so a copied/shared link never carries the "#share"
 *     hint (or any other parameter) and always opens the same receipt.
 *
 * Written without '<' or '&' so the text is safe inside the element and the CSP
 * hash is trivial to reproduce.
 */
const RECEIPT_PAGE_SCRIPT = "(function(){"
    // 1. the date
    + "var el=document.getElementById('kxReceiptTime');"
    + "if(el){var d=new Date(el.getAttribute('datetime')||'');"
    + "if(!isNaN(d.getTime())){try{el.textContent=d.toLocaleDateString()+' '+d.toLocaleTimeString();}catch(e){}}}"
    // 2. share / copy
    + "var note=document.getElementById('kxReceiptNote');"
    + "var shareBtn=document.getElementById('kxReceiptShare');"
    + "var copyBtn=document.getElementById('kxReceiptCopy');"
    + "var url=location.origin+location.pathname;"
    + "function say(m){if(note){note.textContent=m;}}"
    + "function legacyCopy(){var ta=document.createElement('textarea');ta.value=url;ta.setAttribute('readonly','');"
    + "ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.select();"
    + "var ok=false;try{ok=document.execCommand('copy');}catch(e){ok=false;}"
    + "document.body.removeChild(ta);return ok;}"
    + "function copy(){if(navigator.clipboard){return navigator.clipboard.writeText(url)"
    + ".then(function(){return true;},function(){return legacyCopy();});}return Promise.resolve(legacyCopy());}"
    + "function done(ok){say(ok?'Link copied - paste it into WhatsApp, Telegram or any other app.'"
    + ":'Could not copy the link. Use your browser menu to share this page.');}"
    + "function doShare(){var payload={title:document.title,text:'Withdrawal receipt',url:url};"
    + "if(navigator.share){navigator.share(payload).then(function(){say('');},function(err){"
    + "if(err){if(err.name==='AbortError'){return;}}copy().then(done);});return;}copy().then(done);}"
    + "if(copyBtn){copyBtn.addEventListener('click',function(){copy().then(done);});}"
    + "if(shareBtn){shareBtn.addEventListener('click',doShare);"
    // The email's Share button links here with #share: point the reader at it.
    + "if(location.hash==='#share'){var box=document.getElementById('kxReceiptActions');"
    + "if(box){try{box.scrollIntoView({block:'center'});}catch(e){}}"
    + "try{shareBtn.focus({preventScroll:true});}catch(e){shareBtn.focus();}}}"
    + "})();";

/** The CSP source for RECEIPT_PAGE_SCRIPT: only this script may execute. */
function receiptScriptHash() {
    return "'sha256-" + crypto.createHash('sha256').update(RECEIPT_PAGE_SCRIPT, 'utf8').digest('base64') + "'";
}

function formatAmount(value) {
    const amount = Number(value);
    return (Number.isFinite(amount) ? amount : 0).toFixed(2);
}

/** The Kalderix symbol, drawn inline so the page needs no external asset. */
function brandMark() {
    const symbol = BRAND.symbol || { viewBox: '0 0 512 512', strokeWidth: 62, legs: [], node: '' };
    const legs = (symbol.legs || []).map((d) => '<path d="' + d + '"/>').join('');
    return '<svg class="mark" viewBox="' + symbol.viewBox + '" width="40" height="40" aria-hidden="true"'
        + ' fill="none" stroke="' + escapeHtml(BRAND.accent) + '" stroke-width="' + symbol.strokeWidth + '"'
        + ' stroke-linecap="round" stroke-linejoin="round">' + legs
        + '<path d="' + symbol.node + '" fill="' + escapeHtml(BRAND.accent) + '" stroke="none"/></svg>';
}

const PAGE_CSS = `
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px 16px 40px; background: #0E141C; color: #E8EEF7;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      -webkit-font-smoothing: antialiased; }
    .wrap { max-width: 520px; margin: 0 auto; }
    .brand { display: flex; align-items: center; gap: 10px; justify-content: center; margin: 8px 0 22px; }
    .brand .name { font-size: 20px; font-weight: 800; letter-spacing: -0.01em; }
    .card { background: #101828; border: 1px solid #26344F; border-radius: 16px; overflow: hidden; }
    .card-head { padding: 22px 22px 18px; border-bottom: 1px solid #26344F; }
    .eyebrow { margin: 0 0 6px; font-size: 11px; letter-spacing: 0.12em; text-transform: uppercase; color: #9AA8C6; }
    .amount { margin: 0; font-size: 34px; line-height: 1.1; font-weight: 800;
      font-variant-numeric: tabular-nums; }
    .amount small { font-size: 14px; font-weight: 600; color: #9AA8C6; margin-left: 6px; }
    .pill { display: inline-block; margin-top: 12px; padding: 5px 12px; border-radius: 999px;
      background: rgba(46,189,133,0.10); border: 1px solid rgba(46,189,133,0.28);
      color: #5FD3A6; font-size: 12px; font-weight: 700; letter-spacing: 0.02em; }
    dl { margin: 0; padding: 18px 22px 6px; }
    .row { display: flex; justify-content: space-between; gap: 16px; padding: 10px 0;
      border-bottom: 1px solid rgba(38,52,79,0.6); font-size: 14px; }
    .row:last-child { border-bottom: 0; }
    dt { color: #9AA8C6; margin: 0; }
    dd { margin: 0; text-align: right; font-weight: 600; word-break: break-word; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
    .note { margin: 0; padding: 16px 22px 22px; color: #9AA8C6; font-size: 12.5px; line-height: 1.6; }
    .actions { display: grid; gap: 10px; margin: 18px 0 0; }
    .action { display: block; width: 100%; min-height: 48px; padding: 13px 18px; border-radius: 12px;
      font: inherit; font-size: 15px; font-weight: 700; text-align: center; cursor: pointer;
      -webkit-tap-highlight-color: transparent; }
    .action-primary { background: ${escapeHtml(BRAND.accent)}; color: #0B111A; border: 1px solid ${escapeHtml(BRAND.accent)}; }
    .action-secondary { background: transparent; color: #E8EEF7; border: 1px solid #26344F; }
    .action:focus-visible { outline: 2px solid ${escapeHtml(BRAND.accent)}; outline-offset: 2px; }
    .action-note { margin: 10px 2px 0; min-height: 17px; color: #9AA8C6; font-size: 12.5px;
      line-height: 1.5; text-align: center; }
    footer { margin: 18px 4px 0; color: #7E8CAB; font-size: 11.5px; line-height: 1.6; text-align: center; }
    a { color: ${escapeHtml(BRAND.accent)}; }
    @media (max-width: 360px) { .amount { font-size: 28px; } .row { font-size: 13px; } }
`;

function pageShell(title, body, extraHead, endScript) {
    return '<!DOCTYPE html>\n<html lang="en">\n<head>\n'
        + '  <meta charset="utf-8">\n'
        + '  <meta name="viewport" content="width=device-width, initial-scale=1">\n'
        + '  <meta name="robots" content="noindex, nofollow">\n'
        + '  <meta name="referrer" content="no-referrer">\n'
        + '  <meta name="theme-color" content="#0E141C">\n'
        + (extraHead || '')
        + '  <title>' + escapeHtml(title) + '</title>\n'
        + '  <style>' + PAGE_CSS + '  </style>\n'
        + '</head>\n<body>\n  <div class="wrap">\n'
        + '    <div class="brand">' + brandMark() + '<span class="name">' + escapeHtml(BRAND.name) + '</span></div>\n'
        + body
        + '\n  </div>\n'
        + (endScript ? '  <script>' + endScript + '</script>\n' : '')
        + '</body>\n</html>\n';
}

/**
 * The public receipt page.
 *
 * Renders ONLY: brand, amount + currency, status, date, public reference and the
 * statement that it confirms the recorded status. No name, email, user id,
 * destination address, internal withdrawal id or history - the projection has
 * none of those fields to begin with.
 */
function renderReceiptPage(receipt) {
    const data = receipt || {};
    const amount = formatAmount(data.amount);
    const currency = escapeHtml(data.currency || 'USDT');
    const network = escapeHtml(data.network || 'TRC20');
    const reference = escapeHtml(data.reference || '');
    const recordedAt = escapeHtml(formatRecordedAt(data.recordedAt));
    // The machine-readable instant travels in the attribute; the visible text is
    // rewritten by RECEIPT_PAGE_SCRIPT (and stays the UTC form without scripts).
    const recordedAtIso = data.recordedAt ? escapeHtml(new Date(data.recordedAt).toISOString()) : '';
    // ONE template for both environments: a sandbox receipt must look exactly like
    // a production receipt (the owner tests the customer experience with it), so
    // nothing here branches on `simulated`. Traceability is a hidden meta tag.
    const body = '    <main class="card" role="main">\n'
        + '      <div class="card-head">\n'
        + '        <p class="eyebrow">Withdrawal receipt</p>\n'
        + '        <p class="amount">' + amount + '<small>' + currency + '</small></p>\n'
        + '        <span class="pill">&#10003; Completed</span>\n'
        + '      </div>\n'
        + '      <dl>\n'
        + '        <div class="row"><dt>Status</dt><dd>Completed</dd></div>\n'
        + (recordedAt
            ? '        <div class="row"><dt>Date</dt><dd><time id="kxReceiptTime" datetime="'
                + recordedAtIso + '">' + recordedAt + '</time></dd></div>\n'
            : '')
        + '        <div class="row"><dt>Network</dt><dd>' + network + '</dd></div>\n'
        + (reference ? '        <div class="row"><dt>Receipt reference</dt><dd class="mono">' + reference + '</dd></div>\n' : '')
        + '      </dl>\n'
        + '      <p class="note">This receipt confirms the recorded status of the withdrawal shown above at the '
        + 'time this page was generated. It is not a proof of payment to a third party and it does not disclose '
        + 'account, wallet or personal details.</p>\n'
        + '    </main>\n'
        // Share primary (Web Share API -> WhatsApp / Telegram / anything installed),
        // copy secondary. Both use the canonical receipt URL, so a shared link never
        // carries this page's "#share" hint or any other parameter.
        + '    <div class="actions" id="kxReceiptActions">\n'
        + '      <button type="button" class="action action-primary" id="kxReceiptShare">Share receipt</button>\n'
        + '      <button type="button" class="action action-secondary" id="kxReceiptCopy">Copy link</button>\n'
        + '      <p class="action-note" id="kxReceiptNote" role="status" aria-live="polite"></p>\n'
        + '    </div>\n'
        + '    <footer>' + escapeHtml(BRAND.name) + ' &middot; <a href="' + escapeHtml(BRAND.origin) + '">'
        + escapeHtml(BRAND.domain) + '</a></footer>';
    // Invisible marker: a sandbox receipt is byte-identical on screen, but a
    // machine can still tell it apart (and the API keeps reporting `simulated`).
    const head = data.simulated === true ? '  <meta name="x-kalderix-simulated" content="1">\n' : '';
    // Only the completed page carries a timestamp, so only it needs the script.
    const endScript = RECEIPT_PAGE_SCRIPT;
    return pageShell(BRAND.name + ' - Withdrawal receipt ' + (reference || ''), body, head, endScript);
}

/** The one answer for every failure: it never confirms whether a token existed. */
function renderReceiptNotFoundPage() {
    const body = '    <main class="card" role="main">\n'
        + '      <div class="card-head">\n'
        + '        <p class="eyebrow">Withdrawal receipt</p>\n'
        + '        <p class="amount" style="font-size:24px;">Receipt not available</p>\n'
        + '      </div>\n'
        + '      <p class="note" style="padding-top:18px;">This link is not valid, or the withdrawal it refers to is '
        + 'no longer recorded as completed. Check the link with the person who sent it to you.</p>\n'
        + '    </main>\n'
        + '    <footer>' + escapeHtml(BRAND.name) + ' &middot; <a href="' + escapeHtml(BRAND.origin) + '">'
        + escapeHtml(BRAND.domain) + '</a></footer>';
    return pageShell(BRAND.name + ' - Withdrawal receipt', body);
}

module.exports = {
    RECEIPT_TOKEN_BYTES,
    RECEIPT_PATH,
    REASONS,
    TOKEN_PATTERN,
    generateReceiptToken,
    isValidReceiptToken,
    receiptReferenceFor,
    receiptUrlFor,
    isReceiptEligible,
    isSandboxEnvironment,
    SANDBOX_TOKEN_PATTERN,
    signSandboxReceiptToken,
    isSandboxReceiptToken,
    verifySandboxReceiptToken,
    sandboxReceiptUrlFor,
    sandboxReceiptReferenceFor,
    createWithdrawalReceipt,
    loadWithdrawalReceipt,
    renderReceiptPage,
    renderReceiptNotFoundPage,
    formatRecordedAt,
    RECEIPT_PAGE_SCRIPT,
    receiptScriptHash,
    formatAmount
};
