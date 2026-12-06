-- 070: re-assert the financial RPC EXECUTE lockdown that 014 intended
--
-- WHY THIS EXISTS
-- 014_financial_rpc_execute_lockdown.sql verified its own result with
--
--   pg_get_function_identity_arguments(p.oid) = 'bigint,numeric,text,text,text,text'
--
-- pg_get_function_identity_arguments() renders the DECLARED ARGUMENT NAMES as
-- well as the types. On PostgreSQL 15.18 and 17.12 (the versions Supabase runs)
-- it returns, for these functions:
--
--   'p_user_id bigint, p_amount numeric, p_idempotency_key text, p_mode text, ...'
--
-- so the equality is ALWAYS false, the loop finds 0 matches and 014 raises
--
--   014 verification failed: record_trade_safe with identity args
--   (bigint,numeric,text,text,text,text) found 0 times (expected exactly 1)
--
-- Whether 014's REVOKEs survive that failure depends on the CLIENT, and both
-- outcomes were measured on PostgreSQL 15.18:
--
--   * per-statement runner (psql -f): every REVOKE committed as its own
--     transaction before the DO block ran, so the ACLs ARE applied even though
--     the migration reports failure.
--   * single-batch runner (the Supabase SQL editor sends the editor contents as
--     ONE multi-statement query, which PostgreSQL wraps in ONE implicit
--     transaction): the RAISE aborts that transaction, the REVOKEs roll back and
--     the functions keep PostgreSQL's default grant - EXECUTE to PUBLIC.
--
-- `record_trade_safe` is the function at risk: it is locked down by 014 ALONE
-- (021 re-locks credit_payment_safe, paymento_credit_user_safe and
-- confirm_payment_with_credit unconditionally, 050/053/054 lock their own
-- functions the same way). It debits and credits wallets.live_balance, so a
-- rolled-back 014 leaves a SECURITY DEFINER money RPC callable with the public
-- anon key.
--
-- SCOPE: EXECUTE privileges ONLY. This migration does not create, replace or
-- drop a function, does not change a signature, body, SECURITY DEFINER flag or
-- search_path, and touches no table, policy, row or balance. It is idempotent
-- and safe to run repeatedly, on any database where 009 (and ideally 006/007/008)
-- exist.
--
-- ORDER: independent of 069 (different functions). Apply it as soon as it is
-- approved; it repairs the state no matter which client applied 014.
--
-- ROLLBACK (restores PostgreSQL's default PUBLIC EXECUTE - do NOT run unless you
-- intend to re-open the anon/authenticated path):
--   REVOKE ALL ON FUNCTION public.record_trade_safe(BIGINT, DECIMAL, TEXT, TEXT, TEXT, TEXT) FROM service_role;
--   GRANT EXECUTE ON FUNCTION public.record_trade_safe(BIGINT, DECIMAL, TEXT, TEXT, TEXT, TEXT) TO PUBLIC;
--   REVOKE ALL ON FUNCTION public.credit_payment_safe(BIGINT, BIGINT, DECIMAL, TEXT, TEXT, TEXT) FROM service_role;
--   GRANT EXECUTE ON FUNCTION public.credit_payment_safe(BIGINT, BIGINT, DECIMAL, TEXT, TEXT, TEXT) TO PUBLIC;
--   REVOKE ALL ON FUNCTION public.paymento_credit_user_safe(BIGINT, BIGINT, DECIMAL, BIGINT, INTEGER) FROM service_role;
--   GRANT EXECUTE ON FUNCTION public.paymento_credit_user_safe(BIGINT, BIGINT, DECIMAL, BIGINT, INTEGER) TO PUBLIC;
--   REVOKE ALL ON FUNCTION public.paymento_credit_user_safe(BIGINT, BIGINT, DECIMAL, BIGINT, INTEGER, TEXT, TEXT, INTEGER) FROM service_role;
--   GRANT EXECUTE ON FUNCTION public.paymento_credit_user_safe(BIGINT, BIGINT, DECIMAL, BIGINT, INTEGER, TEXT, TEXT, INTEGER) TO PUBLIC;

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Prerequisites. The two functions below carry every trade and every
--    provider credit; if one is absent this is not the schema this migration
--    was written for, so stop with a clear message instead of a raw SQL error.
--    (The paymento_* overloads are locked by 021 as well, so a missing one is
--    reported and skipped rather than treated as fatal - the sweep in step 2
--    still locks whatever exists.)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    v_required TEXT[] := ARRAY[
        'public.record_trade_safe(bigint,numeric,text,text,text,text)',
        'public.credit_payment_safe(bigint,bigint,numeric,text,text,text)'
    ];
    v_optional TEXT[] := ARRAY[
        'public.paymento_credit_user_safe(bigint,bigint,numeric,bigint,integer)',
        'public.paymento_credit_user_safe(bigint,bigint,numeric,bigint,integer,text,text,integer)'
    ];
    v_sig TEXT;
BEGIN
    FOREACH v_sig IN ARRAY v_required LOOP
        IF to_regprocedure(v_sig) IS NULL THEN
            RAISE EXCEPTION '070 prerequisite missing: % (apply 009/008 first)', v_sig;
        END IF;
    END LOOP;
    FOREACH v_sig IN ARRAY v_optional LOOP
        IF to_regprocedure(v_sig) IS NULL THEN
            RAISE NOTICE '070: % is absent; it is locked by 021 too, skipping', v_sig;
        END IF;
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 1. The signatures 014 listed, written out so the target list is readable.
--    DECIMAL resolves to pg_catalog.numeric; the catalog identifies a function
--    by types only, never by parameter names.
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.record_trade_safe(BIGINT, DECIMAL, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.record_trade_safe(BIGINT, DECIMAL, TEXT, TEXT, TEXT, TEXT) TO service_role;

REVOKE EXECUTE ON FUNCTION public.credit_payment_safe(BIGINT, BIGINT, DECIMAL, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.credit_payment_safe(BIGINT, BIGINT, DECIMAL, TEXT, TEXT, TEXT) TO service_role;

-- ---------------------------------------------------------------------------
-- 2. Sweep EVERY overload of the three names, so an overload created after 014
--    (or the paymento_* pair, which may be absent) cannot keep the default
--    PUBLIC grant. anon / authenticated exist on Supabase; they are revoked only
--    when present so this file also runs on a vanilla PostgreSQL (CI harness,
--    restore rehearsal).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT p.oid
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname IN ('record_trade_safe', 'credit_payment_safe', 'paymento_credit_user_safe')
    LOOP
        -- PUBLIC first: while proacl is NULL the DEFAULT grant to PUBLIC is what
        -- makes anon/authenticated executable, so revoking only the named roles
        -- would materialise nothing and change nothing.
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', r.oid::regprocedure);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
            EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM anon', r.oid::regprocedure);
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM authenticated', r.oid::regprocedure);
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.oid::regprocedure);
        END IF;
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Self-check. Nothing here compares a rendered argument list: existence is
--    resolved with to_regprocedure() and effective privilege with
--    has_function_privilege(), which accounts for a grant inherited from PUBLIC
--    (aclexplode() over a NULL proacl would silently pass).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    v_required TEXT[] := ARRAY[
        'public.record_trade_safe(bigint,numeric,text,text,text,text)',
        'public.credit_payment_safe(bigint,bigint,numeric,text,text,text)'
    ];
    v_sig TEXT;
    v_oid OID;
    v_bad TEXT := '';
BEGIN
    FOREACH v_sig IN ARRAY v_required LOOP
        IF to_regprocedure(v_sig) IS NULL THEN
            v_bad := v_bad || ' missing:' || v_sig;
        END IF;
    END LOOP;

    -- No overload of the three names may be reachable by PUBLIC, anon or
    -- authenticated - including one created after 014 was written.
    FOR v_oid IN
        SELECT p.oid
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname IN ('record_trade_safe', 'credit_payment_safe', 'paymento_credit_user_safe')
    LOOP
        -- A NULL proacl means PostgreSQL's default grant (EXECUTE to PUBLIC) is
        -- still in force: the REVOKE never took effect.
        IF (SELECT proacl IS NULL FROM pg_proc WHERE oid = v_oid) THEN
            v_bad := v_bad || ' default-acl:' || v_oid::regprocedure;
        END IF;
        -- An explicit PUBLIC grant is the same exposure, written down.
        IF EXISTS (
            SELECT 1
              FROM pg_proc p
              CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, '{}'::aclitem[])) a
             WHERE p.oid = v_oid AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
        ) THEN
            v_bad := v_bad || ' public-grant:' || v_oid::regprocedure;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
           AND has_function_privilege('anon', v_oid, 'EXECUTE') THEN
            v_bad := v_bad || ' anon:' || v_oid::regprocedure;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
           AND has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
            v_bad := v_bad || ' authenticated:' || v_oid::regprocedure;
        END IF;
        -- The Express server calls these through the service-role client; if
        -- that path loses EXECUTE every trade and every payment fails.
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role')
           AND NOT has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
            v_bad := v_bad || ' service_role-denied:' || v_oid::regprocedure;
        END IF;
    END LOOP;

    IF v_bad <> '' THEN
        RAISE EXCEPTION '070 self-check failed:%', v_bad;
    END IF;
END $$;

COMMIT;
