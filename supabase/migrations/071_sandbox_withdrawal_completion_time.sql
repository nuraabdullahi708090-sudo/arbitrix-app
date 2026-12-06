-- 071 - record WHEN a simulated withdrawal completed.
--
-- WHY: a completed sandbox withdrawal was dated by its REQUEST instant
-- (created_at), so the completion email said "Requested at ..." while the receipt
-- claimed to show the completion. The owner requires ONE instant for one
-- withdrawal on every customer surface (success message, Transaction History,
-- receipt page and downloaded PDF), rendered in Europe/Amsterdam without a zone
-- label. A completion instant cannot be derived - it has to be recorded - so the
-- lazy sandbox lifecycle and the admin status control now stamp it.
--
-- SCOPE: additive and sandbox-only. It never touches production tables, wallets,
-- balances or the simulated amounts. Existing completed rows keep NULL (their
-- completion was never recorded) and every surface falls back to created_at, the
-- same value it printed before this migration - no data is invented or rewritten.
--
-- ROLLBACK:
--   CREATE OR REPLACE FUNCTION public.sandbox_set_withdrawal_status ... (013 body)
--   DROP INDEX IF EXISTS public.idx_sandbox_withdrawals_completed;
--   ALTER TABLE public.sandbox_withdrawals DROP COLUMN IF EXISTS completed_at;

BEGIN;

ALTER TABLE public.sandbox_withdrawals
    ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

COMMENT ON COLUMN public.sandbox_withdrawals.completed_at IS
    'When the simulated payout reached status=completed. NULL while in flight and for rows completed before this column existed; readers fall back to created_at.';

CREATE INDEX IF NOT EXISTS idx_sandbox_withdrawals_completed
    ON public.sandbox_withdrawals (user_id, completed_at)
    WHERE completed_at IS NOT NULL;

-- The admin control must stamp the same instant the lazy lifecycle does, so
-- migration 013's body is re-created with ONE added column assignment (and it
-- reports the value it wrote). Everything else is byte-identical to 013.
CREATE OR REPLACE FUNCTION public.sandbox_set_withdrawal_status(
    p_user_id BIGINT,
    p_withdrawal_id BIGINT,
    p_status TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_withdrawal public.sandbox_withdrawals%ROWTYPE;
    v_completed_at TIMESTAMPTZ;
BEGIN
    PERFORM public.assert_sandbox_user(p_user_id);
    IF p_status NOT IN ('pending', 'processing', 'completed', 'rejected') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid status');
    END IF;

    -- Lock the withdrawal row so a double-reject (or reject-after-refund) can
    -- never refund twice.
    SELECT * INTO v_withdrawal FROM public.sandbox_withdrawals
    WHERE id = p_withdrawal_id AND user_id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Withdrawal not found');
    END IF;

    -- 'rejected' is TERMINAL: a refunded withdrawal can never flow back into
    -- pending/processing/completed (which would show a completed withdrawal
    -- alongside its refund).
    IF v_withdrawal.status = 'rejected' AND p_status <> 'rejected' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Rejected withdrawals are final');
    END IF;

    -- Rejection refunds the debit-at-request amount exactly once, mirroring the
    -- production admin reject flow (live_balance refund + 'Withdraw Rejected'
    -- transaction). A completed withdrawal is final and cannot be rejected;
    -- an already-rejected one is never refunded a second time.
    IF p_status = 'rejected' THEN
        IF v_withdrawal.status = 'completed' THEN
            RETURN jsonb_build_object('success', false, 'error', 'Cannot reject a completed withdrawal');
        END IF;
        IF v_withdrawal.status <> 'rejected' THEN
            UPDATE public.sandbox_wallets
            SET balance = balance + v_withdrawal.amount, updated_at = NOW()
            WHERE user_id = p_user_id;
            INSERT INTO public.sandbox_transactions (user_id, type, amount, detail)
            VALUES (p_user_id, 'Withdraw Rejected', v_withdrawal.amount,
                'SIMULATED MARKETING WITHDRAWAL REJECTED - refund');
        END IF;
    END IF;

    -- The completion INSTANT is recorded once and kept: re-sending 'completed'
    -- never moves a timestamp the customer may already have seen on a receipt.
    IF p_status = 'completed' THEN
        v_completed_at := COALESCE(v_withdrawal.completed_at, NOW());
    ELSE
        v_completed_at := NULL;
    END IF;

    UPDATE public.sandbox_withdrawals
    SET status = p_status,
        completed_at = v_completed_at
    WHERE id = p_withdrawal_id AND user_id = p_user_id;

    RETURN jsonb_build_object('success', true, 'status', p_status, 'completed_at', v_completed_at);
END;
$$;

REVOKE ALL ON FUNCTION public.sandbox_set_withdrawal_status(BIGINT, BIGINT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sandbox_set_withdrawal_status(BIGINT, BIGINT, TEXT) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sandbox_set_withdrawal_status(BIGINT, BIGINT, TEXT) TO service_role;

-- Self-check: roll back the whole migration rather than leave a partial state.
DO $$
DECLARE
    v_type TEXT;
    v_body TEXT;
BEGIN
    SELECT data_type INTO v_type
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'sandbox_withdrawals'
      AND column_name = 'completed_at';
    IF v_type IS NULL THEN
        RAISE EXCEPTION '071: sandbox_withdrawals.completed_at is missing';
    END IF;
    IF v_type <> 'timestamp with time zone' THEN
        RAISE EXCEPTION '071: sandbox_withdrawals.completed_at has type %, expected timestamp with time zone', v_type;
    END IF;

    SELECT prosrc INTO v_body
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'sandbox_set_withdrawal_status';
    IF v_body IS NULL THEN
        RAISE EXCEPTION '071: sandbox_set_withdrawal_status is missing';
    END IF;
    IF position('completed_at = v_completed_at' in v_body) = 0 THEN
        RAISE EXCEPTION '071: sandbox_set_withdrawal_status does not stamp completed_at';
    END IF;
END;
$$;

COMMIT;
