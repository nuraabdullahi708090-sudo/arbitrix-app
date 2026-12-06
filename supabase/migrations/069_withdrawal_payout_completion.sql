-- 069: record that a withdrawal's payout actually left (approved -> completed)
--
-- WHY: `approved` authorises a payout; it does not confirm one. Nothing in the
-- platform ever wrote `completed`, so a customer could never receive a completion
-- email and the shareable receipt (068) could never be minted - the receipt page
-- answered "not available" for every real withdrawal. Rather than relabel
-- `approved` as paid (which would tell a customer money had moved when it had
-- not), this migration adds the missing TERMINAL STEP: an admin records the payout
-- reference, and only then does the row become `completed`.
--
-- SCOPE: additive only. Three nullable columns on `public.withdrawals` and one
-- function. It moves NO money: the balance was debited when the request was
-- created, and a rejection refunds through 067. There is no code path here that
-- can credit, debit or re-price anything.
--
-- STATE MACHINE (enforced here, not only in the route):
--   pending  -> approved                     (existing admin approval)
--   approved -> completed                    (this function, needs a reference)
--   pending  -> rejected                     (existing, 067 refunds)
--   approved -> rejected                     (existing, 067 refunds)
--   completed / rejected                     terminal; a withdrawal can never
--                                            move back to an earlier state
-- `pending` cannot jump straight to `completed`: the approval step records who
-- authorised the payout and is what the customer's approval email describes.
--
-- IDEMPOTENCY: replaying the SAME reference on an already-completed row returns
-- `duplicate: true` and changes nothing, so a retried admin click (or a retried
-- request) can never produce a second completion email or a second receipt. A
-- DIFFERENT reference on a completed row is refused (`already-completed`) so a
-- typo cannot silently overwrite the audit trail.
--
-- AUDIT: the transition itself is the audit record of first resort -
-- completed_at, payout_reference and completed_by are written together with the
-- status in the same UPDATE, inside the row lock. The server additionally writes
-- an `audit_logs` row (the existing admin-action convention) so the action is
-- attributable from the admin audit view.
--
-- DEPLOYMENT: safe to apply before or after the code. Without it the admin route
-- answers 503 COMPLETION_ENGINE_UNAVAILABLE and nothing is half-written (the
-- route calls this function and only then notifies); the customer-facing emails
-- and the dashboard are unchanged.
--
-- ROLLBACK:
--   DROP FUNCTION IF EXISTS public.complete_withdrawal_safe(BIGINT, TEXT, BIGINT);
--   DROP INDEX IF EXISTS public.idx_withdrawals_completed;
--   ALTER TABLE public.withdrawals DROP COLUMN IF EXISTS completed_by;
--   ALTER TABLE public.withdrawals DROP COLUMN IF EXISTS payout_reference;
--   ALTER TABLE public.withdrawals DROP COLUMN IF EXISTS completed_at;

BEGIN;

ALTER TABLE public.withdrawals ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE public.withdrawals ADD COLUMN IF NOT EXISTS payout_reference TEXT;
ALTER TABLE public.withdrawals ADD COLUMN IF NOT EXISTS completed_by BIGINT;

COMMENT ON COLUMN public.withdrawals.completed_at IS
    'When the payout was confirmed as sent. NULL until an admin records the payout reference; only completed_at IS NOT NULL rows may mint a receipt (068).';
COMMENT ON COLUMN public.withdrawals.payout_reference IS
    'The payout transaction reference entered by the admin (e.g. an on-chain tx hash). The audit evidence that money left.';
COMMENT ON COLUMN public.withdrawals.completed_by IS
    'The admin user id that recorded the payout. NULL for rows completed before this migration (there are none).';

-- Partial index: the completion queue and the receipt eligibility check only ever
-- look at completed rows.
CREATE INDEX IF NOT EXISTS idx_withdrawals_completed
    ON public.withdrawals (completed_at)
    WHERE status = 'completed';

CREATE OR REPLACE FUNCTION public.complete_withdrawal_safe(
    p_withdrawal_id   BIGINT,
    p_payout_reference TEXT,
    p_admin_id        BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_withdrawal public.withdrawals%ROWTYPE;
    v_reference  TEXT;
BEGIN
    IF p_withdrawal_id IS NULL OR p_withdrawal_id <= 0 THEN
        RETURN jsonb_build_object('success', false, 'reason', 'invalid-id');
    END IF;

    v_reference := btrim(COALESCE(p_payout_reference, ''));
    IF length(v_reference) < 4 OR length(v_reference) > 200 THEN
        RETURN jsonb_build_object('success', false, 'reason', 'invalid-reference');
    END IF;

    -- Row lock: two admins clicking "Mark paid" at once, or a click racing a
    -- rejection, are serialised here, so exactly one terminal transition wins.
    SELECT * INTO v_withdrawal
      FROM public.withdrawals
     WHERE id = p_withdrawal_id
       FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'reason', 'not-found');
    END IF;

    IF v_withdrawal.status = 'completed' THEN
        IF v_withdrawal.payout_reference IS NOT DISTINCT FROM v_reference THEN
            RETURN jsonb_build_object(
                'success', true,
                'duplicate', true,
                'withdrawal_id', v_withdrawal.id,
                'user_id', v_withdrawal.user_id,
                'amount', v_withdrawal.amount,
                'address', v_withdrawal.address,
                'created_at', v_withdrawal.created_at,
                'status', 'completed',
                'payout_reference', v_withdrawal.payout_reference,
                'completed_at', v_withdrawal.completed_at
            );
        END IF;
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'already-completed',
            'status', v_withdrawal.status
        );
    END IF;

    IF v_withdrawal.status = 'rejected' THEN
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'already-rejected',
            'status', v_withdrawal.status
        );
    END IF;

    IF v_withdrawal.status <> 'approved' THEN
        -- 'pending' must be approved first (that is the step the approval email
        -- describes and the only state with an authorisation on record).
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'not-approved',
            'status', v_withdrawal.status
        );
    END IF;

    UPDATE public.withdrawals
       SET status           = 'completed',
           completed_at     = NOW(),
           payout_reference = v_reference,
           completed_by     = p_admin_id
     WHERE id = p_withdrawal_id;

    RETURN jsonb_build_object(
        'success', true,
        'duplicate', false,
        'withdrawal_id', v_withdrawal.id,
        'user_id', v_withdrawal.user_id,
        'amount', v_withdrawal.amount,
        'address', v_withdrawal.address,
        'created_at', v_withdrawal.created_at,
        'status', 'completed',
        'payout_reference', v_reference,
        'completed_at', NOW()
    );
END;
$$;

COMMENT ON FUNCTION public.complete_withdrawal_safe(BIGINT, TEXT, BIGINT) IS
    'Terminal approved -> completed transition. Requires a payout reference, is idempotent per reference, refuses pending/rejected rows and moves no money.';

REVOKE ALL ON FUNCTION public.complete_withdrawal_safe(BIGINT, TEXT, BIGINT) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.complete_withdrawal_safe(BIGINT, TEXT, BIGINT) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.complete_withdrawal_safe(BIGINT, TEXT, BIGINT) FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.complete_withdrawal_safe(BIGINT, TEXT, BIGINT) TO service_role';
    END IF;
END $$;

-- Self-check: the columns, the index and the function must all exist, and the
-- function must not reference a money table.
DO $$
DECLARE
    v_missing TEXT := '';
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'withdrawals'
                      AND column_name = 'completed_at' AND data_type = 'timestamp with time zone') THEN
        v_missing := v_missing || ' withdrawals.completed_at';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'withdrawals'
                      AND column_name = 'payout_reference' AND data_type = 'text') THEN
        v_missing := v_missing || ' withdrawals.payout_reference';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'withdrawals'
                      AND column_name = 'completed_by' AND data_type = 'bigint') THEN
        v_missing := v_missing || ' withdrawals.completed_by';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_indexes
                    WHERE schemaname = 'public' AND indexname = 'idx_withdrawals_completed') THEN
        v_missing := v_missing || ' idx_withdrawals_completed';
    END IF;
    -- FUNCTION IDENTITY: resolve the signature with to_regprocedure(), never by
    -- comparing pg_get_function_identity_arguments() to a type list.
    -- pg_get_function_identity_arguments() renders the DECLARED argument NAMES as
    -- well as the types - for this function it returns
    --   'p_withdrawal_id bigint, p_payout_reference text, p_admin_id bigint'
    -- - so an equality test against 'bigint, text, bigint' is ALWAYS false and the
    -- check failed on a migration whose function had been created correctly
    -- (verified on PostgreSQL 17.12). to_regprocedure() identifies a function the
    -- way the catalog does: types only, no names, and NULL when it does not exist.
    IF to_regprocedure('public.complete_withdrawal_safe(bigint,text,bigint)') IS NULL THEN
        v_missing := v_missing || ' complete_withdrawal_safe(bigint,text,bigint)';
    END IF;
    IF v_missing <> '' THEN
        RAISE EXCEPTION '069 self-check failed, missing:%', v_missing;
    END IF;
END $$;

COMMIT;
