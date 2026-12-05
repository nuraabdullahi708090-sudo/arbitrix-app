'use strict';

/**
 * KYC transactional email bodies.
 *
 * Why this module exists: the review reason is FREE TEXT entered by an
 * administrator and it used to be interpolated straight into the HTML body
 * (the reason was concatenated straight into the `<strong>Reason:</strong>`
 * paragraph), so a reason containing markup was rendered as markup in the
 * customer's inbox. The reason is now escaped here,
 * in ONE place, and the server routes only choose which template to send.
 *
 * The same `reason` value is persisted on verification_profiles.rejection_reason
 * by KYCService.adminReview, which is what the Verification Center renders, so
 * the email and the dashboard always show the same text.
 *
 * Values are escaped for HTML TEXT and QUOTED-ATTRIBUTE contexts: `&`, `<`, `>`,
 * `"` and `'`. Nothing is sent to a template engine, so no other interpolation
 * is possible.
 */

const { BRAND } = require('./brand');

/** Escape a value for safe interpolation into HTML or an HTML attribute. */
function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function greeting(userName) {
    const name = String(userName === null || userName === undefined ? '' : userName).trim();
    return 'Dear ' + escapeHtml(name || 'User') + ',';
}

/**
 * Resubmission request. `reason` is the administrator's exact (escaped) words.
 * @param {{ userName?: string, reason?: string }} input
 * @returns {{ subject: string, html: string }}
 */
function buildResubmissionEmail(input) {
    const reason = String((input && input.reason) || '').trim();
    const subject = 'KYC Resubmission Required - ' + BRAND.name;
    const html = `
            <h2>Additional Information Required</h2>
            <p>${greeting(input && input.userName)}</p>
            <p>We need additional information to complete your identity verification.</p>
            <p><strong>Reason for resubmission:</strong> ${escapeHtml(reason)}</p>
            <p>Please log in to the Verification Center to update your documents and resubmit them for review.</p>
            <p>Best regards,<br>${escapeHtml(BRAND.name)} Team</p>
          `;
    return { subject, html };
}

/**
 * Rejection notice. Behaviour is unchanged apart from the escaping.
 * @param {{ userName?: string, reason?: string }} input
 * @returns {{ subject: string, html: string }}
 */
function buildRejectionEmail(input) {
    const reason = String((input && input.reason) || '').trim();
    const subject = 'KYC Verification Rejected - ' + BRAND.name;
    const html = `
            <h2>Verification Rejected</h2>
            <p>${greeting(input && input.userName)}</p>
            <p>Unfortunately, your identity verification has been rejected.</p>
            <p><strong>Reason:</strong> ${escapeHtml(reason)}</p>
            <p>You can resubmit your verification with corrected documents. Please ensure:</p>
            <ul>
              <li>Documents are clear and readable</li>
              <li>All information matches your submitted details</li>
              <li>Selfie clearly shows your face holding the ID</li>
            </ul>
            <p>Best regards,<br>${escapeHtml(BRAND.name)} Team</p>
          `;
    return { subject, html };
}

/**
 * Approval notice (no free text involved; the name is still escaped).
 * @param {{ userName?: string }} input
 * @returns {{ subject: string, html: string }}
 */
function buildApprovedEmail(input) {
    const subject = 'KYC Verification Approved - ' + BRAND.name;
    const html = `
            <h2>Verification Approved</h2>
            <p>${greeting(input && input.userName)}</p>
            <p>Great news! Your identity verification has been approved.</p>
            <p>You can now proceed with your withdrawals and access all platform features.</p>
            <p>Thank you for completing the verification process.</p>
            <p>Best regards,<br>${escapeHtml(BRAND.name)} Team</p>
          `;
    return { subject, html };
}

/**
 * Submission acknowledgement (no free text involved; the name is still escaped).
 * @param {{ userName?: string }} input
 * @returns {{ subject: string, html: string }}
 */
function buildSubmittedEmail(input) {
    const subject = 'KYC Verification Submitted - ' + BRAND.name;
    const html = `
            <h2>Verification Submitted</h2>
            <p>${greeting(input && input.userName)}</p>
            <p>Your identity verification has been submitted and is now pending review.</p>
            <p>Our team will review your documents within 24-48 hours. You'll receive an email notification once the review is complete.</p>
            <p>Best regards,<br>${escapeHtml(BRAND.name)} Team</p>
          `;
    return { subject, html };
}

module.exports = {
    escapeHtml,
    buildResubmissionEmail,
    buildRejectionEmail,
    buildApprovedEmail,
    buildSubmittedEmail
};
