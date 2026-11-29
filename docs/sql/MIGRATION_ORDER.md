# Migration order — apply in numeric order, never re-apply an older one

**Rule: apply `supabase/migrations/*.sql` in ascending numeric order, once.**
Migrations are append-only. When a later migration changes an object an earlier
one created (a CHECK constraint, a column), re-running the earlier file **undoes**
the later change. That is not a theoretical risk: it has a reproducible failure
mode in this repository (below).

Do not edit a migration that has been applied anywhere. If a change is needed,
add the next number.

---

## This release: 062 → 063 → 064

| Order | File | What it does | Needs |
|---|---|---|---|
| 1 | `062_users_preferred_language.sql` | `users.preferred_language TEXT NULL` + `CHECK (NULL or en/es/pt/fr/ar/zh/vi)` | `public.users` |
| 2 | `063_telegram_support_language_vietnamese.sql` | widens `telegram_support_conversations.language` CHECK to `en/es/pt/fr/ar/zh/vi` | the conversations table (migration 027) |
| 3 | `064_telegram_support_language_source.sql` | `language_source TEXT NOT NULL DEFAULT 'default'` + `CHECK (default/detected/manual)` | the conversations table |

All three are additive and idempotent: a second run of the **same** file is a
no-op, and none of them rewrites customer data.

All three are fail-safe if they are missing: `GET /api/auth/me` reports
`preferredLanguage: null` and `PUT /api/user/language` answers
`503 language-preference-unavailable`; the bot simply keeps English (no
`language_source`), and a customer choosing Vietnamese on a database without
063 gets a 500 from the webhook and **no false confirmation**.

---

## Hazard: never apply 060 after 063

`060_telegram_support_language_six.sql` and
`063_telegram_support_language_vietnamese.sql` both (drop and) create the **same**
constraint, `telegram_support_conversations_language_check`. 063 is the terminal
state (seven values). Re-running 060 afterwards puts the six-value CHECK back.

Executed on PostgreSQL 16.4 (production-shaped tables, existing rows):

| Sequence | Result |
|---|---|
| 063 → 060, **a row already holds `vi`** | 060 **refuses** (`… 1 row(s) hold an unsupported value (e.g. vi) …`) and changes nothing — the safe outcome |
| 063 → 060, **no row holds `vi` yet** | 060 **applies silently**, the CHECK narrows to six values, and afterwards storing `vi` is **rejected** |
| that state, customer picks Vietnamese | write fails (23514) → webhook 500 → Telegram retries → the customer never gets a confirmation |

Recovery, if it happened: re-apply **063** (widens again, and refuses only if a
stored value would violate the wider vocabulary — it cannot here, because 060
refused whenever a `vi` row existed). No data repair is needed.

Therefore:

* never "re-run all migrations to be safe";
* never apply a file out of numeric order;
* if you are unsure what state a database is in, query the constraint first:

```sql
SELECT pg_get_constraintdef(c.oid) AS definition
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
 WHERE n.nspname = 'public'
   AND t.relname = 'telegram_support_conversations'
   AND c.conname = 'telegram_support_conversations_language_check';
```

`definition` containing `'vi'` means 063 (or later) is in place.

---

## CHECK history (why 063 is terminal)

| Migration | Vocabulary |
|---|---|
| 032 | `en`, `pt`, `ar` — created the column with `TEXT NOT NULL DEFAULT 'en'` |
| 060 | `en`, `es`, `pt`, `fr`, `ar`, `zh` |
| 063 | `en`, `es`, `pt`, `fr`, `ar`, `zh`, `vi` (current) |

Adding another language later means a **new** migration that widens the CHECK
again — never a re-run of an older file.

---

## Rollback (only when no row uses the value you are removing)

```sql
-- 063 back to six languages (re-point any 'vi' rows first):
ALTER TABLE public.telegram_support_conversations
  DROP CONSTRAINT IF EXISTS telegram_support_conversations_language_check;
ALTER TABLE public.telegram_support_conversations
  ADD CONSTRAINT telegram_support_conversations_language_check
  CHECK (language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh'));

-- 062: drops the stored account choices (the browser keeps working from arbi_lang):
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_preferred_language_check;
ALTER TABLE public.users DROP COLUMN IF EXISTS preferred_language;

-- 064: loses only the auto-switch flag:
ALTER TABLE public.telegram_support_conversations
  DROP CONSTRAINT IF EXISTS telegram_support_conversations_language_source_check;
ALTER TABLE public.telegram_support_conversations DROP COLUMN IF EXISTS language_source;
```

None of these is needed for a forward deployment, and none should be run while
the seven-locale build is live.

---

`tests/vietnamese_secondary_pages.test.js` pins the sha256 of migrations
060/062/063/064 and asserts this document keeps stating the ordering rule, so an
accidental edit to an applied migration (or to this rule) fails the suite.
