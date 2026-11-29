-- ============================================================================
-- 062_users_preferred_language.sql
-- ============================================================================
-- Adds the account-level UI language preference:
--
--   public.users.preferred_language TEXT NULL
--     CHECK (preferred_language IS NULL OR preferred_language IN
--            ('en','es','pt','fr','ar','zh','vi'))
--
-- WHY THIS FILE EXISTS
--   public/index.html already remembers a language on the DEVICE (arbi_lang).
--   That is not enough for a signed-in customer: they choose Vietnamese on a
--   phone and get English on a laptop. This column lets PUT /api/user/language
--   store the choice per ACCOUNT, and GET /api/auth/me return it so the browser
--   can adopt it. NULL means "never chosen": the browser/device language keeps
--   deciding, exactly as before.
--
-- WHAT IT DOES *NOT* DO
--   - No INSERT/UPDATE: no customer data is touched.
--   - No money, KYC, referral, payment or support object is referenced.
--   - No RLS change: the column rides on the existing users table policies, and
--     the API only ever writes the authenticated user's own row (req.user.id),
--     never the request body's idea of who the user is.
--
-- SAFETY
--   - ADDITIVE and IDEMPOTENT (ADD COLUMN IF NOT EXISTS; the constraint is
--     dropped and re-created, which is a no-op once the target state is in place).
--   - The application does NOT require this migration: on a database without the
--     column, GET /api/auth/me reports null and PUT /api/user/language answers
--     503 language-preference-unavailable, so the browser keeps its local choice
--     and nothing breaks. Nothing is silently stored.
--   - The self-check runs INSIDE the transaction: any mismatch rolls back.
--
-- ROLLBACK:
--   ALTER TABLE public.users
--     DROP CONSTRAINT IF EXISTS users_preferred_language_check;
--   ALTER TABLE public.users DROP COLUMN IF EXISTS preferred_language;
--   (Dropping the column discards the stored choices; the browser keeps working
--   from its local arbi_lang value.)
-- ============================================================================

BEGIN;

-- 1. Pre-flight: the table must exist. This migration never creates it.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'users'
    ) THEN
        RAISE EXCEPTION '062 requires public.users (not created by this migration)';
    END IF;
END $$;

-- 2. The column. NULL = never chosen (device/browser decides).
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS preferred_language TEXT NULL;

-- 3. The vocabulary backstop. No default: an INSERT that omits the column must
--    stay NULL so "never chosen" remains distinguishable from "chose English".
ALTER TABLE public.users
    DROP CONSTRAINT IF EXISTS users_preferred_language_check;

ALTER TABLE public.users
    ADD CONSTRAINT users_preferred_language_check
    CHECK (preferred_language IS NULL OR preferred_language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'));

COMMENT ON COLUMN public.users.preferred_language IS
    'Account UI language chosen by the customer: NULL (never chosen -> browser decides) or one of en | es | pt | fr | ar | zh | vi. Display only: it changes copy, never access, balances or eligibility. Written exclusively by PUT /api/user/language for the authenticated user. Adding a language requires a new migration updating users_preferred_language_check.';

-- 4. Self-check: raise - and roll back - unless the target state is exactly in place.
DO $$
DECLARE
    v_type       TEXT;
    v_nullable   TEXT;
    v_default    TEXT;
    v_definition TEXT;
BEGIN
    SELECT c.data_type, c.is_nullable, c.column_default
      INTO v_type, v_nullable, v_default
      FROM information_schema.columns c
     WHERE c.table_schema = 'public'
       AND c.table_name = 'users'
       AND c.column_name = 'preferred_language';

    IF v_type IS NULL THEN
        RAISE EXCEPTION '062 self-check failed: users.preferred_language is missing';
    END IF;

    IF v_type <> 'text' THEN
        RAISE EXCEPTION '062 self-check failed: preferred_language has type % (expected text)', v_type;
    END IF;

    IF v_nullable <> 'YES' THEN
        RAISE EXCEPTION '062 self-check failed: preferred_language must stay nullable (is_nullable=%)', v_nullable;
    END IF;

    IF v_default IS NOT NULL THEN
        RAISE EXCEPTION '062 self-check failed: preferred_language must have no default (found %)', v_default;
    END IF;

    SELECT pg_get_constraintdef(c.oid) INTO v_definition
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'users'
       AND c.conname = 'users_preferred_language_check';

    IF v_definition IS NULL THEN
        RAISE EXCEPTION '062 self-check failed: users_preferred_language_check is missing';
    END IF;

    -- Every shipped language must be allowed, and NULL must remain storable.
    IF v_definition NOT LIKE '%en%'
       OR v_definition NOT LIKE '%es%'
       OR v_definition NOT LIKE '%pt%'
       OR v_definition NOT LIKE '%fr%'
       OR v_definition NOT LIKE '%ar%'
       OR v_definition NOT LIKE '%zh%'
       OR v_definition NOT LIKE '%vi%' THEN
        RAISE EXCEPTION '062 self-check failed: unexpected constraint definition: %', v_definition;
    END IF;

    IF v_definition NOT LIKE '%IS NULL%' THEN
        RAISE EXCEPTION '062 self-check failed: NULL must stay allowed: %', v_definition;
    END IF;

    RAISE NOTICE '062 self-check passed: users.preferred_language TEXT NULL CHECK (en/es/pt/fr/ar/zh/vi)';
END $$;

COMMIT;
