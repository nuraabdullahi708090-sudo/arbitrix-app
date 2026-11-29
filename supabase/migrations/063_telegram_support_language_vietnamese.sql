-- ============================================================================
-- 063_telegram_support_language_vietnamese.sql
-- ============================================================================
-- Widen the Telegram support language vocabulary by Vietnamese:
--
--   before: CHECK (language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh'))  - migration 060
--   after:  CHECK (language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'))
--
-- WHY THIS FILE EXISTS
--   services/telegram-i18n.js now ships a Vietnamese dictionary and /language offers
--   it, so the customer's choice must be storable. Without this migration the write
--   fails with 23514 (check violation), the webhook answers 500 and Telegram retries,
--   while the customer believes the language was set - the same class of bug
--   migrations 032 and 060 document.
--
-- WHAT IT DOES *NOT* DO
--   - No INSERT/UPDATE/DELETE: no customer data is rewritten. A row is only copied
--     forward by being valid under the wider constraint.
--   - The column stays TEXT NOT NULL DEFAULT 'en'; the default is re-asserted, never
--     changed.
--   - No money object is touched: this table holds one row per support chat.
--
-- SAFETY
--   - ADDITIVE and IDEMPOTENT: dropping then re-creating the constraint is a no-op
--     once the target state is in place.
--   - A pre-flight RAISES (changing nothing) if a stored value is NULL or not in the
--     wider vocabulary, naming the count and one example, so a human resolves it.
--   - The self-check runs INSIDE the transaction, so any mismatch rolls back.
--
-- ROLLBACK (only valid while no row uses 'vi' - check first):
--   ALTER TABLE public.telegram_support_conversations
--     DROP CONSTRAINT IF EXISTS telegram_support_conversations_language_check;
--   ALTER TABLE public.telegram_support_conversations
--     ADD CONSTRAINT telegram_support_conversations_language_check
--     CHECK (language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh'));
--   Re-point Vietnamese rows at a supported language first; this migration never
--   rewrites data.
-- ============================================================================

BEGIN;

-- 1. Pre-flight: refuse to continue - changing NOTHING - if the stored data cannot
--    satisfy the wider vocabulary.
DO $$
DECLARE
    v_null_count INTEGER;
    v_bad_count  INTEGER;
    v_sample     TEXT;
BEGIN
    SELECT COUNT(*) INTO v_null_count
      FROM public.telegram_support_conversations
     WHERE language IS NULL;

    IF v_null_count > 0 THEN
        RAISE EXCEPTION
            'cannot widen telegram_support_conversations.language: % row(s) hold NULL. Set them to a supported language (en/es/pt/fr/ar/zh/vi) first; this migration never rewrites data.',
            v_null_count;
    END IF;

    SELECT COUNT(*) INTO v_bad_count
      FROM public.telegram_support_conversations
     WHERE language NOT IN ('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi');

    IF v_bad_count > 0 THEN
        SELECT language INTO v_sample
          FROM public.telegram_support_conversations
         WHERE language NOT IN ('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi')
         LIMIT 1;

        RAISE EXCEPTION
            'cannot widen telegram_support_conversations.language: % row(s) hold an unsupported value (e.g. %). Resolve them first; this migration never rewrites data.',
            v_bad_count, v_sample;
    END IF;
END $$;

-- 2. Re-assert the column shape (no-ops where 032 already set them).
ALTER TABLE public.telegram_support_conversations
    ALTER COLUMN language SET DEFAULT 'en';

ALTER TABLE public.telegram_support_conversations
    ALTER COLUMN language SET NOT NULL;

-- 3. The vocabulary backstop.
ALTER TABLE public.telegram_support_conversations
    DROP CONSTRAINT IF EXISTS telegram_support_conversations_language_check;

ALTER TABLE public.telegram_support_conversations
    ADD CONSTRAINT telegram_support_conversations_language_check
    CHECK (language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'));

COMMENT ON COLUMN public.telegram_support_conversations.language IS
    'Customer''s selected support language: one of en | es | pt | fr | ar | zh | vi. TEXT NOT NULL DEFAULT ''en'': the default is what an INSERT that omits the column gets (the store relies on it), and the application resolves any unexpected value to en defensively on read. Adding a language requires a new migration updating telegram_support_conversations_language_check.';

-- 4. Self-check: raise - and roll back the whole transaction - unless the target
--    schema is exactly in place.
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
       AND c.table_name = 'telegram_support_conversations'
       AND c.column_name = 'language';

    IF v_type IS NULL THEN
        RAISE EXCEPTION '063 self-check failed: telegram_support_conversations.language is missing';
    END IF;

    IF v_type <> 'text' THEN
        RAISE EXCEPTION '063 self-check failed: language has type % (expected text)', v_type;
    END IF;

    IF v_nullable <> 'NO' THEN
        RAISE EXCEPTION '063 self-check failed: language is still nullable (is_nullable=%)', v_nullable;
    END IF;

    IF v_default IS NULL OR v_default NOT LIKE '%''en''%' THEN
        RAISE EXCEPTION '063 self-check failed: language default is % (expected ''en'')', COALESCE(v_default, '<none>');
    END IF;

    SELECT pg_get_constraintdef(c.oid) INTO v_definition
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'telegram_support_conversations'
       AND c.conname = 'telegram_support_conversations_language_check';

    IF v_definition IS NULL THEN
        RAISE EXCEPTION '063 self-check failed: telegram_support_conversations_language_check is missing';
    END IF;

    IF v_definition NOT LIKE '%en%'
       OR v_definition NOT LIKE '%es%'
       OR v_definition NOT LIKE '%pt%'
       OR v_definition NOT LIKE '%fr%'
       OR v_definition NOT LIKE '%ar%'
       OR v_definition NOT LIKE '%zh%'
       OR v_definition NOT LIKE '%vi%' THEN
        RAISE EXCEPTION '063 self-check failed: unexpected constraint definition: %', v_definition;
    END IF;

    IF v_definition LIKE '%IS NULL%' THEN
        RAISE EXCEPTION '063 self-check failed: the constraint still permits NULL: %', v_definition;
    END IF;

    RAISE NOTICE '063 self-check passed: language is TEXT NOT NULL DEFAULT ''en'' with CHECK (en/es/pt/fr/ar/zh/vi)';
END $$;

COMMIT;
