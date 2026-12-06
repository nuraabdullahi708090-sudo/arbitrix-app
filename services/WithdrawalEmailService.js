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
 * - a claim is a LEASE, not a tombstone: a transient provider failure or a
 *   process that dies mid-send must not suppress the notification forever.
 *   `failed` rows are retried after a backoff and rows left in `claimed` past
 *   `claimLeaseMs` are reclaimed. `sent` is terminal and is never retried;
 * - logs carry ids and status codes only - never an email address, never a
 *   wallet address, never an API key, never the message body.
 *
 * Delivery guarantee: AT-LEAST-ONCE for a bounded number of attempts, and never
 * more than one successful send per withdrawal in normal operation. The one
 * theoretical duplicate window is a crash AFTER the provider accepted the send
 * but BEFORE the claim was marked `sent`; the reclaimed attempt reuses the same
 * Idempotency-Key, so Resend answers with the original response instead of
 * sending again (its idempotency window, currently 24h).
 */

const { BRAND, resolveEmailSender } = require('./brand');
const { buildWithdrawalEmail, buildWithdrawalStatusEmail, terminalOutcome } = require('./withdrawalEmails');
const { displayZoneFor } = require('./KxTime');

const PRODUCTION_ENV = 'PRODUCTION';
const SANDBOX_ENV = 'MARKETING_SANDBOX';
const DEDUPE_TABLE = 'withdrawal_email_log';

/**
 * Notification kinds. `request` is the "we received your withdrawal" message
 * (event key `<scope>:<id>`, unchanged since the first revision). The two
 * terminal kinds are SEPARATE events with their own key suffix, so a customer
 * receives at most one message per transition and never a completion email in
 * place of the request one (or the reverse).
 */
const KIND_REQUEST = 'request';
const KIND_COMPLETED = 'completed';
const KIND_REJECTED = 'rejected';
// `paid` is the REAL payout completion (migration 069). It is separate from
// `completed`, which `approved` has always used, so the approval email and the
// settlement email are two events with two claim keys.
const KIND_PAID = 'paid';
const TERMINAL_KINDS = [KIND_COMPLETED, KIND_REJECTED, KIND_PAID];

function normalizeKind(kind) {
    const value = String(kind || '').trim().toLowerCase();
    return TERMINAL_KINDS.indexOf(value) !== -1 ? value : KIND_REQUEST;
}

/** `<scope>:<id>` for a request, `<scope>:<id>:<kind>` for a terminal event. */
function eventKeyFor(scope, withdrawalId, kind) {
    const base = String(scope) + ':' + String(withdrawalId);
    const normalized = normalizeKind(kind);
    return normalized === KIND_REQUEST ? base : base + ':' + normalized;
}

/**
 * Inverse of eventKeyFor. Historical rows have two parts and therefore parse
 * as `request`; the retry path uses this to pick the right template without a
 * schema change.
 */
function parseEventKey(eventKey) {
    const parts = String(eventKey || '').split(':');
    if (parts.length >= 3) {
        const kind = parts[parts.length - 1];
        if (TERMINAL_KINDS.indexOf(kind) !== -1) {
            return {
                scope: parts.slice(0, parts.length - 2).join(':'),
                withdrawalId: Number(parts[parts.length - 2]),
                kind: kind
            };
        }
    }
    return {
        scope: parts.slice(0, parts.length - 1).join(':'),
        withdrawalId: Number(parts[parts.length - 1]),
        kind: KIND_REQUEST
    };
}

/** Send attempts allowed per withdrawal (the first attempt counts as 1). */
const DEFAULT_MAX_ATTEMPTS = 5;
/** Delay before the first retry; doubles for every further attempt. */
const DEFAULT_RETRY_BASE_MS = 60 * 1000;
/** Upper bound for a single backoff step (6 hours). */
const MAX_RETRY_DELAY_MS = 6 * 60 * 60 * 1000;
/** How long a `claimed` row is considered in flight before it can be reclaimed. */
const DEFAULT_CLAIM_LEASE_MS = 5 * 60 * 1000;
/** How often the in-process sweeper looks for due rows. */
const DEFAULT_RETRY_INTERVAL_MS = 60 * 1000;
/** Delay before the first sweep after boot (recovers abandoned claims fast). */
const DEFAULT_RETRY_START_MS = 3000;
/** Rows handled per sweep, so one pass cannot run unbounded. */
const DEFAULT_RETRY_BATCH = 25;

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
    if (code === '42P01' || code === 'PGRST205') return true;
    const message = String(error.message || '');
    return /does not exist|could not find the table|schema cache/i.test(message);
}

/**
 * A missing COLUMN (an older revision of migration 066) is not a missing table:
 * the claim still works, only the retry bookkeeping is unavailable. It degrades
 * to "deliver, rely on the provider key" - never to "skip the email".
 */
function isMissingRetryColumnError(error) {
    if (!error) return false;
    const code = String(error.code || '');
    if (code === '42703' || code === 'PGRST204') return true;
    const message = String(error.message || '');
    return /attempts|next_attempt_at|last_attempt_at/.test(message) && /column|schema cache/i.test(message);
}

/** Error shape safe to persist/log: a name and an HTTP status, never a body. */
function safeErrorReason(error) {
    if (!error) return 'unknown';
    const name = error.name && /^[A-Za-z_]+$/.test(error.name) ? error.name : 'Error';
    const status = Number(error.statusCode || error.status || 0);
    return status ? name + ':' + status : name;
}

/** Exponential backoff for the attempt that just failed (1-based). */
function retryDelayMs(attempts, baseMs, maxDelayMs) {
    const base = Number(baseMs) > 0 ? Number(baseMs) : DEFAULT_RETRY_BASE_MS;
    const cap = Number(maxDelayMs) > 0 ? Number(maxDelayMs) : MAX_RETRY_DELAY_MS;
    const exponent = Math.max(0, Math.min(20, (Number(attempts) || 1) - 1));
    return Math.min(cap, base * Math.pow(2, exponent));
}

/**
 * @param {object} options
 * @param {object} options.admin - service-role Supabase client (claim/audit store)
 * @param {function} options.sendEmail - (payload, {idempotencyKey}, environment) => Promise
 * @param {function} options.configFor - (environment) => config from resolveWithdrawalEmailConfig
 * @param {object} [options.logger]
 * @param {function} [options.now]
 * @param {string} [options.table]
 * @param {number} [options.maxAttempts]
 * @param {number} [options.retryBaseMs]
 * @param {number} [options.claimLeaseMs]
 * @param {number} [options.retryIntervalMs]
 * @param {number} [options.retryBatch]
 * @param {function} [options.resolveReceipt] - ({environment, withdrawalId, status})
 *        => {url, reference} | null. Called only for a COMPLETED withdrawal, on
 *        every attempt (so a retry carries the same link: creation is idempotent).
 *        A failure here never blocks the email - it is sent without the button.
 */
function createWithdrawalEmailService(options) {
    const opts = options || {};
    const admin = opts.admin || null;
    const sendEmail = opts.sendEmail;
    const configFor = opts.configFor || function () { return { configured: false }; };
    const logger = opts.logger || console;
    const now = opts.now || function () { return new Date(); };
    const table = opts.table || DEDUPE_TABLE;
    const maxAttempts = Number(opts.maxAttempts) > 0 ? Number(opts.maxAttempts) : DEFAULT_MAX_ATTEMPTS;
    const retryBaseMs = Number(opts.retryBaseMs) > 0 ? Number(opts.retryBaseMs) : DEFAULT_RETRY_BASE_MS;
    const claimLeaseMs = Number(opts.claimLeaseMs) > 0 ? Number(opts.claimLeaseMs) : DEFAULT_CLAIM_LEASE_MS;
    const retryIntervalMs = Number(opts.retryIntervalMs) > 0 ? Number(opts.retryIntervalMs) : DEFAULT_RETRY_INTERVAL_MS;
    const retryBatch = Number(opts.retryBatch) > 0 ? Number(opts.retryBatch) : DEFAULT_RETRY_BATCH;
    const resolveReceipt = typeof opts.resolveReceipt === 'function' ? opts.resolveReceipt : null;
    const warned = Object.create(null);
    let retryTimer = null;
    let startTimer = null;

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

    function storeReady() {
        return Boolean(admin && typeof admin.from === 'function');
    }

    function isoNow() {
        return now().toISOString();
    }

    /**
     * Take the claim for a NEW withdrawal. The UNIQUE event_key is the duplicate
     * guard: a retried request finds the row and sends nothing.
     */
    async function claimInitial(eventKey, meta) {
        if (!storeReady()) return { claimed: true, degraded: 'no-store' };
        const row = {
            event_key: eventKey,
            user_id: meta.userId,
            environment: meta.environment,
            withdrawal_id: meta.withdrawalId,
            status: 'claimed'
        };
        try {
            const { error } = await admin.from(table).insert(Object.assign({}, row, {
                attempts: 1,
                last_attempt_at: isoNow()
            }));
            if (!error) return { claimed: true };
            if (String(error.code || '') === '23505') return { claimed: false, duplicate: true };

            if (isMissingRetryColumnError(error)) {
                // Older revision of the table (no retry columns): insert without
                // them so the email is still delivered.
                const retry = await admin.from(table).insert(row);
                if (!retry.error) {
                    warnOnce('no-retry-columns', 'retry bookkeeping unavailable; duplicate protection relies on the provider key', {
                        table: table, reason: 'missing-column'
                    });
                    return { claimed: true, degraded: 'missing-column' };
                }
                if (String(retry.error.code || '') === '23505') return { claimed: false, duplicate: true };
                if (isMissingTableError(retry.error)) {
                    warnOnce('missing-table', 'claim store unavailable; relying on the provider idempotency key', {
                        table: table, reason: 'missing-table'
                    });
                    return { claimed: true, degraded: 'missing-table' };
                }
                warnOnce('store-error', 'claim store error; relying on the provider idempotency key', {
                    reason: safeErrorReason(retry.error)
                });
                return { claimed: true, degraded: 'store-error' };
            }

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

    async function record(eventKey, patch) {
        if (!storeReady()) return;
        try {
            await admin
                .from(table)
                .update(Object.assign({ updated_at: isoNow() }, patch))
                .eq('event_key', eventKey);
        } catch (e) { /* the audit row is best effort */ }
    }

    /** Terminal state: nothing will retry this row. */
    async function settle(eventKey, status, reason) {
        await record(eventKey, { status: status, reason: reason || null, next_attempt_at: null });
    }

    /**
     * Retryable failure: record the reason and schedule the next attempt.
     * An attempt that exhausted the budget becomes terminal ('failed' with no
     * next_attempt_at) so the sweeper stops picking it up.
     */
    async function failAttempt(context, reason) {
        const attempts = Number(context.attempts) || 1;
        const exhausted = attempts >= maxAttempts;
        const delay = exhausted ? 0 : retryDelayMs(attempts, retryBaseMs);
        const nextIso = exhausted ? null : new Date(now().getTime() + delay).toISOString();

        await record(context.eventKey, {
            status: 'failed',
            reason: reason,
            next_attempt_at: nextIso
        });

        if (exhausted) {
            safeLog('error', 'withdrawal_email_abandoned', {
                environment: context.environment,
                userId: context.userId,
                withdrawalId: context.withdrawalId,
                attempts: attempts,
                reason: reason
            });
        } else {
            safeLog('warn', 'withdrawal_email_retry_scheduled', {
                environment: context.environment,
                userId: context.userId,
                withdrawalId: context.withdrawalId,
                attempts: attempts,
                retryInMs: delay,
                reason: reason
            });
        }
        return { sent: false, reason: 'send-failed' };
    }

    /**
     * `completed_at` is the instant the payout finished. It is OPTIONAL data: a
     * database without the column (migration 069 on `withdrawals`, migration 071
     * on `sandbox_withdrawals`) must still send the email, so the read falls back
     * to the original projection and the template keeps "Requested at".
     */
    async function loadWithdrawal(environment, withdrawalId) {
        const source = environment === SANDBOX_ENV ? 'sandbox_withdrawals' : 'withdrawals';
        const base = 'id, amount, status, address, created_at';
        let { data, error } = await admin
            .from(source)
            .select(base + ', completed_at')
            .eq('id', withdrawalId)
            .single();
        if (error && missingColumn(error, 'completed_at')) {
            ({ data, error } = await admin
                .from(source)
                .select(base)
                .eq('id', withdrawalId)
                .single());
        }
        if (error) {
            if (String(error.code || '') === 'PGRST116') return { missing: true };
            throw error;
        }
        return { row: data };
    }

    /** True when the database does not have the column (unapplied migration). */
    function missingColumn(error, column) {
        if (!error) return false;
        const code = String(error.code || '');
        if (code === '42703' || code === 'PGRST204') return true;
        return String(error.message || '').toLowerCase().indexOf(String(column).toLowerCase()) !== -1
            && /column|schema cache/i.test(String(error.message || ''));
    }

    /**
     * One delivery attempt. Never throws; every outcome settles or schedules the
     * claim row.
     */
    async function attemptDelivery(input) {
        const kind = normalizeKind(input.kind);
        const context = {
            eventKey: input.eventKey,
            userId: input.userId,
            environment: input.environment,
            withdrawalId: input.withdrawalId,
            attempts: Number(input.attempts) || 1,
            kind: kind
        };

        if (!sendEmail) return failAttempt(context, 'no-transport');

        // Recipient: the account's own registered address. Never substituted.
        let recipient = '';
        let userName = '';
        try {
            const { data, error } = await admin
                .from('users')
                .select('id, name, email')
                .eq('id', input.userId)
                .single();
            if (error) {
                if (String(error.code || '') === 'PGRST116') {
                    await settle(context.eventKey, 'skipped', 'no-recipient');
                    safeLog('warn', 'withdrawal_email_skipped', {
                        environment: context.environment, userId: context.userId,
                        withdrawalId: context.withdrawalId, reason: 'no-recipient'
                    });
                    return { sent: false, reason: 'no-recipient' };
                }
                return failAttempt(context, 'lookup-failed');
            }
            recipient = data && typeof data.email === 'string' ? data.email.trim() : '';
            userName = data && typeof data.name === 'string' ? data.name : '';
        } catch (error) {
            return failAttempt(context, 'lookup-failed');
        }

        if (!recipient) {
            await settle(context.eventKey, 'skipped', 'no-recipient');
            safeLog('warn', 'withdrawal_email_skipped', {
                environment: context.environment, userId: context.userId,
                withdrawalId: context.withdrawalId, reason: 'no-recipient'
            });
            return { sent: false, reason: 'no-recipient' };
        }

        const config = configFor(context.environment) || { configured: false };
        if (!config.configured) {
            await settle(context.eventKey, 'skipped', 'not-configured');
            safeLog('warn', 'withdrawal_email_skipped', {
                environment: context.environment, userId: context.userId,
                withdrawalId: context.withdrawalId, reason: 'not-configured'
            });
            return { sent: false, reason: 'not-configured' };
        }

        // The caller passes the freshly created row; a retry re-reads the record
        // so the email reports the CURRENT amount and status.
        let withdrawal = input.withdrawal;
        if (!withdrawal) {
            try {
                const loaded = await loadWithdrawal(context.environment, context.withdrawalId);
                if (loaded.missing) {
                    await settle(context.eventKey, 'skipped', 'withdrawal-missing');
                    safeLog('warn', 'withdrawal_email_skipped', {
                        environment: context.environment, userId: context.userId,
                        withdrawalId: context.withdrawalId, reason: 'withdrawal-missing'
                    });
                    return { sent: false, reason: 'withdrawal-missing' };
                }
                withdrawal = loaded.row;
            } catch (error) {
                return failAttempt(context, 'withdrawal-lookup-failed');
            }
        }

        // A terminal email may only be sent once the record really IS terminal:
        // a queued completion that finds the row back in flight is skipped, never
        // rendered as a success.
        if (kind !== KIND_REQUEST && !terminalOutcome(withdrawal.status)) {
            await settle(context.eventKey, 'skipped', 'not-terminal');
            safeLog('warn', 'withdrawal_email_skipped', {
                environment: context.environment, userId: context.userId,
                withdrawalId: context.withdrawalId, reason: 'not-terminal'
            });
            return { sent: false, reason: 'not-terminal' };
        }

        // A receipt link belongs to a COMPLETED withdrawal only. Resolved here, at
        // build time, so the first send and every retry embed the SAME URL (the
        // receipt is created idempotently). A receipt failure must never stop the
        // customer from being told the withdrawal finished.
        let receipt = null;
        if (kind !== KIND_REQUEST && resolveReceipt
            && String(withdrawal.status || '').trim().toLowerCase() === 'completed') {
            try {
                receipt = await resolveReceipt({
                    environment: context.environment,
                    withdrawalId: context.withdrawalId,
                    status: withdrawal.status
                });
            } catch (error) {
                receipt = null;
            }
        }

        // The display clock belongs to the RECORD's environment: production is
        // WAT (labelled), the marketing sandbox is Europe/Amsterdam (unlabelled).
        const zone = displayZoneFor(context.environment);
        const completedAt = withdrawal.completed_at || withdrawal.completedAt || null;
        const mail = kind === KIND_REQUEST
            ? buildWithdrawalEmail({
                userName: userName,
                amount: withdrawal.amount,
                id: context.withdrawalId,
                status: withdrawal.status,
                createdAt: withdrawal.created_at || withdrawal.createdAt || now(),
                address: withdrawal.address,
                zone: zone
            })
            : buildWithdrawalStatusEmail({
                userName: userName,
                amount: withdrawal.amount,
                id: context.withdrawalId,
                status: withdrawal.status,
                createdAt: withdrawal.created_at || withdrawal.createdAt || now(),
                completedAt: completedAt,
                address: withdrawal.address,
                receiptUrl: receipt && receipt.url,
                receiptReference: receipt && receipt.reference,
                zone: zone
            });

        try {
            // The Resend SDK RESOLVES with { data, error } on an API error (like
            // supabase-js) instead of throwing - a 500 must not be recorded as
            // delivered.
            const response = await sendEmail({
                from: config.from,
                to: recipient,
                subject: mail.subject,
                html: mail.html,
                text: mail.text
            }, { idempotencyKey: context.eventKey }, context.environment);

            const providerError = response && response.error;
            if (providerError) return failAttempt(context, safeErrorReason(providerError));

            await settle(context.eventKey, 'sent', null);
            safeLog('log', 'withdrawal_email_sent', {
                environment: context.environment,
                userId: context.userId,
                withdrawalId: context.withdrawalId,
                attempts: context.attempts
            });
            return { sent: true, reason: null };
        } catch (error) {
            return failAttempt(context, safeErrorReason(error));
        }
    }

    /**
     * Send the "withdrawal request received" email for an existing withdrawal.
     * Never throws; resolves with a small result object for tests/telemetry.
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
        const eventKey = eventKeyFor(scope, withdrawalId, KIND_REQUEST);

        const claimResult = await claimInitial(eventKey, {
            userId: userId,
            environment: environment,
            withdrawalId: withdrawalId
        });

        let attempts = 1;
        if (!claimResult.claimed) {
            const queued = await takeQueuedForDelivery(eventKey);
            if (!queued) {
                safeLog('log', 'withdrawal_email_duplicate', {
                    environment: environment, userId: userId, withdrawalId: withdrawalId
                });
                return { sent: false, reason: 'duplicate' };
            }
            attempts = queued.attempts;
        }

        return attemptDelivery({
            eventKey: eventKey,
            userId: userId,
            environment: environment,
            withdrawalId: withdrawalId,
            attempts: attempts,
            kind: KIND_REQUEST,
            withdrawal: withdrawal
        });
    }

    /**
     * Send the terminal-status email for a withdrawal that has just been marked
     * approved/completed (success) or rejected (failure).
     *
     * Callers invoke this ONLY after the status write succeeded, so a message is
     * never sent for a transition that did not happen. Duplicate protection is
     * the same durable claim as the request email, but keyed by kind, so the
     * request message and the final message are independent and each can be
     * delivered exactly once even if the handler is retried or two processes run
     * the same admin action.
     *
     * Never throws; resolves with a small result object for tests/telemetry.
     */
    async function notifyWithdrawalStatus(input) {
        const payload = input || {};
        const supplied = payload.withdrawal || {};
        const userId = Number(payload.userId);
        const environment = isSandboxEnvironment(payload.environment) ? SANDBOX_ENV : PRODUCTION_ENV;
        const withdrawalId = Number(payload.withdrawalId || supplied.id);
        const status = payload.status !== undefined ? payload.status : supplied.status;

        if (!Number.isFinite(userId) || userId <= 0) {
            return { sent: false, reason: 'invalid-user' };
        }
        if (!Number.isFinite(withdrawalId) || withdrawalId <= 0) {
            return { sent: false, reason: 'no-reference' };
        }

        const outcome = terminalOutcome(status);
        if (!outcome) return { sent: false, reason: 'not-terminal' };

        const scope = environment === SANDBOX_ENV ? 'sandbox_withdrawal' : 'withdrawal';
        const eventKey = eventKeyFor(scope, withdrawalId, outcome);

        const claimResult = await claimInitial(eventKey, {
            userId: userId,
            environment: environment,
            withdrawalId: withdrawalId
        });

        let attempts = 1;
        if (!claimResult.claimed) {
            // The rejection RPC queues this claim inside the refund transaction;
            // take it now so the customer is not waiting for the next sweep.
            const queued = await takeQueuedForDelivery(eventKey);
            if (!queued) {
                safeLog('log', 'withdrawal_email_duplicate', {
                    environment: environment, userId: userId, withdrawalId: withdrawalId, kind: outcome
                });
                return { sent: false, reason: 'duplicate' };
            }
            attempts = queued.attempts;
        }

        // A caller that already holds the fresh row may pass it; anything
        // incomplete (no amount) is re-read so the email can never show 0.00.
        const withdrawal = supplied && supplied.amount !== undefined ? supplied : null;

        return attemptDelivery({
            eventKey: eventKey,
            userId: userId,
            environment: environment,
            withdrawalId: withdrawalId,
            attempts: attempts,
            kind: outcome,
            withdrawal: withdrawal
        });
    }

    /**
     * Claim a row that ANOTHER writer already queued (the rejection RPC inserts
     * the claim inside the refund transaction) so the message goes out now
     * instead of waiting for the next sweep.
     *
     * Returns null when there is nothing to send: the row is terminal, its retry
     * budget is spent, it is still inside its backoff window, or another process
     * claimed it first. That is what keeps a retried admin action from sending a
     * second email or bypassing a backoff.
     *
     * @param {string} eventKey
     * @returns {Promise<{attempts:number}|null>}
     */
    async function takeQueuedForDelivery(eventKey) {
        if (!storeReady()) return null;
        try {
            const { data, error } = await admin.from(table).select('*').eq('event_key', eventKey).single();
            if (error || !data) return null;
            if (data.status === 'sent' || data.status === 'skipped') return null;
            if ((Number(data.attempts) || 0) >= maxAttempts) return null;

            const nowMs = now().getTime();
            const failedDue = data.status === 'failed'
                && (!data.next_attempt_at || new Date(data.next_attempt_at).getTime() <= nowMs);
            const abandoned = data.status === 'claimed'
                && data.updated_at
                && new Date(data.updated_at).getTime() <= (nowMs - claimLeaseMs);
            if (!failedDue && !abandoned) return null;

            const attempts = await claimForRetry(data);
            return attempts === null ? null : { attempts: attempts };
        } catch (e) {
            return null;
        }
    }

    /**
     * Atomically take over a row for a retry. The conditional UPDATE is the
     * mutual-exclusion primitive: only one process can move the row out of the
     * state it was read in, and the timestamp guard makes a second attempt a
     * no-op even if both read the same candidate.
     *
     * @returns {Promise<number|null>} the attempt number this caller owns
     */
    async function claimForRetry(row) {
        const previousStatus = String(row.status || '');
        const nextAttempts = (Number(row.attempts) || 0) + 1;
        let query = admin
            .from(table)
            .update({
                status: 'claimed',
                attempts: nextAttempts,
                last_attempt_at: isoNow(),
                updated_at: isoNow(),
                next_attempt_at: null
            })
            .eq('event_key', row.event_key)
            .eq('status', previousStatus);

        if (previousStatus === 'claimed') {
            query = query.lte('updated_at', new Date(now().getTime() - claimLeaseMs).toISOString());
        } else {
            query = query.lte('next_attempt_at', isoNow());
        }

        try {
            const { data, error } = await query.select('event_key, attempts');
            if (error) return null;
            if (!Array.isArray(data) || data.length !== 1) return null;
            return nextAttempts;
        } catch (e) {
            return null;
        }
    }

    /**
     * One retry sweep. Picks up:
     *   - `failed` rows whose backoff has elapsed (and attempts remain), and
     *   - `claimed` rows abandoned for longer than the lease (crash recovery).
     * `sent` and `skipped` rows are terminal and are never selected.
     */
    async function retryDue() {
        const result = { scanned: 0, attempted: 0, sent: 0, failed: 0, timedOut: 0, skipped: 0 };
        if (!storeReady()) return result;

        const nowIso = isoNow();
        const leaseCutoffIso = new Date(now().getTime() - claimLeaseMs).toISOString();
        const candidates = [];
        const fields = 'event_key, user_id, environment, withdrawal_id, attempts, status, updated_at, next_attempt_at';

        try {
            const { data: failedRows } = await admin
                .from(table)
                .select(fields)
                .eq('status', 'failed')
                .lte('next_attempt_at', nowIso)
                .limit(retryBatch);
            if (Array.isArray(failedRows)) candidates.push.apply(candidates, failedRows);
        } catch (e) { /* the next sweep tries again */ }

        try {
            const { data: staleRows } = await admin
                .from(table)
                .select(fields)
                .eq('status', 'claimed')
                .lte('updated_at', leaseCutoffIso)
                .limit(retryBatch);
            if (Array.isArray(staleRows)) candidates.push.apply(candidates, staleRows);
        } catch (e) { /* the next sweep tries again */ }

        result.scanned = candidates.length;
        if (!candidates.length) return result;

        for (const row of candidates) {
            const attemptsSoFar = Number(row.attempts) || 0;
            // A `failed` row at the cap is terminal - never retried again.
            if (row.status === 'failed' && attemptsSoFar >= maxAttempts) {
                result.timedOut += 1;
                await settle(row.event_key, 'failed', 'max-attempts');
                continue;
            }

            let claimedAttempts = null;
            try {
                claimedAttempts = await claimForRetry(row);
            } catch (e) {
                claimedAttempts = null;
            }
            if (claimedAttempts === null) {
                // Another process won the row (or the state changed): back off.
                continue;
            }

            result.attempted += 1;
            const parsedKey = parseEventKey(row.event_key);
            const outcome = await attemptDelivery({
                eventKey: row.event_key,
                userId: Number(row.user_id),
                environment: row.environment,
                withdrawalId: Number(row.withdrawal_id),
                attempts: claimedAttempts,
                kind: parsedKey.kind
            });
            if (outcome && outcome.sent) result.sent += 1;
            // A retry that finds the record no longer terminal (or already
            // delivered) is a SKIP, not a delivery failure: the claim is settled
            // and the sweeper will never see it again.
            else if (outcome && (outcome.reason === 'not-terminal' || outcome.reason === 'duplicate')) result.skipped += 1;
            else result.failed += 1;
        }

        if (result.attempted > 0) {
            safeLog('log', 'withdrawal_email_retry_pass', result);
        }
        return result;
    }

    /**
     * Start the in-process sweeper. The first pass runs shortly after boot so an
     * abandoned claim from a crash is recovered without waiting a full interval.
     */
    function startRetryLoop(loopOptions) {
        const loop = loopOptions || {};
        if (!storeReady() || retryTimer || startTimer) return false;
        const interval = Number(loop.intervalMs) > 0 ? Number(loop.intervalMs) : retryIntervalMs;
        const startDelay = Number(loop.startDelayMs) >= 0 ? Number(loop.startDelayMs) : DEFAULT_RETRY_START_MS;

        startTimer = setTimeout(function () {
            startTimer = null;
            retryDue().catch(function () { /* retryDue never rejects; guard anyway */ });
        }, startDelay);
        if (startTimer.unref) startTimer.unref();

        retryTimer = setInterval(function () {
            retryDue().catch(function () { /* same */ });
        }, interval);
        if (retryTimer.unref) retryTimer.unref();
        return true;
    }

    function stopRetryLoop() {
        if (startTimer) { clearTimeout(startTimer); startTimer = null; }
        if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
    }

    return {
        notifyWithdrawal: notifyWithdrawal,
        notifyWithdrawalStatus: notifyWithdrawalStatus,
        retryDue: retryDue,
        startRetryLoop: startRetryLoop,
        stopRetryLoop: stopRetryLoop,
        _internals: {
            claimInitial: claimInitial,
            takeQueuedForDelivery: takeQueuedForDelivery,
            claimForRetry: claimForRetry,
            attemptDelivery: attemptDelivery,
            safeErrorReason: safeErrorReason,
            retryDelayMs: retryDelayMs
        }
    };
}

module.exports = {
    PRODUCTION_ENV,
    SANDBOX_ENV,
    DEDUPE_TABLE,
    KIND_REQUEST,
    KIND_COMPLETED,
    KIND_REJECTED,
    KIND_PAID,
    TERMINAL_KINDS,
    normalizeKind,
    eventKeyFor,
    parseEventKey,
    DEFAULT_MAX_ATTEMPTS,
    DEFAULT_RETRY_BASE_MS,
    DEFAULT_CLAIM_LEASE_MS,
    DEFAULT_RETRY_INTERVAL_MS,
    MAX_RETRY_DELAY_MS,
    isSandboxEnvironment,
    isMissingRetryColumnError,
    resolveWithdrawalEmailConfig,
    isMissingTableError,
    safeErrorReason,
    retryDelayMs,
    createWithdrawalEmailService
};
