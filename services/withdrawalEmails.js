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
const { formatDisplayDateTime } = require('./KxTime');

/** The platform settles withdrawals in USDT on TRON; there is no per-row column. */
const WITHDRAWAL_CURRENCY = 'USDT';
const WITHDRAWAL_NETWORK = 'TRC20';


/**
 * ONE neutral greeting for every recipient.
 *
 * The account's display name is deliberately NOT printed: it can be a sandbox
 * name ("Marketing Demo") or a placeholder, and an email is forwarded more often
 * than an in-app screen. "Dear Kalderix User," is brand-derived (so a rename
 * follows) and needs no per-recipient data, which also keeps the message the
 * same for a production customer and a marketing demonstration.
 */
function greeting() {
    return 'Dear ' + BRAND.name + ' User,';
}

/**
 * Status labels for the values that already exist in the schema
 * (sandbox_withdrawals and withdrawals both use these). The stored values are
 * never changed here - this only decides how to print them.
 */
const STATUS_LABELS = {
    pending: 'Pending review',
    processing: 'Processing',
    approved: 'Approved',
    completed: 'Completed',
    rejected: 'Rejected'
};

function normalizeStatus(status) {
    const raw = String(status === null || status === undefined ? '' : status).trim().toLowerCase();
    return STATUS_LABELS[raw] ? raw : 'pending';
}

function statusLabel(status) {
    return STATUS_LABELS[normalizeStatus(status)];
}

/** Lower-cased stored value, without the display fallback normalizeStatus applies. */
function rawStatus(status) {
    return String(status === null || status === undefined ? '' : status).trim().toLowerCase();
}

/**
 * Terminal outcomes, keyed by the stored status values that both tables use.
 *
 * `approved` maps to the historical 'completed' KIND: production used to treat
 * the admin approval as its final state, and the claim key `<id>:completed` is
 * already in customer inboxes, so the wording and the key stay as they were.
 *
 * `completed` maps to its own kind, 'paid' (migration 069). It MUST be distinct:
 * the approval email already claimed `<id>:completed`, so reusing that kind for
 * the real payout would be deduped as a duplicate and the customer would never
 * learn that the money actually left. 'rejected' is the failed terminal state in
 * both lifecycles.
 */
const TERMINAL_OUTCOMES = {
    approved: 'completed',
    completed: 'paid',
    rejected: 'rejected'
};

/** 'completed' | 'rejected' | null for a stored status value. */
function terminalOutcome(status) {
    const key = rawStatus(status);
    return Object.prototype.hasOwnProperty.call(TERMINAL_OUTCOMES, key) ? TERMINAL_OUTCOMES[key] : null;
}

function isTerminalStatus(status) {
    return terminalOutcome(status) !== null;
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
 * `userName` is accepted (callers still pass it) but INTENTIONALLY NOT printed:
 * the greeting is neutral for every recipient - see greeting() above.
 *
 * `zone` selects the customer-facing clock (services/KxTime): production is WAT
 * with a label, MARKETING_SANDBOX is Europe/Amsterdam with no label.
 *
 * @param {{ userName?: string, amount?: number|string, id?: number|string,
 *           status?: string, createdAt?: string|Date, address?: string,
 *           zone?: { timeZone: string, label: string } }} input
 * @returns {{ subject: string, html: string, text: string }}
 */
function buildWithdrawalEmail(input) {
    const opts = input || {};
    const amount = formatAmount(opts.amount);
    const reference = withdrawalReference(opts.id);
    const status = normalizeStatus(opts.status);
    const statusText = STATUS_LABELS[status];
    const requestedAt = formatDisplayDateTime(opts.createdAt || new Date(), opts.zone) || 'Not available';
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
        <p style="margin: 0 0 20px; color: #4b5563; font-size: 15px; line-height: 1.6;">${escapeHtml(greeting())}</p>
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
        <p style="margin: 0; color: #6b7280; font-size: 12px;">This is an automated message about your own account.</p>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const text = [
        'Withdrawal request received',
        '',
        greeting(),
        '',
        'We have received your withdrawal request.',
        '',
        'Amount: ' + amount + ' ' + WITHDRAWAL_CURRENCY + ' (' + WITHDRAWAL_NETWORK + ')',
        'Reference: ' + reference,
        'Status: ' + statusText,
        'Destination wallet: ' + destination,
        'Requested at: ' + requestedAt,
        '',
        'If you did not request this withdrawal, contact support: ' + BRAND.url('/?support=1')
    ].join('\n');

    return { subject, html, text };
}

/**
 * Terminal-status email: the withdrawal was approved/completed, or it was
 * rejected.
 *
 * It is a SEPARATE message from the "request received" one (its own template and
 * its own dedupe key), so a customer can receive the request confirmation first
 * and exactly one final message later. The wording never claims an on-chain
 * transfer: production's final state is the admin APPROVAL, and a rejection
 * explicitly says no funds were sent and the amount was returned.
 *
 * `receiptUrl` / `receiptReference` are rendered ONLY when the stored status is
 * 'completed' - the one state that means the withdrawal finished. 'approved'
 * authorises a payout without confirming it, and a rejected request must never
 * offer a "completed" receipt, so both are excluded here as well as in the API.
 *
 * `userName` is accepted (callers still pass it) but INTENTIONALLY NOT printed:
 * the greeting is neutral for every recipient - see greeting() above.
 *
 * The time row shows the COMPLETION instant for a completed withdrawal
 * (`completedAt`), never the request instant, so the message and the receipt it
 * links to cannot disagree; every other status keeps "Requested at". `zone`
 * selects the customer-facing clock (services/KxTime).
 *
 * @param {{ userName?: string, amount?: number|string, id?: number|string,
 *           status?: string, createdAt?: string|Date,
 *           completedAt?: string|Date|null, address?: string,
 *           receiptUrl?: string, receiptReference?: string,
 *           zone?: { timeZone: string, label: string } }} input
 * @returns {{ subject: string, html: string, text: string }}
 */
function buildWithdrawalStatusEmail(input) {
    const opts = input || {};
    const amount = formatAmount(opts.amount);
    const reference = withdrawalReference(opts.id);
    const status = rawStatus(opts.status);
    const outcome = terminalOutcome(status) || 'completed';
    const success = outcome !== 'rejected';
    const statusText = STATUS_LABELS[status] || (success ? 'Completed' : 'Rejected');
    // A completed withdrawal is dated by WHEN IT COMPLETED, not by when it was
    // requested: the receipt page prints the same instant, so the message and the
    // receipt can never show different times for the same withdrawal.
    const completedAt = status === 'completed' ? (opts.completedAt || null) : null;
    const timeLabel = completedAt ? 'Completed at' : 'Requested at';
    const requestedAt = formatDisplayDateTime(completedAt || opts.createdAt || new Date(), opts.zone) || 'Not available';
    const destination = maskAddress(opts.address);

    // A receipt link exists only for a genuinely COMPLETED withdrawal. The URL is
    // generated by the server (BRAND origin); the https + /receipt/<token> shape is
    // re-asserted here so a caller cannot inject an arbitrary destination.
    const completed = status === 'completed';
    const rawReceiptUrl = String(opts.receiptUrl || '').trim();
    const receiptPrefix = BRAND.origin + '/receipt/';
    const receiptUrl = completed
        && rawReceiptUrl.indexOf(receiptPrefix) === 0
        && /^https:\/\/[^\s]+$/.test(rawReceiptUrl)
        ? rawReceiptUrl : '';
    const receiptReference = receiptUrl ? String(opts.receiptReference || '').trim() : '';
    // The Share button opens the SAME receipt and asks the page to point at its Share
    // control. A fragment, not a query: it never reaches the server and is dropped
    // from the link the page copies or shares.
    const receiptShareUrl = receiptUrl ? receiptUrl + '#share' : '';

    const pillBackground = success ? '#E7F7EF' : '#FDE8E8';
    const pillColor = success ? '#047857' : '#B42318';

    const heading = success
        ? (status === 'approved' ? 'Withdrawal approved' : 'Withdrawal completed')
        : 'Withdrawal not completed';
    const subject = success
        ? heading + ' (' + reference + ') - ' + BRAND.name
        : 'Withdrawal not completed (' + reference + ') - ' + BRAND.name;

    // 'approved' is an AUTHORISATION, not proof of settlement: the payout is
    // executed afterwards and, historically, nothing in the stored model reported
    // delivery. The copy therefore states exactly what happened (approved for
    // payout, the balance was debited at request time) and explicitly does not
    // claim the funds have reached the wallet. 'completed' (migration 069 on the
    // production row, and the sandbox lifecycle) IS final: the admin recorded the
    // payout reference before this email was dispatched.
    const intro = !success
        ? 'Your withdrawal request was not completed, so no funds were sent. ' +
          'The amount has been returned to your available balance. The details are below.'
        : (status === 'approved'
            ? 'This is a confirmation that your withdrawal request has been approved for payout. ' +
              'Approval authorises the transfer; it does not confirm that the funds have reached the ' +
              'destination wallet. Your balance was debited when you submitted the request. ' +
              'The details are recorded below for your reference.'
            : 'This is a confirmation that your withdrawal request has been completed. ' +
              'The details are recorded below for your reference.');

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
        <h2 style="margin: 0 0 12px; color: #1f2937; font-size: 22px;">${escapeHtml(heading)}</h2>
        <p style="margin: 0 0 20px; color: #4b5563; font-size: 15px; line-height: 1.6;">${escapeHtml(greeting())}</p>
        <p style="margin: 0 0 24px; color: #4b5563; font-size: 15px; line-height: 1.6;">${escapeHtml(intro)}</p>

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
            <td style="padding: 10px 0; border-bottom: 1px solid #eef1f5; color: #6b7280; font-size: 13px; width: 45%;">Final status</td>
            <td style="padding: 10px 0; border-bottom: 1px solid #eef1f5; text-align: right;">
              <span style="display: inline-block; padding: 4px 10px; border-radius: 999px; background-color: ${pillBackground}; color: ${pillColor}; font-size: 12px; font-weight: 600;">${escapeHtml(statusText)}</span>
            </td>
          </tr>
${detailRow('Reference', reference)}
${receiptReference ? detailRow('Receipt reference', receiptReference) : ''}
${detailRow('Currency', WITHDRAWAL_CURRENCY + ' (' + WITHDRAWAL_NETWORK + ')')}
${detailRow('Destination wallet', destination)}
${detailRow(timeLabel, requestedAt)}
        </table>
${receiptUrl ? `
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin: 0 0 22px;">
          <tr>
            <td style="padding: 0 0 10px;">
              <a href="${escapeHtml(receiptUrl)}" target="_blank" rel="noopener noreferrer"
                 style="display: block; text-align: center; background-color: #3F7BE0; color: #0B111A; text-decoration: none; font-size: 15px; font-weight: 700; padding: 14px 26px; border-radius: 10px;">
                View Receipt
              </a>
            </td>
          </tr>
          <tr>
            <td style="padding: 0 0 12px;">
              <a href="${escapeHtml(receiptShareUrl)}" target="_blank" rel="noopener noreferrer"
                 style="display: block; text-align: center; background-color: #ffffff; color: #1F4FA8; text-decoration: none; font-size: 15px; font-weight: 700; padding: 13px 26px; border-radius: 10px; border: 1px solid #3F7BE0;">
                Share Receipt
              </a>
            </td>
          </tr>
          <tr>
            <td align="center" style="color: #6b7280; font-size: 12px; line-height: 1.6;">
              A permanent public receipt for this withdrawal - the amount, the date and the receipt
              reference, never your account or wallet details. Share it with WhatsApp, Telegram or any
              other app.
            </td>
          </tr>
        </table>` : ''}

        <p style="margin: 0 0 8px; color: #4b5563; font-size: 14px; line-height: 1.6;">
          Keep the reference above for any correspondence about this withdrawal. You can also follow its status
          in your account under Withdrawals.
        </p>
        <p style="margin: 0; color: #6b7280; font-size: 13px; line-height: 1.6;">
          If you have any questions, contact support:
          <a href="${escapeHtml(BRAND.url('/?support=1'))}" style="color: ${escapeHtml(BRAND.accent)}; text-decoration: none;">${escapeHtml(BRAND.url('/?support=1'))}</a>
        </p>
      </td>
    </tr>
    <tr>
      <td style="background-color: #f8fafc; border-radius: 0 0 16px 16px; border-top: 1px solid #e5e9f0; padding: 22px 30px; text-align: center;">
        <p style="margin: 0; color: #6b7280; font-size: 12px;">This is an automated message about your own account.</p>
      </td>
    </tr>
  </table>
</body>
</html>`;

    const text = [
        heading,
        '',
        greeting(),
        '',
        intro,
        '',
        'Amount: ' + amount + ' ' + WITHDRAWAL_CURRENCY + ' (' + WITHDRAWAL_NETWORK + ')',
        'Reference: ' + reference,
        ...(receiptReference ? ['Receipt reference: ' + receiptReference] : []),
        'Final status: ' + statusText,
        'Destination wallet: ' + destination,
        timeLabel + ': ' + requestedAt,
        '',
        ...(receiptUrl
            ? ['View your receipt: ' + receiptUrl, 'Share your receipt: ' + receiptShareUrl, '']
            : []),
        'Questions? Contact support: ' + BRAND.url('/?support=1')
    ].join('\n');

    return { subject, html, text };
}

module.exports = {
    WITHDRAWAL_CURRENCY,
    WITHDRAWAL_NETWORK,
    STATUS_LABELS,
    normalizeStatus,
    statusLabel,
    formatAmount,
    withdrawalReference,
    greeting,
    maskAddress,
    rawStatus,
    TERMINAL_OUTCOMES,
    terminalOutcome,
    isTerminalStatus,
    buildWithdrawalEmail,
    buildWithdrawalStatusEmail
};
