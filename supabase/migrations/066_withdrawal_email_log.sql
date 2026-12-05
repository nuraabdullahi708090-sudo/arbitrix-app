-- ============================================================================
-- 066_withdrawal_email_log.sql
-- ============================================================================
-- Durable claim/audit row for the withdrawal notification email.
--
-- WHY THIS FILE EXISTS
--   A withdrawal request is created by an RPC that is not idempotent
--   (sandbox_request_withdrawal / the production inserts), so the application
--   cannot rely on the database to tell it "you already notified this one".
--   The email layer therefore takes ONE claim row per withdrawal, keyed by
--   `event_key` ('sandbox_withdrawal:<id>' or 'withdrawal:<id>'). The UNIQUE
--   constraint is the at-most-once guarantee: the second attempt (a retried
--   request, a refresh, a second server instance) fails with 23505 and no
--   second email is sent. The same key is also passed to Resend as an
--   Idempotency-Key, so a lost or unapplied claim table still cannot duplicate.
--
-- WHAT IT STORES
--   ids, an environment tag and a status code. NO email address, NO wallet
--   address, NO amount, NO message body: an audit row must not become a second
--   copy of customer data.
--
-- WHAT IT DOES NOT DO
--   - no change to any withdrawal table, rule, fee, minimum or status;
--   - no INSERT/UPDATE/DELETE of customer or financial rows;
--   - no storage/bucket policy change.
--
-- RETRY BOOKKEEPING (added after the first revision of this file)
--   A claim is a LEASE, not a tombstone. `attempts` counts send attempts,
--   `last_attempt_at` is the last attempt, and `next_attempt_at` is when the
--   sweeper may try again (NULL = nothing scheduled). The application:
--     * retries a `failed` row once now() >= next_attempt_at, with an
--       exponential backoff (60s, 2m, 4m ... capped at 6h) up to 5 attempts,
--       then leaves it `failed` with no next attempt (terminal);
--     * reclaims a `claimed` row once now() - updated_at > 5 minutes (the
--       lease), which is what recovers a claim abandoned by a process crash;
--     * NEVER retries a `sent` or `skipped` row - success is final.
--   The conditional UPDATE the sweeper uses is the mutual-exclusion primitive,
--   so two instances cannot both take the same row.
--
-- THIS FILE IS RE-RUNNABLE, INCLUDING OVER ITS OWN EARLIER REVISION: the table
-- is created with the columns, and the three ALTER ... ADD COLUMN IF NOT EXISTS
-- statements below add them to a table created by the previous revision of
-- this migration. Applying it twice (or over the old shape) is a no-op.
--
-- WHAT THE COLUMNS DO *NOT* ADD: no message body, no address, no recipient,
-- no amount, no provider response. The table stays ids + status codes.
--
-- ROLLBACK
--   DROP TABLE IF EXISTS public.withdrawal_email_log;
--   (Safe: the email layer degrades to the provider idempotency key alone.)
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.withdrawal_email_log (
    id BIGSERIAL PRIMARY KEY,
    event_key TEXT NOT NULL UNIQUE,
    user_id BIGINT REFERENCES public.users(id) ON DELETE CASCADE,
    environment TEXT NOT NULL DEFAULT 'PRODUCTION'
        CHECK (environment IN ('PRODUCTION', 'MARKETING_SANDBOX')),
    withdrawal_id BIGINT NOT NULL,
    status TEXT NOT NULL DEFAULT 'claimed'
        CHECK (status IN ('claimed', 'sent', 'failed', 'skipped')),
    reason TEXT,
    -- Retry bookkeeping (see the header). attempts is 1 after the first send.
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_attempt_at TIMESTAMPTZ,
    next_attempt_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Additive for a database that already ran the first revision of this file.
ALTER TABLE public.withdrawal_email_log
    ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.withdrawal_email_log
    ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;
ALTER TABLE public.withdrawal_email_log
    ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;

-- The CHECK lives on the column for a fresh create; assert it again for a table
-- that predates it, without failing a re-run.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'withdrawal_email_log_attempts_check'
          AND conrelid = 'public.withdrawal_email_log'::regclass
    ) THEN
        ALTER TABLE public.withdrawal_email_log
            ADD CONSTRAINT withdrawal_email_log_attempts_check CHECK (attempts >= 0);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_withdrawal_email_log_user
    ON public.withdrawal_email_log (user_id, created_at DESC);

-- The sweeper's two queries: due retries and abandoned claims.
CREATE INDEX IF NOT EXISTS idx_withdrawal_email_log_retry
    ON public.withdrawal_email_log (status, next_attempt_at)
    WHERE status IN ('claimed', 'failed');

ALTER TABLE public.withdrawal_email_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS withdrawal_email_log_service_all ON public.withdrawal_email_log;
CREATE POLICY withdrawal_email_log_service_all
    ON public.withdrawal_email_log
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON public.withdrawal_email_log FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.withdrawal_email_log TO service_role;

-- Sequence privileges: mirror migration 045 - the grant is skipped when the
-- sequence does not exist, so a pre-existing table with another key design
-- cannot abort the whole migration.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'withdrawal_email_log_id_seq'
          AND c.relkind = 'S'
    ) THEN
        EXECUTE 'REVOKE ALL ON SEQUENCE public.withdrawal_email_log_id_seq FROM PUBLIC, anon, authenticated';
        EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE public.withdrawal_email_log_id_seq TO service_role';
    END IF;
END $$;

COMMENT ON TABLE public.withdrawal_email_log IS
    'At-most-once claim/audit row for withdrawal notification emails. Ids and status codes only - no customer data.';
COMMENT ON COLUMN public.withdrawal_email_log.event_key IS
    'Claim key: ''<scope>:<withdrawal id>''. UNIQUE - the duplicate guard, and the Resend Idempotency-Key.';

-- Self-check: the guard is the UNIQUE constraint, so a partially applied
-- migration must roll back instead of leaving a table that allows duplicates.
DO $$
DECLARE
    v_exists BOOLEAN;
    v_unique BOOLEAN;
    v_rls BOOLEAN;
    v_attempts BOOLEAN;
    v_retry_columns BOOLEAN;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'withdrawal_email_log' AND c.relkind = 'r'
    ) INTO v_exists;
    IF NOT v_exists THEN
        RAISE EXCEPTION 'withdrawal_email_log table is missing';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM pg_constraint con
        JOIN pg_class t ON t.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'withdrawal_email_log'
          AND con.contype = 'u'
          AND pg_get_constraintdef(con.oid) LIKE '%(event_key)%'
    ) INTO v_unique;
    IF NOT v_unique THEN
        RAISE EXCEPTION 'withdrawal_email_log.event_key must be UNIQUE (the duplicate guard)';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'withdrawal_email_log'
          AND column_name = 'attempts'
          AND data_type = 'integer'
          AND is_nullable = 'NO'
    ) INTO v_attempts;
    IF NOT v_attempts THEN
        RAISE EXCEPTION 'withdrawal_email_log.attempts is required for retry bookkeeping';
    END IF;

    SELECT COUNT(*) = 2 INTO v_retry_columns
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'withdrawal_email_log'
      AND column_name IN ('last_attempt_at', 'next_attempt_at')
      AND data_type = 'timestamp with time zone';
    IF NOT v_retry_columns THEN
        RAISE EXCEPTION 'withdrawal_email_log.last_attempt_at/next_attempt_at are required for retry bookkeeping';
    END IF;

    SELECT c.relrowsecurity INTO v_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'withdrawal_email_log';
    IF v_rls IS NOT TRUE THEN
        RAISE EXCEPTION 'row level security must be enabled on withdrawal_email_log';
    END IF;
END $$;

COMMIT;
