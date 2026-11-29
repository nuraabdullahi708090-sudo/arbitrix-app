-- ============================================================================
-- 064_telegram_support_language_source.sql
-- ============================================================================
-- Adds `language_source` so automatic detection can never overwrite a language the
-- customer chose themselves:
--
--   public.telegram_support_conversations.language_source
--     TEXT NOT NULL DEFAULT 'default'
--     CHECK (language_source IN ('default', 'detected', 'manual'))
--
-- MEANING
--   default  - never chosen and never detected: replies use the default ('en')
--   detected - set by the language detector from what the customer wrote
--   manual   - set by the customer with /language; DETECTION MUST NOT CHANGE IT
--
-- WHY A COLUMN
--   The alternative was to park the flag in the conversation's JSONB state, but that
--   object is owned (and normalised) by the dialogue engine, so an unknown key is
--   dropped on the next save and the flag would silently disappear - exactly the bug
--   class that makes "the bot keeps switching my language" reports unreproducible.
--
-- WHAT IT DOES *NOT* DO
--   - No INSERT/UPDATE: existing rows keep 'default', which is the pre-migration
--     behaviour (the served language is whatever `language` already holds).
--   - No change to `language`, its default, its CHECK or any money object.
--
-- SAFETY
--   - ADDITIVE and IDEMPOTENT (ADD COLUMN IF NOT EXISTS + a re-created constraint).
--   - The application does NOT require this migration: when the column is missing the
--     store retries the write without it and the bot simply does not auto-switch, which
--     is the pre-migration behaviour.
--   - The self-check runs INSIDE the transaction, so any mismatch rolls back.
--
-- ROLLBACK:
--   ALTER TABLE public.telegram_support_conversations
--     DROP CONSTRAINT IF EXISTS telegram_support_conversations_language_source_check;
--   ALTER TABLE public.telegram_support_conversations
--     DROP COLUMN IF EXISTS language_source;
--   (The customer's language is unaffected; only the auto-switch flag is lost.)
-- ============================================================================

BEGIN;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'telegram_support_conversations'
    ) THEN
        RAISE EXCEPTION '064 requires public.telegram_support_conversations (created by migration 027)';
    END IF;
END $$;

ALTER TABLE public.telegram_support_conversations
    ADD COLUMN IF NOT EXISTS language_source TEXT NOT NULL DEFAULT 'default';

ALTER TABLE public.telegram_support_conversations
    DROP CONSTRAINT IF EXISTS telegram_support_conversations_language_source_check;

ALTER TABLE public.telegram_support_conversations
    ADD CONSTRAINT telegram_support_conversations_language_source_check
    CHECK (language_source IN ('default', 'detected', 'manual'));

COMMENT ON COLUMN public.telegram_support_conversations.language_source IS
    'How `language` was chosen: default (never chosen/detected), detected (inferred from what the customer wrote) or manual (/language). Detection only writes when this is not ''manual'', so an explicit choice always wins.';

DO $$
DECLARE
    v_type     TEXT;
    v_nullable TEXT;
    v_default  TEXT;
    v_def      TEXT;
BEGIN
    SELECT c.data_type, c.is_nullable, c.column_default
      INTO v_type, v_nullable, v_default
      FROM information_schema.columns c
     WHERE c.table_schema = 'public'
       AND c.table_name = 'telegram_support_conversations'
       AND c.column_name = 'language_source';

    IF v_type IS NULL THEN
        RAISE EXCEPTION '064 self-check failed: language_source is missing';
    END IF;
    IF v_type <> 'text' THEN
        RAISE EXCEPTION '064 self-check failed: language_source has type % (expected text)', v_type;
    END IF;
    IF v_nullable <> 'NO' THEN
        RAISE EXCEPTION '064 self-check failed: language_source must be NOT NULL (is_nullable=%)', v_nullable;
    END IF;
    IF v_default IS NULL OR v_default NOT LIKE '%default%' THEN
        RAISE EXCEPTION '064 self-check failed: language_source default is % (expected ''default'')', COALESCE(v_default, '<none>');
    END IF;

    SELECT pg_get_constraintdef(c.oid) INTO v_def
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'telegram_support_conversations'
       AND c.conname = 'telegram_support_conversations_language_source_check';

    IF v_def IS NULL THEN
        RAISE EXCEPTION '064 self-check failed: language_source CHECK is missing';
    END IF;
    IF v_def NOT LIKE '%detected%' OR v_def NOT LIKE '%manual%' OR v_def NOT LIKE '%default%' THEN
        RAISE EXCEPTION '064 self-check failed: unexpected constraint definition: %', v_def;
    END IF;

    RAISE NOTICE '064 self-check passed: language_source TEXT NOT NULL DEFAULT ''default'' CHECK (default/detected/manual)';
END $$;

COMMIT;
