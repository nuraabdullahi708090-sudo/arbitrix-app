'use strict';

/**
 * Withdrawal transactional email.
 *
 * ONE template for both environments: the sandbox notifies the account owner
 * with the same branding, the same fields and the same wording as production
 * would, because a marketing demonstration must not diverge from the real
 * product. Only the transport (credentials) differs, never the content.
 *
 * Every value is escaped for HTML text/attribute context. The destination
 * address is customer input, so it is escaped AND masked: an email can be
 * forwarded, and the full address is not needed to recognise the request.
 */

const { BRAND } = require('./brand');
const { escapeHtml } = require('./kycEmails');

/** The platform settles withdrawals in USDT on TRON; there is no per-row column. */
const WITHDRAWAL_CURRENCY = 'USDT';
const WITHDRAWAL_NETWORK = 'TRC20';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Status labels for the values that already exist in the schema
 * (sandbox_withdrawals and withdrawals both use these). The stored values are
 * never changed here - this only decides how to print them.
 */
const STATUS_LABELS = {
    pending: 'Pending review',
    processing: 'Processing',
    // 'approved' is the production terminal SUCCESS state (the admin releases
    // the payout); the sandbox uses 'completed'. Both are printed verbatim.
    approved: 'Approved',
    completed: 'Completed',
    rejected: 'Rejected'
};

/**
 * Copy for the status-change email. Deliberately separate from the
 * "request received" template: a completion must never read as a receipt, and a
 * rejection must never read as a payout. `rejected` states that the funds were
 * returned (which the caller has already done before notifying) and never
 * claims a transfer.
 */
const STATUS_EMAIL_COPY = {
    approved: {
        subject: 'Withdrawal approved',
        heading: 'Withdrawal approved',
        intro: 'Your withdrawal request has been approved and the payout is being processed.',
        note: 'The amount has left your available balance. You can follow the withdrawal in your account under Withdrawals.'
    },
    completed: {
        subject: 'Withdrawal completed',
        heading: 'Withdrawal completed',
        intro: 'Your withdrawal has been completed and sent to the wallet address below.',
        note: 'Keep the reference above for any correspondence about this withdrawal.'
    },
    rejected: {
        subject: 'Withdrawal not completed',
        heading: 'Withdrawal not completed',
        intro: 'Your withdrawal request could not be completed. The full amount has been returned to your available balance.',
        note: 'No funds were sent for this request. If you have any questions, contact support and quote the reference above.'
    }
};

/** Statuses a status-change email may be built for. */
const STATUS_EVENTS = ['approved', 'completed', 'rejected'];

function normalizeStatus(status) {
    const raw = String(status === null || status === undefined ? '' : status).trim().toLowerCase();
    return STATUS_LABELS[raw] ? raw : 'pending';
}

function statusLabel(status) {
    return STATUS_LABELS[normalizeStatus(status)];
}

/** Fixed 2-decimal amount. Never trusts the caller's formatting. */
function formatAmount(amount) {
    const value = Number(amount);
    if (!Number.isFinite(value)) return '0.00';
    return value.toFixed(2);
}

/**
 * Withdrawal reference shown to the customer. It is the record's own primary
 * key, prefixed for readability - no new identifier is generated or stored.
 */
function withdrawalReference(id) {
    const value = String(id === null || id === undefined ? '' : id).replace(/[^0-9]/g, '');
    return value ? 'WD-' + value : 'WD';
}

/** "05 Dec 2026 09:15 UTC" - locale independent, so a test can assert it. */
function formatUtcDateTime(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return 'Not available';
    const pad = (n) => String(n).padStart(2, '0');
    return pad(date.getUTCDate()) + ' ' + MONTHS[date.getUTCMonth()] + ' ' + date.getUTCFullYear() +
        ' ' + pad(date.getUTCHours()) + ':' + pad(date.getUTCMinutes()) + ' UTC';
}

/** First 6 + last 4; anything shorter is shown as-is (it is still escaped). */
function maskAddress(address) {
    const value = String(address === null || address === undefined ? '' : address).trim();
    if (!value) return 'Not provided';
    if (value.length <= 12) return value;
    return value.slice(0, 6) + '...' + value.slice(-4);
}

function detailRow(label, value) {
    return `
              <tr>
                <td style="padding: 10px 0; border-bottom: 1px solid #eef1f5; color: #6b7280; font-size: 13px; width: 45%;">${escapeHtml(label)}</td>
                <td style="padding: 10px 0; border-bottom: 1px solid #eef1f5; color: #1f2937; font-size: 13px; font-weight: 600; text-align: right; word-break: break-word;">${escapeHtml(value)}</td>
              </tr>`;
}

/**
 * @param {{ userName?: string, amount?: number|string, id?: number|string,
 *           status?: string, createdAt?: string|Date, address?: string }} input
 * @returns {{ subject: string, html: string, text: string }}
 */
function buildWithdrawalEmail(input) {
    const opts = input || {};
    const userName = String(opts.userName || '').trim() || 'Customer';
    const amount = formatAmount(opts.amount);
    const reference = withdrawalReference(opts.id);
    const status = normalizeStatus(opts.status);
    const statusText = STATUS_LABELS[status];
    const requestedAt = formatUtcDateTime(opts.createdAt || new Date());
    const destination = maskAddress(opts.address);

    const pillBackground = status === 'rejected' ? '#FDE8E8' : status === 'completed' ? '#E7F7EF' : '#FEF3C7';
    const pillColor = status === 'rejected' ? '#B42318' : status === 'completed' ? '#047857' : '#B45309';

    const subject = 'Withdrawal request received (' + reference + ') - ' + BRAND.name;

    const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #f4f4f5;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width: 600px; margin: 0 auto; padding: 40px 20px;">
    <tr>
      <td style="background: linear-gradient(135deg, #101A26 0%, #1B2A3A 100%); border-radius: 16px 16px 0 0; padding: 36px 30px; text-align: center;">
        <h1 style="margin: 0; color: ${escapeHtml(BRAND.accent)}; font-size: 28px; font-weight: 700;">${escapeHtml(BRAND.name)}</h1>
        <p style="margin: 8px 0 0; color: #A9B7C7; font-size: 13px;">Multi-Asset Arbitrage Platform</p>
      </td>
    </tr>
    <tr>
      <td style="background-color: #ffffff; padding: 36px 30px;">
        <h2 style="margin: 0 0 12px; color: #1f2937; font-size: 22px;">Withdrawal request received</h2>
        <p style="margin: 0 0 20px; color: #4b5563; font-size: 15px; line-height: 1.6;">Dear ${escapeHtml(userName)},</p>
        <p style="margin: 0 0 24px; color: #4b5563; font-size: 15px; line-height: 1.6;">
          We have received your withdrawal request. The details are below. No further action is required from you
          at this stage - our team processes requests in the order they are received.
        </p>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin: 0 0 24px;">
          <tr>
            <td style="padding: 16px 18px; background-color: #f8fafc; border: 1px solid #e5e9f0; border-radius: 12px;">
              <p style="margin: 0 0 4px; color: #6b7280; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em;">Amount</p>
              <p style="margin: 0; color: #111827; font-size: 26px; font-weight: 700;">${escapeHtml(amount)} ${WITHDRAWAL_CURRENCY}</p>
            </td>
          </tr>
        </table>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin: 0 0 20px;">
          <tr>
            <td style="padding: 10px 0; border-bottom: 1px solid #eef1f5; color: #6b7280; font-size: 13px; width: 45%;">Status</td>
            <td style="padding: 10px 0; border-bottom: 1px solid #eef1f5; text-align: right;">
              <span style="display: inline-block; padding: 4px 10px; border-radius: 999px; background-color: ${pillBackground}; color: ${pillColor}; font-size: 12px; font-weight: 600;">${escapeHtml(statusText)}</span>
            </td>
          </tr>
${detailRow('Reference', reference)}
${detailRow('Currency', WITHDRAWAL_CURRENCY + ' (' + WITHDRAWAL_NETWORK + ')')}
${detailRow('Destination wallet', destination)}
${detailRow('Requested at', requestedAt)}
        </table>

        <p style="margin: 0 0 8px; color: #4b5563; font-size: 14px; line-height: 1.6;">
          Keep the reference above for any correspondence about this withdrawal. You can also follow its status
          in your account under Withdrawals.
        </p>
        <p style="margin: 0; color: #6b7280; font-size: 13px; line-height: 1.6;">
          If you did not request this withdrawal, contact support immediately:
          <a href="${escapeHtml(BRAND.url('/?support=1'))}" style="color: ${escapeHtml(BRAND.accent)}; text-decoration: none;">${escapeHtml(BRAND.url('/?support=1'))}</a>
        </p>
      </td>
    </tr>
    <tr>
      <td style="background-color: #f8fafc; border-radius: 0 0 16px 16px; border-top: 1px solid #e5e9f0; padding: 22px 30px; text-align: center;">
        <p style="margin: 0 0 6px; color: #6b7280; font-size: 12px;">This is an automated message about your own account.</p>
        <p style="margin: 0; color: #9ca3af; font-size: 11px; line-height: 1.6;">
          ${escapeHtml(BRAND.name)} is a trading name of ${escapeHtml(BRAND.legalName)}, registered with the
          Netherlands Chamber of Commerce (KVK ${escapeHtml(BRAND.kvk)}).
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const text = [
        'Withdrawal request received',
        '',
        'Dear ' + userName + ',',
        '',
        'We have received your withdrawal request.',
        '',
        'Amount: ' + amount + ' ' + WITHDRAWAL_CURRENCY + ' (' + WITHDRAWAL_NETWORK + ')',
        'Reference: ' + reference,
        'Status: ' + statusText,
        'Destination wallet: ' + destination,
        'Requested at: ' + requestedAt,
        '',
        'If you did not request this withdrawal, contact support: ' + BRAND.url('/?support=1'),
        '',
        BRAND.name + ' is a trading name of ' + BRAND.legalName + ' (KVK ' + BRAND.kvk + ').'
    ].join('\n');

    return { subject, html, text };
}

/**
 * The "what happened to my withdrawal" email: approved, completed or rejected.
 *
 * Only ever built from a status the database has ALREADY committed - the caller
 * notifies after the transition, and the retry path re-reads the row and checks
 * the status again, so a queued email can never announce an outcome that no
 * longer holds.
 *
 * @param {{ userName?: string, amount?: number|string, id?: number|string,
 *           status?: string, createdAt?: string|Date, processedAt?: string|Date,
 *           address?: string }} input
 * @returns {{ subject: string, html: string, text: string }}
 */
function buildWithdrawalStatusEmail(input) {
    const opts = input || {};
    const status = normalizeStatus(opts.status);
    const copy = STATUS_EMAIL_COPY[status];
    if (!copy) throw new Error('unsupported withdrawal status email: ' + status);

    const userName = String(opts.userName || '').trim() || 'Customer';
    const amount = formatAmount(opts.amount);
    const reference = withdrawalReference(opts.id);
    const statusText = STATUS_LABELS[status];
    const requestedAt = formatUtcDateTime(opts.createdAt || new Date());
    const processedAt = formatUtcDateTime(opts.processedAt || new Date());
    const destination = maskAddress(opts.address);

    const pillBackground = status === 'rejected' ? '#FDE8E8' : '#E7F7EF';
    const pillColor = status === 'rejected' ? '#B42318' : '#047857';

    const subject = copy.subject + ' (' + reference + ') - ' + BRAND.name;

    const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #f4f4f5;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width: 600px; margin: 0 auto; padding: 40px 20px;">
    <tr>
      <td style="background: linear-gradient(135deg, #101A26 0%, #1B2A3A 100%); border-radius: 16px 16px 0 0; padding: 36px 30px; text-align: center;">
        <h1 style="margin: 0; color: ${escapeHtml(BRAND.accent)}; font-size: 28px; font-weight: 700;">${escapeHtml(BRAND.name)}</h1>
        <p style="margin: 8px 0 0; color: #A9B7C7; font-size: 13px;">Multi-Asset Arbitrage Platform</p>
      </td>
    </tr>
    <tr>
      <td style="background-color: #ffffff; padding: 36px 30px;">
        <h2 style="margin: 0 0 12px; color: #1f2937; font-size: 22px;">${escapeHtml(copy.heading)}</h2>
        <p style="margin: 0 0 20px; color: #4b5563; font-size: 15px; line-height: 1.6;">Dear ${escapeHtml(userName)},</p>
        <p style="margin: 0 0 24px; color: #4b5563; font-size: 15px; line-height: 1.6;">
          ${escapeHtml(copy.intro)}
        </p>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin: 0 0 24px;">
          <tr>
            <td style="padding: 16px 18px; background-color: #f8fafc; border: 1px solid #e5e9f0; border-radius: 12px;">
              <p style="margin: 0 0 4px; color: #6b7280; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em;">Amount</p>
              <p style="margin: 0; color: #111827; font-size: 26px; font-weight: 700;">${escapeHtml(amount)} ${WITHDRAWAL_CURRENCY}</p>
            </td>
          </tr>
        </table>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin: 0 0 20px;">
          <tr>
            <td style="padding: 10px 0; border-bottom: 1px solid #eef1f5; color: #6b7280; font-size: 13px; width: 45%;">Status</td>
            <td style="padding: 10px 0; border-bottom: 1px solid #eef1f5; text-align: right;">
              <span style="display: inline-block; padding: 4px 10px; border-radius: 999px; background-color: ${pillBackground}; color: ${pillColor}; font-size: 12px; font-weight: 600;">${escapeHtml(statusText)}</span>
            </td>
          </tr>
${detailRow('Reference', reference)}
${detailRow('Currency', WITHDRAWAL_CURRENCY + ' (' + WITHDRAWAL_NETWORK + ')')}
${detailRow('Destination wallet', destination)}
${detailRow('Requested at', requestedAt)}
${detailRow('Processed at', processedAt)}
        </table>

        <p style="margin: 0 0 8px; color: #4b5563; font-size: 14px; line-height: 1.6;">${escapeHtml(copy.note)}</p>
        <p style="margin: 0; color: #6b7280; font-size: 13px; line-height: 1.6;">
          If you have any questions about this withdrawal, contact support:
          <a href="${escapeHtml(BRAND.url('/?support=1'))}" style="color: ${escapeHtml(BRAND.accent)}; text-decoration: none;">${escapeHtml(BRAND.url('/?support=1'))}</a>
        </p>
      </td>
    </tr>
    <tr>
      <td style="background-color: #f8fafc; border-radius: 0 0 16px 16px; border-top: 1px solid #e5e9f0; padding: 22px 30px; text-align: center;">
        <p style="margin: 0 0 6px; color: #6b7280; font-size: 12px;">This is an automated message about your own account.</p>
        <p style="margin: 0; color: #9ca3af; font-size: 11px; line-height: 1.6;">
          ${escapeHtml(BRAND.name)} is a trading name of ${escapeHtml(BRAND.legalName)}, registered with the
          Netherlands Chamber of Commerce (KVK ${escapeHtml(BRAND.kvk)}).
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const text = [
        copy.heading,
        '',
        'Dear ' + userName + ',',
        '',
        copy.intro,
        '',
        'Amount: ' + amount + ' ' + WITHDRAWAL_CURRENCY + ' (' + WITHDRAWAL_NETWORK + ')',
        'Reference: ' + reference,
        'Status: ' + statusText,
        'Destination wallet: ' + destination,
        'Requested at: ' + requestedAt,
        'Processed at: ' + processedAt,
        '',
        copy.note,
        '',
        'Contact support: ' + BRAND.url('/?support=1'),
        '',
        BRAND.name + ' is a trading name of ' + BRAND.legalName + ' (KVK ' + BRAND.kvk + ').'
    ].join('\n');

    return { subject, html, text };
}

module.exports = {
    WITHDRAWAL_CURRENCY,
    WITHDRAWAL_NETWORK,
    STATUS_LABELS,
    STATUS_EVENTS,
    STATUS_EMAIL_COPY,
    normalizeStatus,
    statusLabel,
    formatAmount,
    withdrawalReference,
    formatUtcDateTime,
    maskAddress,
    buildWithdrawalEmail,
    buildWithdrawalStatusEmail
};
