'use strict';

/**
 * Withdrawal notification email.
 *
 * Design rules (they matter more than the code):
 * - the recipient is ALWAYS the address registered on the account that owns the
 *   withdrawal. It is never rewritten, never replaced with a developer address
 *   and never a test mailbox - the sandbox sends the same real email to the same
 *   real person;
 * - delivery happens only after the withdrawal row exists (the caller invokes
 *   this with the id the database returned), and nothing here can fail or roll
 *   back the withdrawal: every error is caught and recorded;
 * - at most ONE email per withdrawal. A durable claim row keyed by the
 *   withdrawal id is taken before sending, and the same key is passed to Resend
 *   as an Idempotency-Key, so a retried request (or a lost claim table) cannot
 *   produce a second email;
 * - logs carry ids and status codes only - never an email address, never a
 *   wallet address, never an API key, never the message body.
 */

const { BRAND, resolveEmailSender } = require('./brand');
const { buildWithdrawalEmail } = require('./withdrawalEmails');

const PRODUCTION_ENV = 'PRODUCTION';
const SANDBOX_ENV = 'MARKETING_SANDBOX';
const DEDUPE_TABLE = 'withdrawal_email_log';

function isSandboxEnvironment(environment) {
    return String(environment || '').toUpperCase() === SANDBOX_ENV;
}

/**
 * Transport configuration for one environment.
 *
 * Separation: the sandbox reads its own RESEND key / sender when they are set
 * (SANDBOX_RESEND_API_KEY / SANDBOX_EMAIL_FROM) and otherwise falls back to the
 * platform's, so the sandbox delivers REAL mail out of the box and an operator
 * can give it separate credentials without touching production. Production only
 * ever reads the platform variables.
 *
 * @param {object} env - process.env (or a test double)
 * @param {'PRODUCTION'|'MARKETING_SANDBOX'} environment
 * @param {string} [brandName]
 * @returns {{environment: string, apiKey: string, from: string, configured: boolean, sandboxCredentials: boolean}}
 */
function resolveWithdrawalEmailConfig(env, environment, brandName) {
    const source = env || {};
    const sandbox = isSandboxEnvironment(environment);
    const sandboxKey = sandbox ? String(source.SANDBOX_RESEND_API_KEY || '').trim() : '';
    const sandboxFrom = sandbox ? String(source.SANDBOX_EMAIL_FROM || '').trim() : '';
    const apiKey = sandboxKey || String(source.RESEND_API_KEY || '').trim();
    return {
        environment: sandbox ? SANDBOX_ENV : PRODUCTION_ENV,
        apiKey: apiKey,
        from: resolveEmailSender(sandboxFrom || source.EMAIL_FROM, brandName || BRAND.name),
        configured: Boolean(apiKey),
        sandboxCredentials: Boolean(sandbox && sandboxKey)
    };
}

function isMissingTableError(error) {
    if (!error) return false;
    const code = String(error.code || '');
    if (code === '42P01' || code === 'PGRST205' || code === 'PGRST204') return true;
    const message = String(error.message || '');
    return /does not exist|could not find the table|schema cache/i.test(message);
}

/** Error shape safe to persist/log: a name and an HTTP status, never a body. */
function safeErrorReason(error) {
    if (!error) return 'unknown';
    const name = error.name && /^[A-Za-z_]+$/.test(error.name) ? error.name : 'Error';
    const status = Number(error.statusCode || error.status || 0);
    return status ? name + ':' + status : name;
}

/**
 * @param {object} options
 * @param {object} options.admin - service-role Supabase client (claim/audit store)
 * @param {function} options.sendEmail - (payload, {idempotencyKey}, environment) => Promise
 * @param {function} options.configFor - (environment) => config from resolveWithdrawalEmailConfig
 * @param {object} [options.logger]
 * @param {function} [options.now]
 * @param {string} [options.table]
 */
function createWithdrawalEmailService(options) {
    const opts = options || {};
    const admin = opts.admin || null;
    const sendEmail = opts.sendEmail;
    const configFor = opts.configFor || function () { return { configured: false }; };
    const logger = opts.logger || console;
    const now = opts.now || function () { return new Date(); };
    const table = opts.table || DEDUPE_TABLE;
    const warned = Object.create(null);

    function warnOnce(key, message, fields) {
        if (warned[key]) return;
        warned[key] = true;
        safeLog('warn', message, fields);
    }

    function safeLog(level, message, fields) {
        try {
            const payload = Object.assign({ event: message }, fields || {});
            const line = '[WithdrawalEmail] ' + message + ' ' + JSON.stringify(payload);
            if (level === 'error') logger.error(line);
            else if (level === 'warn') logger.warn(line);
            else logger.log(line);
        } catch (e) { /* logging must never break a notification */ }
    }

    function claimKey(scope, withdrawalId) {
        return scope + ':' + String(withdrawalId);
    }

    async function claim(eventKey, meta) {
        if (!admin || typeof admin.from !== 'function') {
            return { claimed: true, degraded: 'no-store' };
        }
        try {
            const { error } = await admin.from(table).insert({
                event_key: eventKey,
                user_id: meta.userId,
                environment: meta.environment,
                withdrawal_id: meta.withdrawalId,
                status: 'claimed'
            });
            if (!error) return { claimed: true };
            if (String(error.code || '') === '23505') return { claimed: false, duplicate: true };
            if (isMissingTableError(error)) {
                warnOnce('missing-table', 'claim store unavailable; relying on the provider idempotency key', {
                    table: table, reason: 'missing-table'
                });
                return { claimed: true, degraded: 'missing-table' };
            }
            warnOnce('store-error', 'claim store error; relying on the provider idempotency key', {
                reason: safeErrorReason(error)
            });
            return { claimed: true, degraded: 'store-error' };
        } catch (error) {
            warnOnce('store-throw', 'claim store threw; relying on the provider idempotency key', {
                reason: safeErrorReason(error)
            });
            return { claimed: true, degraded: 'store-error' };
        }
    }

    async function record(eventKey, status, reason) {
        if (!admin || typeof admin.from !== 'function') return;
        try {
            await admin
                .from(table)
                .update({ status: status, reason: reason || null, updated_at: now().toISOString() })
                .eq('event_key', eventKey);
        } catch (e) { /* the audit row is best effort */ }
    }

    /**
     * Send the "withdrawal request received" email for an existing withdrawal.
     * Never throws; resolve with a small result object for tests/telemetry.
     */
    async function notifyWithdrawal(input) {
        const payload = input || {};
        const withdrawal = payload.withdrawal || {};
        const userId = Number(payload.userId);
        const environment = isSandboxEnvironment(payload.environment) ? SANDBOX_ENV : PRODUCTION_ENV;
        const withdrawalId = Number(withdrawal.id);

        if (!Number.isFinite(userId) || userId <= 0) {
            return { sent: false, reason: 'invalid-user' };
        }
        if (!Number.isFinite(withdrawalId) || withdrawalId <= 0) {
            return { sent: false, reason: 'no-reference' };
        }

        const scope = environment === SANDBOX_ENV ? 'sandbox_withdrawal' : 'withdrawal';
        const eventKey = claimKey(scope, withdrawalId);
        const config = configFor(environment) || { configured: false };

        const claimResult = await claim(eventKey, {
            userId: userId,
            environment: environment,
            withdrawalId: withdrawalId
        });

        if (!claimResult.claimed) {
            safeLog('log', 'withdrawal_email_duplicate', {
                environment: environment, userId: userId, withdrawalId: withdrawalId
            });
            return { sent: false, reason: 'duplicate' };
        }

        // Recipient: the account's own registered address. Never substituted.
        let recipient = '';
        let userName = '';
        try {
            const { data } = await admin
                .from('users')
                .select('id, name, email')
                .eq('id', userId)
                .single();
            recipient = data && typeof data.email === 'string' ? data.email.trim() : '';
            userName = data && typeof data.name === 'string' ? data.name : '';
        } catch (e) {
            recipient = '';
        }

        if (!recipient) {
            await record(eventKey, 'skipped', 'no-recipient');
            safeLog('warn', 'withdrawal_email_skipped', {
                environment: environment, userId: userId, withdrawalId: withdrawalId, reason: 'no-recipient'
            });
            return { sent: false, reason: 'no-recipient' };
        }

        if (!config.configured) {
            await record(eventKey, 'skipped', 'not-configured');
            safeLog('warn', 'withdrawal_email_skipped', {
                environment: environment, userId: userId, withdrawalId: withdrawalId, reason: 'not-configured'
            });
            return { sent: false, reason: 'not-configured' };
        }

        const mail = buildWithdrawalEmail({
            userName: userName,
            amount: withdrawal.amount,
            id: withdrawalId,
            status: withdrawal.status,
            createdAt: withdrawal.createdAt || now(),
            address: withdrawal.address
        });

        try {
            // The Resend SDK RESOLVES with { data, error } on an API error
            // (like supabase-js) instead of throwing - a 500 must not be
            // recorded as delivered.
            const response = await sendEmail({
                from: config.from,
                to: recipient,
                subject: mail.subject,
                html: mail.html,
                text: mail.text
            }, { idempotencyKey: eventKey }, environment);

            const providerError = response && response.error;
            if (providerError) {
                const reason = safeErrorReason(providerError);
                await record(eventKey, 'failed', reason);
                safeLog('error', 'withdrawal_email_failed', {
                    environment: environment, userId: userId, withdrawalId: withdrawalId, reason: reason
                });
                return { sent: false, reason: 'send-failed' };
            }

            await record(eventKey, 'sent', null);
            safeLog('log', 'withdrawal_email_sent', {
                environment: environment, userId: userId, withdrawalId: withdrawalId
            });
            return { sent: true, reason: null };
        } catch (error) {
            const reason = safeErrorReason(error);
            await record(eventKey, 'failed', reason);
            safeLog('error', 'withdrawal_email_failed', {
                environment: environment, userId: userId, withdrawalId: withdrawalId, reason: reason
            });
            return { sent: false, reason: 'send-failed' };
        }
    }

    return {
        notifyWithdrawal: notifyWithdrawal,
        _internals: { claim: claim, record: record, safeErrorReason: safeErrorReason }
    };
}

module.exports = {
    PRODUCTION_ENV,
    SANDBOX_ENV,
    DEDUPE_TABLE,
    isSandboxEnvironment,
    resolveWithdrawalEmailConfig,
    isMissingTableError,
    safeErrorReason,
    createWithdrawalEmailService
};
