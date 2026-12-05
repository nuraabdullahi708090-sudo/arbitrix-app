-- ============================================================================
-- 067_withdrawal_reject_refund.sql
-- ============================================================================
-- ATOMIC, RECOVERABLE WITHDRAWAL REJECTION
--
-- WHY THIS FILE EXISTS
--   Rejecting a production withdrawal used to take four separate round-trips
--   from the Node process:
--
--       UPDATE withdrawals SET status = 'rejected'
--       UPDATE wallets      SET live_balance = live_balance + amount
--       INSERT INTO transactions (...)
--       UPDATE withdrawals SET status = 'pending'   -- only on a failed refund
--
--   Every one of those is a separate transaction, so a process death (a deploy,
--   an OOM kill, a dropped connection) between them left a customer with a
--   terminal `rejected` withdrawal and no refund - and the row could no longer
--   be rejected again (the route refuses a non-pending row), so the money was
--   stuck until a human repaired the database. A crash between the wallet
--   credit and the ledger row left the balance and the audit trail disagreeing.
--
--   This migration moves the whole refusal into ONE database transaction, and
--   records the refund on the withdrawal row itself so a replay is idempotent.
--
-- WHAT IT DOES
--   1. Withdrawal refund marker:
--        withdrawals.refunded_at          TIMESTAMPTZ  (NULL = no refund on record)
--        withdrawals.refund_transaction_id BIGINT      (the 'Withdraw Rejected' row)
--   2. public.reject_withdrawal_safe(p_withdrawal_id BIGINT) -> JSONB, which in a
--      single transaction:
--        - locks the withdrawal row FOR UPDATE (serialises concurrent rejects);
--        - returns `duplicate: true` when the row is already rejected AND
--          refunded_at is set (a retried/crashed request changes nothing);
--        - refuses a row that is not `pending` (`not-pending`);
--        - refuses a `rejected` row with NO refund marker
--          (`refund-state-unknown`): such a row was written by the pre-067 code
--          and refunding it again could pay twice - it needs a human audit;
--        - credits live_balance with an atomic increment (no read-modify-write);
--        - inserts the 'Withdraw Rejected' ledger row and keeps its id;
--        - sets status = 'rejected' + refunded_at + refund_transaction_id LAST;
--        - queues the rejection email in the SAME transaction when the claim
--          table from 066 exists, so a message can only exist for a refund that
--          committed, and a crash after the commit is retried by the email
--          sweeper that already runs in the web process.
--
--   Failure semantics: any error RAISES, so PostgreSQL rolls the whole thing
--   back - the withdrawal stays `pending`, the wallet is untouched, no ledger
--   row and no email exist. That is the recoverable state: the administrator can
--   reject again, and a retry is safe because nothing was applied.
--
-- WHAT IT DOES NOT DO
--   - no change to withdrawal eligibility, the minimum, the fee, the request
--     flow or the approval flow;
--   - no new withdrawal STATUS value (the CHECK constraint, the admin UI filters
--     and the API responses are untouched: pending | approved | rejected);
--   - no UPDATE/DELETE of historical rows and no backfill: rows rejected before
--     this migration keep refunded_at NULL and are reported, not guessed at;
--   - no wallet, ledger or status write outside the single function.
--
-- LEGACY ROWS (audit, read-only - run this after applying):
--   SELECT id, user_id, amount, created_at
--     FROM public.withdrawals
--    WHERE status = 'rejected' AND refunded_at IS NULL
--    ORDER BY created_at DESC;
--   A row here predates 067. Whether its refund was applied by the old code is
--   knowable only from the ledger, so it is deliberately NOT auto-refunded:
--     SELECT * FROM public.transactions
--      WHERE user_id = :user_id AND type = 'Withdraw Rejected'
--        AND amount = :amount AND created_at >= :withdrawal_created_at;
--
-- ROLLBACK
--   DROP FUNCTION IF EXISTS public.reject_withdrawal_safe(BIGINT);
--   ALTER TABLE public.withdrawals DROP COLUMN IF EXISTS refund_transaction_id;
--   ALTER TABLE public.withdrawals DROP COLUMN IF EXISTS refunded_at;
--   (The code deployed with this migration fails closed with
--   REFUND_ENGINE_UNAVAILABLE when the function is absent, so rolling back the
--   schema before the code is safe: rejections are refused, never half-applied.)
-- ============================================================================

BEGIN;

-- The withdrawals table is owned by the application and is not created by any
-- migration in this repository. Fail with a readable message instead of a
-- cryptic "relation does not exist" from the first ALTER.
DO $$
BEGIN
    IF to_regclass('public.withdrawals') IS NULL THEN
        RAISE EXCEPTION 'public.withdrawals does not exist; apply this migration to the application database';
    END IF;
    IF to_regclass('public.wallets') IS NULL THEN
        RAISE EXCEPTION 'public.wallets does not exist; apply this migration to the application database';
    END IF;
    IF to_regclass('public.transactions') IS NULL THEN
        RAISE EXCEPTION 'public.transactions does not exist; apply this migration to the application database';
    END IF;
END $$;

-- Refund marker (additive, re-runnable over its own earlier revision).
ALTER TABLE public.withdrawals
    ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;
ALTER TABLE public.withdrawals
    ADD COLUMN IF NOT EXISTS refund_transaction_id BIGINT;

COMMENT ON COLUMN public.withdrawals.refunded_at IS
    'When the rejection refund was committed. NULL on an approved/pending withdrawal, and on a rejected row written before migration 067 (audit required, never auto-refunded).';
COMMENT ON COLUMN public.withdrawals.refund_transaction_id IS
    'transactions.id of the ''Withdraw Rejected'' reversal row created by reject_withdrawal_safe().';

-- The audit query in the header walks these rows.
CREATE INDEX IF NOT EXISTS idx_withdrawals_rejected_unrefunded
    ON public.withdrawals (created_at DESC)
    WHERE status = 'rejected' AND refunded_at IS NULL;

-- ----------------------------------------------------------------------------
-- The refund itself.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reject_withdrawal_safe(p_withdrawal_id BIGINT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_withdrawal public.withdrawals%ROWTYPE;
    v_amount     NUMERIC;
    v_balance    NUMERIC;
    v_tx_id      BIGINT;
    v_email_key  TEXT;
BEGIN
    IF p_withdrawal_id IS NULL OR p_withdrawal_id <= 0 THEN
        RETURN jsonb_build_object('success', false, 'reason', 'invalid-id');
    END IF;

    -- Row lock: a concurrent reject (two admins, or an admin plus a retry) waits
    -- here and then sees the committed state below, so only ONE of them can
    -- credit the wallet.
    SELECT * INTO v_withdrawal
      FROM public.withdrawals
     WHERE id = p_withdrawal_id
       FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'reason', 'not-found');
    END IF;

    -- Idempotent replay. The pair (status='rejected', refunded_at NOT NULL) is
    -- written in one transaction, so it means "the money went back".
    IF v_withdrawal.status = 'rejected' THEN
        IF v_withdrawal.refunded_at IS NOT NULL THEN
            RETURN jsonb_build_object(
                'success', true,
                'duplicate', true,
                'withdrawal_id', v_withdrawal.id,
                'user_id', v_withdrawal.user_id,
                'amount', v_withdrawal.amount,
                'status', 'rejected',
                -- Returned so the caller can render the SAME email it would have
                -- rendered from the row (masked destination + request date).
                'address', v_withdrawal.address,
                'created_at', v_withdrawal.created_at,
                'balance', NULL
            );
        END IF;
        -- Rejected by the pre-067 code path: refund state unknown. Refunding now
        -- could pay the customer twice; refusing keeps the money error visible.
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'refund-state-unknown',
            'withdrawal_id', v_withdrawal.id,
            'status', 'rejected'
        );
    END IF;

    IF v_withdrawal.status <> 'pending' THEN
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'not-pending',
            'withdrawal_id', v_withdrawal.id,
            'status', v_withdrawal.status
        );
    END IF;

    -- The amount that was debited at request time, unchanged (no rounding: the
    -- wallet column owns the precision).
    v_amount := COALESCE(v_withdrawal.amount, 0);
    IF v_amount <= 0 THEN
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'invalid-amount',
            'withdrawal_id', v_withdrawal.id
        );
    END IF;

    -- 1. Wallet credit: a single atomic increment. A row lock is implicit, so no
    --    concurrent trade can be overwritten (the old JS helper read, computed
    --    and wrote, losing any update that landed in between).
    UPDATE public.wallets
       SET live_balance = COALESCE(live_balance, 0) + v_amount
     WHERE user_id = v_withdrawal.user_id
     RETURNING live_balance INTO v_balance;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'wallet-missing',
            'withdrawal_id', v_withdrawal.id
        );
    END IF;

    -- 2. Ledger row: the audit record of the reversal. Kept identical to the
    --    row the previous code wrote ('Rejected withdrawal refund').
    INSERT INTO public.transactions (user_id, type, amount, detail)
    VALUES (v_withdrawal.user_id, 'Withdraw Rejected', v_amount, 'Rejected withdrawal refund')
    RETURNING id INTO v_tx_id;

    -- 3. Terminal status + refund marker LAST, guarded on the state that was
    --    locked. If anything else moved the row the exception rolls back the
    --    credit too.
    UPDATE public.withdrawals
       SET status = 'rejected',
           refunded_at = NOW(),
           refund_transaction_id = v_tx_id
     WHERE id = v_withdrawal.id
       AND status = 'pending'
       AND refunded_at IS NULL;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'withdrawal % changed while locked', v_withdrawal.id;
    END IF;

    -- 4. Queue the customer's rejection email in the SAME transaction when the
    --    066 claim table exists. A claim row therefore exists only if the refund
    --    committed; a crash after this commit is recovered by the email sweeper
    --    (WithdrawalEmailService.startRetryLoop, every 60s) or delivered at once
    --    by the route. A missing/broken email table must NEVER block the money,
    --    so the enqueue is a guarded sub-block.
    IF to_regclass('public.withdrawal_email_log') IS NOT NULL THEN
        BEGIN
            v_email_key := 'withdrawal:' || v_withdrawal.id::text || ':rejected';
            INSERT INTO public.withdrawal_email_log
                (event_key, user_id, environment, withdrawal_id, status, reason,
                 attempts, last_attempt_at, next_attempt_at)
            VALUES
                (v_email_key, v_withdrawal.user_id, 'PRODUCTION', v_withdrawal.id,
                 'failed', 'enqueued', 0, NOW(), NOW() - INTERVAL '1 second')
            ON CONFLICT (event_key) DO NOTHING;
        EXCEPTION WHEN OTHERS THEN
            RAISE WARNING 'withdrawal % rejection email could not be queued: %',
                v_withdrawal.id, SQLERRM;
        END;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'duplicate', false,
        'withdrawal_id', v_withdrawal.id,
        'user_id', v_withdrawal.user_id,
        'amount', v_amount,
        'status', 'rejected',
        'address', v_withdrawal.address,
        'created_at', v_withdrawal.created_at,
        'balance', v_balance,
        'transaction_id', v_tx_id
    );
END;
$$;

-- Only the server (service role) may reject/refund a withdrawal.
REVOKE ALL ON FUNCTION public.reject_withdrawal_safe(BIGINT) FROM PUBLIC;
DO $$
BEGIN
    IF to_regrole('anon') IS NOT NULL THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.reject_withdrawal_safe(BIGINT) FROM anon';
    END IF;
    IF to_regrole('authenticated') IS NOT NULL THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.reject_withdrawal_safe(BIGINT) FROM authenticated';
    END IF;
    IF to_regrole('service_role') IS NOT NULL THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.reject_withdrawal_safe(BIGINT) TO service_role';
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- Self-check: fail (and roll back) unless the whole contract is in place.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_fn     REGPROCEDURE := to_regprocedure('public.reject_withdrawal_safe(bigint)');
    v_def    TEXT;
    v_secdef BOOLEAN;
    v_config TEXT[];
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'withdrawals'
           AND column_name = 'refunded_at' AND data_type = 'timestamp with time zone'
    ) THEN
        RAISE EXCEPTION 'withdrawals.refunded_at is missing or has the wrong type';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'withdrawals'
           AND column_name = 'refund_transaction_id' AND data_type = 'bigint'
    ) THEN
        RAISE EXCEPTION 'withdrawals.refund_transaction_id is missing or has the wrong type';
    END IF;

    IF v_fn IS NULL THEN
        RAISE EXCEPTION 'public.reject_withdrawal_safe(bigint) is missing';
    END IF;

    SELECT p.prosecdef, p.proconfig, pg_get_functiondef(p.oid)
      INTO v_secdef, v_config, v_def
      FROM pg_proc p
     WHERE p.oid = v_fn;

    IF NOT v_secdef THEN
        RAISE EXCEPTION 'reject_withdrawal_safe must be SECURITY DEFINER';
    END IF;
    IF v_config IS NULL OR NOT EXISTS (
        SELECT 1 FROM unnest(v_config) AS setting
         WHERE setting LIKE 'search_path=%public%'
    ) THEN
        RAISE EXCEPTION 'reject_withdrawal_safe must pin search_path';
    END IF;
    IF v_def NOT LIKE '%refunded_at IS NOT NULL%'
       OR v_def NOT LIKE '%FOR UPDATE%'
       OR v_def NOT LIKE '%Withdraw Rejected%'
       OR v_def NOT LIKE '%live_balance = COALESCE(live_balance, 0) + v_amount%' THEN
        RAISE EXCEPTION 'reject_withdrawal_safe body lost a required invariant';
    END IF;

    IF to_regrole('anon') IS NOT NULL
       AND has_function_privilege('anon', v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'anon must not be able to reject withdrawals';
    END IF;
    IF to_regrole('authenticated') IS NOT NULL
       AND has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'authenticated must not be able to reject withdrawals';
    END IF;
    IF to_regrole('service_role') IS NOT NULL
       AND NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'service_role must be able to reject withdrawals';
    END IF;
END $$;

COMMIT;
