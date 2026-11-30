-- ============================================================================
-- 065_support_conversations_language_vietnamese.sql
-- ============================================================================
-- Widen the NATIVE in-app support language vocabulary by Vietnamese:
--
--   before: CHECK (language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh'))       - 059
--   after:  CHECK (language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'))
--
-- WHY THIS FILE EXISTS
--   The in-app messenger posts the customer's current UI language with the
--   conversation:
--     public/native-support.js  -> POST /api/support/conversations { language }
--     services/nativeSupportRoutes.js -> NativeSupport.getOrCreateConversation
--     services/NativeSupport.js -> normalizeLanguage (LANGUAGES already has 'vi')
--   Migration 063 widened telegram_support_conversations only. On the native
--   table the INSERT therefore still violates the six-language CHECK, the route
--   logs
--     [native-support] POST /api/support/conversations new row for relation
--     "support_conversations" violates check constraint
--     "support_conversations_language_check"
--   and answers 500, so a Vietnamese customer can never open a thread.
--
-- WHAT IT DOES *NOT* DO
--   - No INSERT/UPDATE/DELETE: no customer row is rewritten. Existing rows stay
--     byte-identical; a row only has to satisfy the WIDER predicate.
--   - The column stays TEXT NOT NULL DEFAULT 'en'; the default is re-asserted,
--     never changed (the application still treats an unexpected value as 'en').
--   - No other constraint on this table is touched, and that is PROVEN rather
--     than sampled: see the self-check below, which recompiles all five CHECK
--     constraints on a transaction-local table and requires
--     pg_get_constraintdef() to match the live table EXACTLY, definition for
--     definition. A weakened unrelated constraint of any shape (a value dropped,
--     an OR branch added, an operator flipped) fails the migration.
--   - No other table is referenced and no money object exists here: a support
--     conversation is one thread per customer, never a balance or a ledger row.
--
-- SAFETY
--   - ADDITIVE and IDEMPOTENT: DROP CONSTRAINT IF EXISTS then ADD CONSTRAINT is
--     a no-op once the target state is in place.
--   - A pre-flight RAISES (changing nothing) if a stored value is NULL or outside
--     the wider vocabulary, naming the count and one example, so a human decides.
--   - DDL is transactional and the DROP takes ACCESS EXCLUSIVE on the table, so
--     no INSERT can run between the DROP and the ADD: there is no window in which
--     the constraint is absent.
--   - The self-check runs INSIDE the transaction, so any mismatch rolls back the
--     whole thing rather than leaving a half-applied vocabulary.
--
-- HOW THE SELF-CHECK COMPARES DEFINITIONS
--   A hard-coded expected string such as
--     CHECK ((language = ANY (ARRAY['en'::text, ...])))
--   would break on a server that deparses expressions differently (extra outer
--   parentheses, different constant casts), turning a formatting difference into
--   a blocked deploy. The expected shape is therefore COMPILED on this server:
--   mig065_expected is a transaction-local table with the same column names,
--   types and defaults, carrying the same constraint text that 059 (and this
--   migration, for `language`) declared. Both sides are then rendered by the
--   same pg_get_constraintdef(), and compared as complete strings with
--   IS DISTINCT FROM - exact, with no substring matching anywhere.
--
--   The `language` vocabulary additionally gets an explicit value-level check:
--   every quoted literal of the live definition is extracted and compared, as an
--   ordered array, against exactly ['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'].
--   That rejects an unexpected ADDED value, a missing value, a duplicate and a
--   reordered list, and it reports the values it found so an operator can see
--   what changed.
--
--   DELIBERATE PIN: the four unrelated definitions are pinned as 059 declared
--   them. A future migration that intentionally changes one of them must update
--   mig065_expected in the same change, which keeps "065 re-applied is a no-op"
--   true and makes the edit explicit in review.
--
-- ROLLBACK (only valid while no row uses 'vi' - check first):
--   ALTER TABLE public.support_conversations
--     DROP CONSTRAINT IF EXISTS support_conversations_language_check;
--   ALTER TABLE public.support_conversations
--     ADD CONSTRAINT support_conversations_language_check
--     CHECK (language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh'));
--   Re-point Vietnamese threads at a supported language first; this migration
--   never rewrites data.
-- ============================================================================

BEGIN;

-- 1. Pre-flight: the table must exist (created by 059). Fail loudly instead of
--    letting a typo'd table name pass silently.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'support_conversations'
    ) THEN
        RAISE EXCEPTION
            '065 requires public.support_conversations (created by migration 059); nothing was changed.';
    END IF;
END $$;

-- 2. Pre-flight: refuse to continue - changing NOTHING - if the stored data
--    cannot satisfy the wider vocabulary.
DO $$
DECLARE
    v_null_count INTEGER;
    v_bad_count  INTEGER;
    v_sample     TEXT;
    v_rows       BIGINT;
BEGIN
    SELECT COUNT(*) INTO v_null_count
      FROM public.support_conversations
     WHERE language IS NULL;

    IF v_null_count > 0 THEN
        RAISE EXCEPTION
            'cannot widen support_conversations.language: % row(s) hold NULL. Set them to a supported language (en/es/pt/fr/ar/zh/vi) first; this migration never rewrites data.',
            v_null_count;
    END IF;

    SELECT COUNT(*) INTO v_bad_count
      FROM public.support_conversations
     WHERE language NOT IN ('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi');

    IF v_bad_count > 0 THEN
        SELECT language INTO v_sample
          FROM public.support_conversations
         WHERE language NOT IN ('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi')
         LIMIT 1;

        RAISE EXCEPTION
            'cannot widen support_conversations.language: % row(s) hold an unsupported value (e.g. %). Resolve them first; this migration never rewrites data.',
            v_bad_count, v_sample;
    END IF;

    SELECT COUNT(*) INTO v_rows FROM public.support_conversations;
    RAISE NOTICE '065 pre-flight: % existing conversation row(s) all carry a supported language', v_rows;
END $$;

-- 2b. Snapshot the row count so the self-check can prove the vocabulary change
--     added and removed nothing. ON COMMIT DROP keeps it transaction-local.
CREATE TEMP TABLE mig065_rows_before ON COMMIT DROP AS
SELECT COUNT(*)::BIGINT AS row_count FROM public.support_conversations;

-- 3. Re-assert the column shape (no-ops where 059 already set them).
ALTER TABLE public.support_conversations
    ALTER COLUMN language SET DEFAULT 'en';

ALTER TABLE public.support_conversations
    ALTER COLUMN language SET NOT NULL;

-- 4. The vocabulary backstop. Report what is being replaced so the deploy log
--    records the previous definition.
DO $$
DECLARE
    v_previous TEXT;
BEGIN
    SELECT pg_get_constraintdef(c.oid) INTO v_previous
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'support_conversations'
       AND c.conname = 'support_conversations_language_check';

    RAISE NOTICE '065 replacing support_conversations_language_check (previous: %)',
        COALESCE(v_previous, '<absent>');
END $$;

ALTER TABLE public.support_conversations
    DROP CONSTRAINT IF EXISTS support_conversations_language_check;

ALTER TABLE public.support_conversations
    ADD CONSTRAINT support_conversations_language_check
    CHECK (language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'));

COMMENT ON COLUMN public.support_conversations.language IS
    'Language of the in-app support thread: one of en | es | pt | fr | ar | zh | vi. TEXT NOT NULL DEFAULT ''en'': the default is what an INSERT that omits the column gets, and the application resolves any unexpected value to en defensively on read. Adding a language requires a new migration updating support_conversations_language_check.';

-- 5. Compile the EXPECTED shape on this server.
--    Same column names, types and defaults as 059, and the same constraint text
--    059 used for the four unrelated CHECKs (plus this migration's seven-value
--    language CHECK). pg_get_constraintdef() then renders both the live and the
--    expected definition with identical formatting on ANY PostgreSQL version,
--    which is what makes a complete-string comparison safe to ship.
--    CLAUSE ORDER MATTERS: with a column list the grammar is
--      CREATE TEMP TABLE name ( ... ) ON COMMIT DROP
--    - ON COMMIT BEFORE the parenthesis is only legal in the
--      "CREATE TEMP TABLE name ... AS SELECT" form, and putting it first here
--      fails with SQLSTATE 42601 at the "(" (verified against libpg_query).
CREATE TEMP TABLE mig065_expected (
    category            TEXT    NOT NULL DEFAULT 'general',
    status              TEXT    NOT NULL DEFAULT 'open',
    language            TEXT    NOT NULL DEFAULT 'en',
    context             JSONB   NOT NULL DEFAULT '{}'::jsonb,
    unread_for_customer INTEGER NOT NULL DEFAULT 0,
    unread_for_admin    INTEGER NOT NULL DEFAULT 0
) ON COMMIT DROP;

ALTER TABLE mig065_expected
    ADD CONSTRAINT support_conversations_category_check
        CHECK (category IN ('deposit', 'withdrawal', 'trading', 'account', 'general')),
    ADD CONSTRAINT support_conversations_status_check
        CHECK (status IN ('open', 'assigned', 'waiting', 'resolved')),
    ADD CONSTRAINT support_conversations_language_check
        CHECK (language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi')),
    ADD CONSTRAINT support_conversations_context_check
        CHECK (jsonb_typeof(context) = 'object'),
    ADD CONSTRAINT support_conversations_unread_check
        CHECK (unread_for_customer >= 0 AND unread_for_admin >= 0);

-- 6. Self-check: raise - and roll back the whole transaction - unless the target
--    schema is exactly in place AND no unrelated constraint was weakened.
DO $$
DECLARE
    v_type        TEXT;
    v_nullable    TEXT;
    v_default     TEXT;
    v_actual      TEXT;
    v_expected    TEXT;
    v_name        TEXT;
    v_values      TEXT[];
    v_rows        BIGINT;
    v_rows_before BIGINT;
BEGIN
    -- 6a. Column shape.
    SELECT c.data_type, c.is_nullable, c.column_default
      INTO v_type, v_nullable, v_default
      FROM information_schema.columns c
     WHERE c.table_schema = 'public'
       AND c.table_name = 'support_conversations'
       AND c.column_name = 'language';

    IF v_type IS NULL THEN
        RAISE EXCEPTION '065 self-check failed: support_conversations.language is missing';
    END IF;

    IF v_type <> 'text' THEN
        RAISE EXCEPTION '065 self-check failed: language has type % (expected text)', v_type;
    END IF;

    IF v_nullable <> 'NO' THEN
        RAISE EXCEPTION '065 self-check failed: language is still nullable (is_nullable=%)', v_nullable;
    END IF;

    IF v_default IS NULL OR v_default NOT LIKE '%''en''%' THEN
        RAISE EXCEPTION '065 self-check failed: language default is % (expected ''en'')', COALESCE(v_default, '<none>');
    END IF;

    -- 6b. The language vocabulary, value by value. Every quoted literal of the
    --     live definition is extracted in order and compared with the EXACT
    --     seven-value list, so an added, missing, duplicated or reordered value
    --     is rejected - including an "extra" language nobody intended to allow.
    SELECT pg_get_constraintdef(c.oid) INTO v_actual
      FROM pg_constraint c
     WHERE c.conrelid = 'public.support_conversations'::regclass
       AND c.conname = 'support_conversations_language_check';

    IF v_actual IS NULL THEN
        RAISE EXCEPTION '065 self-check failed: support_conversations_language_check is missing';
    END IF;

    v_values := ARRAY(
        SELECT (regexp_matches(v_actual, $re$'([^']*)'$re$, 'g'))[1]
    );

    IF v_values IS DISTINCT FROM ARRAY['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi']::TEXT[] THEN
        RAISE EXCEPTION
            '065 self-check failed: support_conversations.language must allow exactly the seven values en/es/pt/fr/ar/zh/vi; found % value(s) [%] in %',
            COALESCE(array_length(v_values, 1), 0),
            COALESCE(array_to_string(v_values, ', '), '<none>'),
            v_actual;
    END IF;

    -- 6c. COMPLETE definitions, not substrings. Every CHECK compiled on
    --     mig065_expected (the four unrelated ones as 059 declared them, plus the
    --     language constraint) must exist on the live table and be string-equal
    --     to its counterpart. pg_get_constraintdef() renders both sides here, so
    --     the comparison is exact without pinning a PostgreSQL version's
    --     formatting.
    FOR v_name, v_expected IN
        SELECT c.conname, pg_get_constraintdef(c.oid)
          FROM pg_constraint c
         WHERE c.conrelid = 'mig065_expected'::regclass
         ORDER BY c.conname
    LOOP
        SELECT pg_get_constraintdef(c.oid) INTO v_actual
          FROM pg_constraint c
         WHERE c.conrelid = 'public.support_conversations'::regclass
           AND c.conname = v_name;

        IF v_actual IS NULL THEN
            RAISE EXCEPTION '065 self-check failed: % is missing from public.support_conversations', v_name;
        END IF;

        IF v_actual IS DISTINCT FROM v_expected THEN
            RAISE EXCEPTION
                '065 self-check failed: % does not match the expected definition. Expected: % | actual: %',
                v_name, v_expected, v_actual;
        END IF;
    END LOOP;

    -- 6d. No row may have been added or removed by this migration.
    SELECT row_count INTO v_rows_before FROM mig065_rows_before;
    SELECT COUNT(*) INTO v_rows FROM public.support_conversations;

    IF v_rows <> v_rows_before THEN
        RAISE EXCEPTION '065 self-check failed: row count changed from % to % - this migration must never add or remove a conversation',
            v_rows_before, v_rows;
    END IF;

    RAISE NOTICE '065 self-check passed: language is TEXT NOT NULL DEFAULT ''en'' allowing exactly en/es/pt/fr/ar/zh/vi; all five CHECK definitions match the compiled expected shape; % row(s) preserved',
        v_rows;
END $$;

COMMIT;
