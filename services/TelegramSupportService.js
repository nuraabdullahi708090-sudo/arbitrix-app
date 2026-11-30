'use strict';

/**
 * Telegram support bot service.
 *
 * Bridges @ArbitrixSupportBot to the support inbox:
 *   - Private user messages are stored (telegram_support_messages) and
 *     forwarded to the private support group so an agent can answer.
 *   - An agent replies by replying to the forwarded message in the group, or
 *     with /reply <chat_id> <message>; the reply is delivered back to the user.
 *   - /chatid answers with the CURRENT chat id, which is how the support group
 *     chat id is discovered: the bot is an admin in the group, so it receives
 *     group messages even before TELEGRAM_SUPPORT_CHAT_ID is set.
 *
 * The applied `telegram_support_messages` table has only
 * (id, conversation_id, direction, body, created_at) - no Telegram message id
 * and no update id. Two per-process helpers therefore live here:
 *   - a bounded deduper for `update_id` (Telegram redeliveries)
 *   - a bounded map from the forwarded group message id -> user chat id, so an
 *     agent's reply-to-message can be routed back
 * Both are complements to, not replacements for, the durable
 * /reply <chat_id> path, which works across restarts.
 *
 * The module is transport- and storage-agnostic (a `store` and a `transport`
 * are injected), so routing/formatting is unit-testable without a database, a
 * network, or booting Express (server.js binds a port on require).
 *
 * Secrets: the bot token is only used to build the Telegram API URL inside the
 * transport. It is never logged, returned, or included in error messages.
 */

const crypto = require('crypto');

const SupportGuidelines = require('./support/SupportGuidelines');
const ConversationEngine = require('./support/ConversationEngine');
const SupportKnowledge = require('./support/SupportKnowledge');
const LanguageDetector = require('./support/LanguageDetector');
const telegramI18n = require('./telegram-i18n');
const {
  DEFAULT_LANGUAGE,
  TELEGRAM_LANGUAGES,
  normalizeLanguage,
  languageName,
  nativeLanguageName,
  parseLanguageCallback,
  languageKeyboard,
  t: tCustomer,
  tOperator
} = telegramI18n;

const TELEGRAM_API_BASE = 'https://api.telegram.org';
const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

// Live `telegram_support_messages.direction` CHECK:
//   CHECK (direction = ANY (ARRAY['customer'::text, 'bot'::text, 'agent'::text]))
// The pre-existing production table is authoritative; migration 027's file
// still carries a legacy ('inbound','outbound') CHECK (documented there).
const DIRECTION_CUSTOMER = 'customer'; // incoming customer message
const DIRECTION_BOT = 'bot';           // automated bot/AI reply
const DIRECTION_AGENT = 'agent';       // human support-agent reply

// Bot-response status shown on a private-admin notification. Every value is
// decided from what ACTUALLY happened, never from what the bot attempted:
//   BOT_REPLIED        - the awaited customer sendMessage succeeded AND the reply
//                        was a confident answer (not a fallback/handoff).
//   HUMAN_NEEDED       - the customer was answered but only with a fallback /
//                        uncertain / handoff text; an operator should take over.
//   HUMAN_REQUESTED    - the customer explicitly asked for a human (/escalate).
//   HUMAN_CONVERSATION - the most recent reply in the thread came from a human
//                        agent, so a colleague is already handling it.
const NOTIFICATION_STATUS = Object.freeze({
  BOT_REPLIED: 'bot-replied',
  HUMAN_NEEDED: 'human-needed',
  HUMAN_REQUESTED: 'human-requested',
  HUMAN_CONVERSATION: 'human-conversation'
});

/**
 * Tolerance for the LEGACY fallback in `isHumanHandlingConversation`, used only
 * when a conversation was closed by a build that stored `handoffResolvedAt` but
 * no `handoffResolvedMessageId`.
 *
 * That fallback compares `handoffResolvedAt` (this process clock) with a stored
 * message timestamp (the database clock). Without a tolerance, ordinary clock
 * skew between the web process and Postgres keeps a closed conversation
 * suppressed - and the operator is told automation resumed while the customer
 * still gets silence. New closes use message identity instead and never look at
 * a clock.
 */
const HANDOFF_CLOCK_SKEW_TOLERANCE_MS = 60000;

/**
 * How long a process may trust its own copy of the dialogue state before it
 * re-reads the durable `context` row (migration 047).
 *
 * A cached copy makes a short reply fast, but it must not be authoritative
 * forever: with more than one process (a rolling deploy, or a second replica) the
 * process that did NOT handle `/close` would otherwise keep suppressing a
 * conversation the operator has already resolved. 45s bounds that window without
 * adding a database read to every message.
 */
const STATE_CACHE_TTL_MS = 45000;

// NOTE (conversation status): this service does NOT write
// telegram_support_conversations.status. The live table's CHECK rejected the
// legacy 'escalated' literal with 23514 and its allowed values cannot be read
// through PostgREST, so no status literal is guessed (see
// CONFIRMED_CONVERSATION_STATUSES in TelegramSupportStore.js). Escalations are
// recorded in telegram_support_escalations and announced to the support group.

/**
 * The telegram_support_conversations columns this service reads or writes.
 *
 * Probed by checkStorage() so a MISSING COLUMN is reported. The live call the
 * write path makes is a `select('*')`, which succeeds even when a column the
 * store writes is absent - so a missing `language` used to surface as
 * "conversations ok" while every language change failed with PGRST204.
 *
 * `status` is deliberately absent: it is never written (see the note above).
 */
const CONVERSATION_PROBE_COLUMNS = [
  'id',
  'telegram_chat_id',
  'telegram_user_id',
  'username',
  'display_name',
  'language',
  'created_at',
  'updated_at'
];

/**
 * Sent to a customer when a storage write fails.
 *
 * A storage outage must never leave the customer in silence, but it must also
 * not be answered with 2xx: the update is redelivered until it can be stored, so
 * the ticket is never lost. This message is the courtesy half of that trade-off
 * and touches no database.
 */
// Alias of the ENGLISH dictionary entry, so the exported constant and the
// localized dictionary can never drift. Used for an ENGLISH customer, or when the
// customer's language cannot be read (which is the common case here: this message
// is a consequence of storage failing).
const STORAGE_DEGRADED_TEXT = tCustomer(DEFAULT_LANGUAGE, 'storageDegraded');

/**
 * Map a PostgREST/Postgres error code to a plain-English cause and remedy.
 *
 * The code is what actually distinguishes these failures; the wording of
 * `message` varies between PostgREST versions.
 */
const STORAGE_ERROR_CAUSES = {
  '42P01': {
    cause: 'table-missing',
    remedy: 'Apply supabase/migrations/027_telegram_support_bot.sql to this Supabase project.'
  },
  PGRST205: {
    cause: 'table-missing',
    remedy: 'Apply supabase/migrations/027_telegram_support_bot.sql to this Supabase project.'
  },
  '42703': {
    cause: 'column-missing',
    remedy: 'The applied table differs from migration 027. The message names the column; add it, or align the store with the applied schema.'
  },
  PGRST204: {
    cause: 'column-missing',
    remedy: 'The applied table differs from migration 027. The message names the column; add it, or align the store with the applied schema.'
  },
  '42501': {
    cause: 'permission-denied',
    remedy: 'RLS/privileges are blocking this write. The bot must run with the SERVICE-ROLE key (SUPABASE_SERVICE_KEY); the anon key cannot write these tables.'
  },
  '23514': {
    cause: 'check-constraint-violation',
    remedy: 'A CHECK constraint rejected the row. The message names the constraint - align the DIRECTION_* constants (customer/bot/agent) or the STATUS_* literals with the values the applied table allows.'
  },
  '23502': {
    cause: 'not-null-violation',
    remedy: 'The applied table has a NOT NULL column that the store does not write.'
  },
  '23503': {
    cause: 'foreign-key-violation',
    remedy: 'The referenced conversation row does not exist in the applied table.'
  },
  '23505': {
    cause: 'unique-violation',
    remedy: 'A unique constraint was violated (most likely a duplicate telegram_chat_id).'
  },
  PGRST301: {
    cause: 'invalid-or-missing-api-key',
    remedy: 'Supabase rejected the client credentials. Check SUPABASE_SERVICE_KEY in the host environment.'
  }
};

/** Classify a storage error without exposing the client credentials. */
function classifyStorageError(error) {
  const code = (error && error.supabase && error.supabase.code) || (error && error.code) || null;
  const message = error && error.message ? String(error.message) : String(error || '');
  const known = STORAGE_ERROR_CAUSES[String(code)];
  if (known) return { code: code || null, cause: known.cause, remedy: known.remedy };
  // PostgREST does not send a code for every failure; fall back to the wording.
  if (/does not exist|schema cache/i.test(message)) {
    return {
      code: code || null,
      cause: 'relation-or-column-missing',
      remedy: 'A table or column the store writes is absent from the applied schema. Compare it with migration 027.'
    };
  }
  if (/permission denied|row-level security/i.test(message)) {
    return {
      code: code || null,
      cause: 'permission-denied',
      remedy: 'RLS/privileges are blocking this write; confirm the bot uses the SERVICE-ROLE key (SUPABASE_SERVICE_KEY).'
    };
  }
  return { code: code || null, cause: 'unknown', remedy: 'Read the captured message in the delivery trace.' };
}

// The bot's fixed customer strings are OWNED by services/telegram-i18n.js, which
// holds the six-locale dictionary (en / es / pt / fr / ar / zh). These exported
// constants are ALIASES of the ENGLISH entries, so the dictionary and the exported
// values can never drift.
const USER_HELP_TEXT = tCustomer(DEFAULT_LANGUAGE, 'help');

/**
 * First-contact prompt for a BRAND-NEW Telegram conversation.
 *
 * Deliberately NOT localized: the customer has not chosen a language yet, so it
 * introduces the choice in all six supported languages. The buttons underneath are
 * the existing /language keyboard (same `lang:<code>` callbacks), so the selection
 * is persisted by the very same handler /language uses - there is no second
 * language-selection system. The first three lines are byte-identical to the
 * earlier three-language release; the fourth line was added when es / fr / zh
 * became supported.
 */
const FIRST_CONTACT_TEXT = [
  'Welcome to Kalderix Support 👋',
  'Choose your preferred language:',
  'Escolha seu idioma / اختر لغتك',
  'Elige tu idioma / Choisissez votre langue / \u8bf7\u9009\u62e9\u60a8\u7684\u8bed\u8a00'
].join('\n');

// Sent to the customer for EVERY ordinary (non-command) message. It both
// acknowledges the message and guides the customer, including the /escalate
// hint. It replaces the old receipt that was sent only when the conversation had
// just been created - which left customers with no reply at all whenever their
// conversation already existed (e.g. created by /chatid or /escalate) and for
// every message after their first.
const CUSTOMER_GUIDE_TEXT = tCustomer(DEFAULT_LANGUAGE, 'acknowledgement');
const ESCALATION_ACK = tCustomer(DEFAULT_LANGUAGE, 'escalationAck');

// Stage 2: the AI support layer answers ordinary customer messages from the
// approved knowledge base (services/support/SupportAIService.js). It is injected
// by server.js ONLY when AI_SUPPORT_ENABLED=true - with no `supportAI` the reply
// is exactly CUSTOMER_GUIDE_TEXT above, so the default behaviour is unchanged.
const SUPPORT_AI_MAX_QUESTION_CHARS = 2000;

const ADMIN_HELP_TEXT = [
  'Kalderix support group commands',
  '',
  'Reply directly to a forwarded message to answer that user, or:',
  '/reply <chat_id> <message> - send a reply to a user',
  '/escalate <chat_id> [reason] - flag a conversation for follow-up',
  '/close <chat_id> - close a conversation',
  '/chatid - show this group chat ID'
].join('\n');

const ADMIN_HELP_TEXT_PRIVATE = [
  'Kalderix support notifications',
  '',
  'Reply directly to a notification to answer that customer, or:',
  '/reply <conversation number or chat id> <message> - send a reply to a user',
  '/escalate <conversation number or chat id> [reason] - flag a conversation for follow-up',
  '/close <conversation number or chat id> - close a conversation',
  '/chatid - show this chat ID'
].join('\n');

/**
 * Legacy low-level repair: strips surrounding ASCII quotes and whitespace.
 *
 * Kept unchanged for callers that want only that repair (it never returns
 * null). Configuration values should go through
 * `canonicalizeTelegramChatId()` instead, which additionally folds Unicode
 * dashes, full-width digits, invisible characters and Unicode quotes, and
 * validates the result.
 */
function normalizeTelegramId(raw) {
  const trimmed = String(raw === null || raw === undefined ? '' : raw).trim();
  return stripSurroundingQuotes(trimmed).trim();
}

/**
 * Characters that render like a minus sign but are not U+002D. Telegram
 * supergroup ids are negative ("-100..."), so the sign is exactly the
 * character a paste from a rich-text editor, a PDF, or a CJK input method
 * mangles. A mangled sign means the configured id can never equal the numeric
 * id Telegram sends, so the support group is silently never recognised.
 */
const CHAT_ID_MINUS_CHARS = new Set([
  '\u2010', // HYPHEN
  '\u2011', // NON-BREAKING HYPHEN
  '\u2012', // FIGURE DASH
  '\u2013', // EN DASH
  '\u2014', // EM DASH
  '\u2015', // HORIZONTAL BAR
  '\u2043', // HYPHEN BULLET
  '\u2212', // MINUS SIGN
  '\u2796', // HEAVY MINUS SIGN
  '\ufe58', // SMALL EM DASH
  '\ufe63', // SMALL HYPHEN-MINUS
  '\uff0d'  // FULLWIDTH HYPHEN-MINUS
]);

/** Quote characters a paste can wrap an id in (ASCII and common Unicode forms). */
const CHAT_ID_QUOTE_CHARS = new Set([
  '"', "'",
  '\u201a', '\u201e', // low single / low double
  '\u2018', '\u2019', // curly single
  '\u201c', '\u201d', // curly double
  '\u2039', '\u203a', // single guillemets
  '\u00ab', '\u00bb', // double guillemets
  '\u300c', '\u300d', // CJK corner brackets
  '\u300e', '\u300f', // CJK white corner brackets
  '\ufe41', '\ufe42', // presentation-form corner brackets
  '\ufe43', '\ufe44', // presentation-form white corner brackets
  '\uff02', // fullwidth quotation mark
  '\uff07'  // fullwidth apostrophe
]);

/**
 * Invisible characters that survive a copy-paste and silently corrupt an id:
 * zero-width spaces and joiners, bidi marks and isolates, soft hyphen, word
 * joiner and BOM (all `Cf`), C0/C1 controls (`Cc`) and any whitespace (`Z*`).
 * No legitimate Telegram id contains these, so removing them cannot alter one.
 */
const CHAT_ID_INVISIBLE_RE = /[\p{Cf}\p{Cc}\p{Zs}\p{Zl}\p{Zp}]/gu;

/** A canonical Telegram chat id: an optional ASCII minus followed by digits. */
const TELEGRAM_CHAT_ID_FORMAT = /^-?\d+$/;

/** Fold every Unicode minus/dash look-alike to ASCII U+002D. */
function foldChatIdMinus(value) {
  let out = '';
  for (const ch of String(value)) out += CHAT_ID_MINUS_CHARS.has(ch) ? '-' : ch;
  return out;
}

/**
 * Strip surrounding quote padding. Matched pairs, mismatched pairs, doubled
 * quoting and quote padding separated by whitespace are all removed, because a
 * legitimate chat id contains no quote character at all.
 */
function stripChatIdQuotes(value) {
  let s = String(value);
  for (let pass = 0; pass < 5; pass += 1) {
    if (s.length < 2) break;
    const first = s.charAt(0);
    const last = s.charAt(s.length - 1);
    if (!CHAT_ID_QUOTE_CHARS.has(first) || !CHAT_ID_QUOTE_CHARS.has(last)) break;
    s = s.slice(1, -1);
  }
  return s;
}

/**
 * Canonicalize a chat id that came from CONFIGURATION
 * (`TELEGRAM_SUPPORT_CHAT_ID` / `TELEGRAM_ADMIN_IDS`). Deliberately NOT applied
 * to ids taken from an incoming Telegram update: Telegram always sends plain
 * ASCII, so rewriting a live update id could only introduce risk.
 *
 * Pipeline: NFKC -> fold Unicode minus look-alikes -> drop invisible/control and
 * whitespace -> strip surrounding quotes -> validate `^-?\d+$`.
 *
 * NFKC is an identity transform on a well-formed id ("-1003306395935" is
 * unchanged), so a legitimate value is never altered. Returns the canonical id,
 * or null when no valid id can be recovered (callers treat that as unconfigured
 * rather than as a value that can never match a real update).
 */
function canonicalizeTelegramChatId(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).normalize('NFKC');
  s = foldChatIdMinus(s);
  s = s.replace(CHAT_ID_INVISIBLE_RE, '');
  s = stripChatIdQuotes(s).trim();
  return TELEGRAM_CHAT_ID_FORMAT.test(s) ? s : null;
}

/**
 * Parse the comma-separated TELEGRAM_ADMIN_IDS value into canonical admin ids.
 *
 * The whole value is NFKC-folded BEFORE splitting, so a full-width (U+FF0C) or
 * small (U+FE50) comma from a CJK paste separates entries instead of silently
 * corrupting one. Unrepairable entries are dropped rather than kept as values
 * that can never match a real update.
 */
function parseAdminIds(raw) {
  if (raw === null || raw === undefined) return [];
  return String(raw)
    .normalize('NFKC')
    .split(',')
    .map((part) => canonicalizeTelegramChatId(part))
    .filter((part) => part !== null);
}

/** Shape of a real BotFather token: "<bot id>:<secret>". */
const TELEGRAM_TOKEN_FORMAT = /^\d{5,15}:[A-Za-z0-9_-]{25,}$/;

/**
 * Telegram's `secret_token` charset: "1-256 characters. Only characters A-Z,
 * a-z, 0-9, _ and - are allowed."
 *
 * https://core.telegram.org/bots/api#setwebhook
 *
 * Telegram REJECTS a setWebhook call whose secret_token contains anything else
 * with `Bad Request: secret token contains illegal characters`. The rejection
 * leaves the PREVIOUS registration in place, so the bot silently stops
 * receiving updates while `getMe`/`setWebhook` appear to work - which is exactly
 * how this shipped to production once. Validate before calling Telegram.
 */
const TELEGRAM_SECRET_FORMAT = /^[A-Za-z0-9_-]{1,256}$/;
const TELEGRAM_SECRET_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

/** Remove one matching pair of surrounding quotes, if present. */
function stripSurroundingQuotes(value) {
  const s = value === null || value === undefined ? '' : String(value);
  if (s.length >= 2) {
    const first = s.charAt(0);
    const last = s.charAt(s.length - 1);
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return s.slice(1, -1);
    }
  }
  return s;
}

/**
 * Normalize a raw TELEGRAM_BOT_TOKEN value.
 *
 * Hosts and copy/paste from BotFather routinely introduce formatting damage
 * that is invisible in a dashboard: a value wrapped in quotes, a leading `bot`
 * prefix pasted from an API URL, or stray whitespace. Any of those makes the
 * request URL malformed, and Telegram answers HTTP 404 "Not Found" - the same
 * response as a genuinely wrong token, which is why it is hard to diagnose.
 * Normalizing fixes only the FORMATTING of the stored credential; the
 * credential itself is never changed or rotated. The raw value is never
 * logged or returned.
 */
function normalizeTelegramToken(raw) {
  let s = String(raw === null || raw === undefined ? '' : raw).trim();
  // Loop: a value can carry several artifacts at once ("bot<token>", quotes
  // around either form, extra padding). Two passes cover every combination.
  for (let pass = 0; pass < 3; pass += 1) {
    const before = s;
    s = stripSurroundingQuotes(s).trim();
    // Pasted from https://api.telegram.org/bot<token>/getMe
    if (/^bot\d/i.test(s)) s = s.slice(3).trim();
    if (s === before) break;
  }
  return s;
}

/** True when the value looks like a real BotFather token. */
function isValidTelegramToken(token) {
  return TELEGRAM_TOKEN_FORMAT.test(String(token === null || token === undefined ? '' : token));
}

/**
 * True when the value is a Telegram-compatible `secret_token`.
 *
 * Only A-Z a-z 0-9 _ - are permitted, 1-256 characters. Anything else makes
 * Telegram reject setWebhook, which leaves the old registration in place and
 * makes the bot silently miss every update.
 */
function isValidTelegramWebhookSecret(secret) {
  return TELEGRAM_SECRET_FORMAT.test(String(secret === null || secret === undefined ? '' : secret));
}

/**
 * Generate a Telegram-compatible webhook secret.
 *
 * Maps crypto-random bytes onto Telegram's permitted alphabet (rejection
 * sampling, so every character is uniformly likely), which guarantees the value
 * passes setWebhook. Never log the return value.
 */
function generateTelegramWebhookSecret(length = 48) {
  const size = Math.min(Math.max(Number(length) || 48, 32), 256);
  const out = [];
  while (out.length < size) {
    for (const byte of crypto.randomBytes(size)) {
      if (byte < 256 - (256 % TELEGRAM_SECRET_ALPHABET.length)) {
        out.push(TELEGRAM_SECRET_ALPHABET[byte % TELEGRAM_SECRET_ALPHABET.length]);
      }
      if (out.length === size) break;
    }
  }
  return out.join('');
}

/**
 * Non-secret description of how a raw webhook secret is shaped.
 *
 * Returns booleans, a length and a count only - never any character of the
 * value - so it is safe for logs and admin diagnostics.
 */
function describeTelegramWebhookSecret(raw) {
  const rawString = raw === null || raw === undefined ? '' : String(raw);
  const trimmed = rawString.trim();
  const dequoted = stripSurroundingQuotes(trimmed).trim();
  const normalised = dequoted;
  const illegal = normalised.split('').filter((ch) => !/[A-Za-z0-9_-]/.test(ch));
  return {
    present: rawString.length > 0,
    length: normalised.length,
    rawLength: rawString.length,
    hadSurroundingQuotes: trimmed.length >= 2 &&
      ((trimmed.charAt(0) === '"' && trimmed.charAt(trimmed.length - 1) === '"') ||
       (trimmed.charAt(0) === "'" && trimmed.charAt(trimmed.length - 1) === "'")),
    hadWhitespace: /\s/.test(trimmed),
    disallowedCharCount: illegal.length,
    // Distinct offending characters, never the value itself.
    disallowedCharClasses: Array.from(new Set(illegal.map((ch) => {
      if (/\s/.test(ch)) return 'whitespace';
      if (/[A-Za-z0-9_-]/.test(ch)) return 'allowed';
      return 'punctuation-or-symbol';
    }))).filter((c) => c !== 'allowed'),
    withinLengthLimit: normalised.length >= 1 && normalised.length <= 256,
    validFormat: isValidTelegramWebhookSecret(normalised)
  };
}

/**
 * Env keys that look like TELEGRAM_BOT_TOKEN but are not the exact key.
 *
 * A host can end up holding a case-variant (or typo) alongside the real key,
 * and only one of them is the value the code reads. Reporting the KEY NAMES
 * (never the values) is safe and makes that mistake visible.
 */
function findTelegramTokenKeyVariants(env) {
  const e = env || {};
  return Object.keys(e).filter((key) => key !== 'TELEGRAM_BOT_TOKEN' && key.toUpperCase() === 'TELEGRAM_BOT_TOKEN');
}

/**
 * Non-secret description of how a raw token is shaped.
 *
 * Reports lengths and booleans only - never any character of the value - so it
 * is safe to return from an admin diagnostic endpoint or print in a log.
 */
function describeTelegramToken(raw) {
  const rawString = raw === null || raw === undefined ? '' : String(raw);
  const trimmed = rawString.trim();
  const dequoted = stripSurroundingQuotes(trimmed).trim();
  const normalized = normalizeTelegramToken(rawString);
  const hasMatchingQuotes = trimmed.length >= 2 &&
    ((trimmed.charAt(0) === '"' && trimmed.charAt(trimmed.length - 1) === '"') ||
     (trimmed.charAt(0) === "'" && trimmed.charAt(trimmed.length - 1) === "'"));
  return {
    present: rawString.length > 0,
    length: normalized.length,
    rawLength: rawString.length,
    hadSurroundingQuotes: hasMatchingQuotes,
    hadLeadingWhitespace: /^\s/.test(rawString),
    hadTrailingWhitespace: /\s$/.test(rawString),
    hadInnerWhitespace: /\s/.test(dequoted),
    hadBotPrefix: /^bot\d/i.test(dequoted),
    changedByNormalization: normalized !== rawString,
    validFormat: isValidTelegramToken(normalized)
  };
}

/**
 * Where INTERNAL customer notifications are delivered.
 *
 *   'admins' - one direct private message per id in TELEGRAM_ADMIN_IDS (current).
 *   'group'  - the legacy single TELEGRAM_SUPPORT_CHAT_ID chat.
 *
 * Both code paths are kept: TELEGRAM_NOTIFY_TARGET=group restores the previous
 * behaviour completely (group notifications AND private admins treated as
 * customers), so the change is revertible by configuration alone.
 */
const NOTIFY_TARGET_ADMINS = 'admins';
const NOTIFY_TARGET_GROUP = 'group';
const TELEGRAM_NOTIFY_TARGET_ENV = 'TELEGRAM_NOTIFY_TARGET';

/**
 * Resolve the notification target. A missing or unrecognised value falls back
 * to 'admins' (the current behaviour), so a typo can never silently re-enable
 * group forwarding.
 */
function resolveNotifyTarget(raw) {
  const value = String(raw === null || raw === undefined ? '' : raw).trim().toLowerCase();
  return value === NOTIFY_TARGET_GROUP ? NOTIFY_TARGET_GROUP : NOTIFY_TARGET_ADMINS;
}

/** Resolve Telegram configuration from an env-shaped object. Never logs values. */
function resolveTelegramConfig(env) {
  const e = env || {};
  const baseUrl = String(e.BASE_URL || '').trim().replace(/\/+$/, '');
  // Normalize formatting damage only (quotes/whitespace). The value itself is
  // never altered: if it still contains characters Telegram does not allow, it
  // is reported as INVALID rather than silently rewritten, because a silently
  // mutated credential is worse than a loud configuration error.
  const webhookSecret = stripSurroundingQuotes(String(e.TELEGRAM_WEBHOOK_SECRET || '').trim()).trim();
  return {
    token: normalizeTelegramToken(e.TELEGRAM_BOT_TOKEN),
    // Canonicalized: a pasted id can carry Unicode dashes/digits, quotes or
    // invisible characters that would make it never match a real update.
    supportChatId: canonicalizeTelegramChatId(e.TELEGRAM_SUPPORT_CHAT_ID),
    adminIds: parseAdminIds(e.TELEGRAM_ADMIN_IDS),
    // Customer notifications no longer use the support group by default; the
    // group path stays selectable for a one-variable revert.
    notifyTarget: resolveNotifyTarget(e[TELEGRAM_NOTIFY_TARGET_ENV]),
    // Same class of damage as the token: a quoted value is rejected by Telegram
    // ("secret token contains illegal characters").
    webhookSecret,
    webhookSecretValid: isValidTelegramWebhookSecret(webhookSecret),
    baseUrl
  };
}

/** Constant-time string comparison (used for the webhook secret). */
function timingSafeStringEqual(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Verify the Telegram webhook secret token. Fails closed: no configured secret
 * or no provided header means "not verified".
 */
function verifyTelegramWebhookSecret(provided, expected) {
  if (!expected) return false;
  if (!provided) return false;
  return timingSafeStringEqual(provided, expected);
}

/** True when the bot has everything it needs to receive updates. */
function isTelegramConfigured(config) {
  if (!config) return false;
  return Boolean(config.token && config.webhookSecret);
}

/** Telegram hard-caps message text at 4096 characters. */
function truncateForTelegram(text, max = TELEGRAM_MAX_MESSAGE_LENGTH) {
  const s = text === null || text === undefined ? '' : String(text);
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + '…';
}

/** Message text/caption, or '' when the update carries neither (photo, sticker, ...). */
function extractMessageText(message) {
  if (!message) return '';
  if (typeof message.text === 'string') return message.text;
  if (typeof message.caption === 'string') return message.caption;
  return '';
}

/** Human-readable name for a Telegram sender. */
function telegramDisplayName(from) {
  const f = from || {};
  const name = [f.first_name, f.last_name].filter(Boolean).join(' ').trim();
  if (name) return name;
  if (f.username) return '@' + f.username;
  if (f.id !== undefined && f.id !== null) return 'user ' + f.id;
  return null;
}

/**
 * Parse a bot command. Returns null for non-commands.
 * Handles the group form `/chatid@ArbitrixSupportBot`.
 */
function parseCommand(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed.charAt(0) !== '/') return null;
  const spaceAt = trimmed.search(/\s/);
  const head = spaceAt === -1 ? trimmed : trimmed.slice(0, spaceAt);
  const rest = spaceAt === -1 ? '' : trimmed.slice(spaceAt + 1).trim();
  const name = head.slice(1).split('@')[0].toLowerCase();
  if (!/^[a-z0-9_]+$/.test(name)) return null;
  return { name, rest, args: rest ? rest.split(/\s+/) : [] };
}

/**
 * Decide what an update is and who sent it.
 *
 * Returns one of:
 *   { kind: 'ignore', reason }
 *   { kind: 'user',   chatId, chatType, fromId, isAdmin, message, text, command }
 *   { kind: 'group',  chatId, chatType, chatTitle, fromId, isAdmin, message, text, command }
 *   { kind: 'chatid', chatId, chatType, chatTitle, fromId, isAdmin, message, text, command }
 *
 * Group messages are only accepted from the configured support group, EXCEPT
 * while TELEGRAM_SUPPORT_CHAT_ID is unset - in that window admin messages are
 * accepted from any group so the bot can answer /chatid for setup.
 *
 * A configured operator's `/chatid` or `/id` in ANY OTHER group is a separate,
 * deliberately narrow exception: it is answered in the operator's PRIVATE chat
 * (kind 'chatid') so a group's id is never posted to its members. No other
 * command is accepted from a foreign group, and a non-operator message there is
 * still ignored silently.
 */
function routeUpdate(update, config) {
  const cfg = config || { adminIds: [], supportChatId: null };
  const adminIds = Array.isArray(cfg.adminIds) ? cfg.adminIds.map(String) : [];
  const notifyTarget = resolveNotifyTarget(cfg.notifyTarget);
  if (!update || typeof update !== 'object') return { kind: 'ignore', reason: 'no-update' };

  // ------------------------------------------------------------- callbacks
  // An inline-keyboard press (currently only /language). Accepted ONLY when the
  // press came from a PRIVATE chat AND that chat belongs to the user who pressed
  // it (chat.id === from.id). Because the conversation is then resolved from the
  // presser's OWN chat id, a press can never address somebody else's
  // conversation - no caller-supplied conversation identifier is trusted.
  if (update.callback_query) {
    const query = update.callback_query;
    const queryMessage = query.message || null;
    const queryChat = queryMessage && queryMessage.chat ? queryMessage.chat : null;
    const queryFrom = query.from || {};
    if (!queryChat || queryChat.id === undefined || queryChat.id === null) {
      return { kind: 'ignore', reason: 'callback-no-chat' };
    }
    if (queryChat.type !== 'private') return { kind: 'ignore', reason: 'callback-not-private' };
    const queryChatId = String(queryChat.id);
    const queryFromId = queryFrom.id === undefined || queryFrom.id === null ? null : String(queryFrom.id);
    if (queryFromId === null || queryFromId !== queryChatId) {
      return { kind: 'ignore', reason: 'callback-chat-mismatch' };
    }
    return {
      kind: 'callback',
      chatId: queryChatId,
      chatType: 'private',
      fromId: queryFromId,
      // WHO pressed: `callback_query.from`. Deliberately exposed because
      // `message.from` on a callback is the BOT (the inline keyboard lives on the
      // bot's own message), so any handler that reads the presser out of
      // `route.message.from` would store @ArbitrixSupportBot as the customer.
      from: queryFrom,
      isAdmin: adminIds.indexOf(queryFromId) !== -1,
      message: queryMessage,
      text: null,
      command: null,
      callbackId: query.id === undefined || query.id === null ? null : String(query.id),
      callbackData: typeof query.data === 'string' ? query.data : null
    };
  }

  const message = update.message || update.edited_message;
  if (!message || !message.chat) return { kind: 'ignore', reason: 'no-message' };

  // New members joining a group arrive as a SERVICE message with no text, so
  // they must be recognised before any text parsing. Only groups/supergroups can
  // produce a join; everything else falls through to the normal routing.
  if (Array.isArray(message.new_chat_members) && message.new_chat_members.length
      && (message.chat.type === 'group' || message.chat.type === 'supergroup')) {
    const members = message.new_chat_members
      .filter((m) => m && m.id !== undefined && m.id !== null)
      .map((m) => ({
        id: String(m.id),
        // The member's OWN Telegram first name, used to personalise the welcome.
        // Raw here (Telegram-supplied, user-controlled); the content layer
        // sanitises it before it reaches the message.
        firstName: typeof m.first_name === 'string' ? m.first_name : null,
        name: telegramDisplayName(m),
        isBot: m.is_bot === true
      }));
    return {
      kind: 'join',
      chatId: message.chat.id !== undefined && message.chat.id !== null ? String(message.chat.id) : null,
      chatType: message.chat.type,
      chatTitle: message.chat.title || null,
      messageId: message.message_id !== undefined && message.message_id !== null ? String(message.message_id) : null,
      members
    };
  }

  const chatType = message.chat.type;
  const chatId = message.chat.id !== undefined && message.chat.id !== null ? String(message.chat.id) : null;
  const from = message.from || {};
  const fromId = from.id !== undefined && from.id !== null ? String(from.id) : null;
  const isAdmin = fromId !== null && adminIds.indexOf(fromId) !== -1;
  const text = extractMessageText(message);
  // `replyToMessageId` lets an operator answer an inbox notification by simply
  // replying to it; nothing else reads it.
  const replyToMessageId = message.reply_to_message && message.reply_to_message.message_id !== undefined
    && message.reply_to_message.message_id !== null
    ? String(message.reply_to_message.message_id)
    : null;
  const base = { chatId, chatType, fromId, isAdmin, message, text, replyToMessageId, command: parseCommand(text) };

  if (chatType === 'private') {
    // A configured operator talking to the bot ONE-TO-ONE is routed to the
    // operator handler, so /reply, /close, /escalate, /chatid and replying to a
    // notification all work in the very chat the notification arrives in. Every
    // other private chat stays a customer conversation, unchanged.
    //
    // Gated on the notification target so TELEGRAM_NOTIFY_TARGET=group restores
    // the previous behaviour exactly (admins were only recognised in a group).
    if (isAdmin && notifyTarget === NOTIFY_TARGET_ADMINS) {
      return Object.assign({ kind: 'admin' }, base);
    }
    return Object.assign({ kind: 'user' }, base);
  }

  if (chatType === 'group' || chatType === 'supergroup') {
    const isSupportGroup = Boolean(cfg.supportChatId) && chatId === String(cfg.supportChatId);
    const commandName = base.command ? base.command.name : null;
    const wantsChatId = commandName === 'chatid' || commandName === 'id';

    // A configured operator asking for the id from a group we do not otherwise
    // serve: answer PRIVATELY (handleChatIdPrivate) so the id is never posted to
    // the group. This is the ONLY command accepted from a foreign group.
    if (!isSupportGroup && isAdmin && wantsChatId) {
      return Object.assign({ kind: 'chatid', chatTitle: message.chat.title || null }, base);
    }

    if (!isSupportGroup) {
      // Unchanged: with no support group configured an operator may still use any
      // group as the console (the bootstrap window), and everybody else is
      // ignored. Once a support group IS configured every other group is ignored.
      if (!cfg.supportChatId) {
        if (!isAdmin) return { kind: 'ignore', reason: 'unconfigured-group-non-admin' };
        return Object.assign({ kind: 'group', chatTitle: message.chat.title || null }, base);
      }
      return { kind: 'ignore', reason: 'other-group' };
    }

    return Object.assign({ kind: 'group', chatTitle: message.chat.title || null }, base);
  }

  return { kind: 'ignore', reason: 'unsupported-chat-type' };
}

/** Bounded set of recently seen update ids (guards Telegram redeliveries). */
function createUpdateDeduper({ max = 1000 } = {}) {
  const seen = new Set();
  const order = [];
  return {
    has(updateId) {
      if (updateId === null || updateId === undefined) return false;
      return seen.has(String(updateId));
    },
    remember(updateId) {
      if (updateId === null || updateId === undefined) return;
      const key = String(updateId);
      if (seen.has(key)) return;
      seen.add(key);
      order.push(key);
      while (order.length > max) seen.delete(order.shift());
    },
    size() { return seen.size; }
  };
}

/** Bounded insertion-ordered map (group message id -> user chat id). */
function createLimitedMap({ max = 500 } = {}) {
  const map = new Map();
  return {
    get(key) {
      if (key === null || key === undefined) return null;
      return map.get(String(key)) || null;
    },
    set(key, value) {
      const k = String(key);
      if (map.has(k)) map.delete(k);
      map.set(k, value);
      while (map.size > max) map.delete(map.keys().next().value);
    },
    size() { return map.size; }
  };
}

/**
 * The label an agent sees for the customer: `@username` when Telegram gives us
 * one, otherwise the Telegram display name, otherwise 'unknown'.
 */
function customerLabel(conversation, from) {
  // The username carried by THIS message wins: it is the freshest value Telegram
  // gave us (the stored row is only as current as the last successful upsert).
  // Falls back to the stored row, then the display name.
  const username = (from && from.username) || (conversation && conversation.username);
  if (username) return '@' + String(username).replace(/^@/, '');
  return (conversation && conversation.display_name) || telegramDisplayName(from) || 'unknown';
}

/**
 * Internal operator notification for ONE customer message.
 *
 * This text is NEVER sent to the customer - it goes only to the configured
 * notification recipients (a private message to each TELEGRAM_ADMIN_IDS id by
 * default, or the legacy TELEGRAM_SUPPORT_CHAT_ID group). It carries everything
 * an operator needs to act:
 * the customer handle, the conversation number (the documented /reply handle),
 * the raw chat id (also accepted by /reply) and the customer's message.
 */
function buildForwardText(conversation, chatId, name, text, extras) {
  const e = extras || {};
  const language = normalizeLanguage(e.language);
  const lines = [
    tOperator('notifyTitle'),
    '',
    `Customer: ${name || 'unknown'}`,
    `Conversation: #${conversation.id}`,
    `Chat ID: ${chatId}`,
    tOperator('notifyLanguage', {
      language: languageName(language) + (e.languageSource === 'detected' ? ' (auto-detected)' : '')
    }),
    ''
  ];
  if (language === DEFAULT_LANGUAGE) {
    // The original is already English, so a "translation" would be a no-op and
    // is deliberately omitted (this also keeps the English notice unchanged).
    lines.push(tOperator('notifyMessage'), text);
  } else {
    // The ORIGINAL is always preserved and shown FIRST; the English translation
    // is additive and is explicitly marked unavailable when we cannot produce it.
    lines.push(tOperator('notifyOriginal', { language: languageName(language) }), text, '');
    lines.push(tOperator('notifyTranslation'));
    lines.push(e.translation || tOperator('notifyNoTranslation'));
  }
  // Tell the operator at a glance what the bot actually did. Only a successful,
  // confident customer send carries the reply text; a fallback never claims the
  // approved answer was delivered.
  const statusLines = buildNotificationStatusLines(e.status, e.answer);
  if (statusLines.length) lines.push('', ...statusLines);
  lines.push('', `Reply to this message here in this chat, or use: /reply ${conversation.id} <message>`);
  return lines.join('\n');
}

/** Bound the "Customer answer" quoted back to the operator. */
const NOTIFICATION_ANSWER_MAX_CHARS = 600;

/**
 * The operator-facing status block (empty for an unknown/absent status).
 *
 * Operator strings only - this is never customer-facing, and the customer
 * answer is included ONLY for a confirmed bot reply.
 */
function buildNotificationStatusLines(status, answer) {
  const value = String(status || '');
  if (value === NOTIFICATION_STATUS.BOT_REPLIED) {
    const lines = [tOperator('notifyStatusBotReplied'), tOperator('notifyStatusBotRepliedDetail')];
    const shown = summarizeNotificationAnswer(answer);
    if (shown) lines.push('', tOperator('notifyCustomerAnswer'), shown);
    return lines;
  }
  if (value === NOTIFICATION_STATUS.HUMAN_NEEDED) {
    return [tOperator('notifyStatusHumanNeeded'), tOperator('notifyStatusHumanNeededDetail')];
  }
  if (value === NOTIFICATION_STATUS.HUMAN_REQUESTED) {
    return [tOperator('notifyStatusHumanRequested'), tOperator('notifyStatusHumanRequestedDetail')];
  }
  if (value === NOTIFICATION_STATUS.HUMAN_CONVERSATION) {
    return [tOperator('notifyStatusHumanConversation'), tOperator('notifyStatusHumanConversationDetail')];
  }
  return [];
}

/** The customer-facing text the bot actually sent, trimmed and bounded. */
function summarizeNotificationAnswer(answer) {
  const text = String(answer === null || answer === undefined ? '' : answer).trim();
  if (!text) return '';
  if (text.length <= NOTIFICATION_ANSWER_MAX_CHARS) return text;
  return text.slice(0, NOTIFICATION_ANSWER_MAX_CHARS - 1) + '…';
}

/** Internal operator notification for an escalation request. */
function buildEscalationNotice(conversation, route, reason, extras) {
  const e = extras || {};
  const from = route && route.message ? route.message.from : null;
  const language = normalizeLanguage(e.language);
  // The reason is NOT always the customer's own words: /escalate without a text uses
  // our own English constant. Its language is therefore tracked separately from the
  // customer's (which still labels the notice), so an English reason is printed as
  // English instead of being translated and reported "unavailable".
  const reasonLanguage = normalizeLanguage(e.reasonLanguage || e.language);
  const lines = [
    '⚠️ Escalation requested',
    `Conversation: #${conversation.id}`,
    `Customer: ${customerLabel(conversation, from)}`,
    `Chat ID: ${route ? route.chatId : conversation.telegram_chat_id}`,
    tOperator('notifyLanguage', { language: languageName(language) })
  ];
  if (reasonLanguage === DEFAULT_LANGUAGE) {
    lines.push(`Reason: ${reason}`);
  } else {
    lines.push(tOperator('notifyOriginal', { language: languageName(reasonLanguage) }), reason, '');
    lines.push(tOperator('notifyTranslation'));
    lines.push(e.translation || tOperator('notifyNoTranslation'));
  }
  // An escalation IS an explicit human request, so the status is fixed. The
  // operator can be told this without inspecting the message text.
  const statusLines = buildNotificationStatusLines(e.status || NOTIFICATION_STATUS.HUMAN_REQUESTED);
  if (statusLines.length) lines.push('', ...statusLines);
  lines.push('', `Reply to this message here in this chat, or use: /reply ${conversation.id} <message>`);
  return truncateForTelegram(lines.join('\n'));
}

/** Telegram Bot API client. The token lives only inside the request URL. */
function createTelegramTransport({ token, fetchImpl } = {}) {
  // undefined -> use the global fetch; an explicit value (including null) wins,
  // so callers can pass an implementation or deliberately none.
  const doFetch = fetchImpl === undefined
    ? (typeof fetch === 'function' ? fetch : null)
    : fetchImpl;
  const safe = (message) => String(message === undefined || message === null ? '' : message)
    .split(String(token || '\u0000')).join('***');

  // Outcome of the most recent Telegram API call: HTTP status plus Telegram's
  // error_code/description, scrubbed of the token. Never carries the request
  // body, the chat id or any customer content.
  let lastCall = null;

  async function call(method, payload) {
    // Resolved here rather than at construction so a runtime without a global
    // fetch can still boot the app while the bot stays unconfigured.
    if (typeof doFetch !== 'function') {
      throw new Error(`No fetch implementation available for Telegram ${method}`);
    }
    let res;
    try {
      res = await doFetch(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {})
      });
    } catch (err) {
      lastCall = {
        method,
        httpStatus: null,
        ok: false,
        errorCode: null,
        description: safe(err && err.message).slice(0, 200),
        at: new Date().toISOString()
      };
      throw new Error(`Telegram ${method} request failed: ${safe(err && err.message)}`);
    }
    let body = null;
    try {
      body = await res.json();
    } catch (err) {
      body = null;
    }
    const ok = Boolean(res.ok && body && body.ok === true);
    lastCall = {
      method,
      httpStatus: typeof res.status === 'number' ? res.status : null,
      ok,
      errorCode: body && body.error_code ? body.error_code : null,
      retryAfter: body && body.parameters && body.parameters.retry_after
        ? Number(body.parameters.retry_after)
        : null,
      description: body && body.description
        ? safe(body.description).slice(0, 200)
        : (ok ? null : `HTTP ${res.status}`),
      at: new Date().toISOString()
    };
    if (!ok || !body || body.ok !== true) {
      const description = body && body.description ? body.description : `HTTP ${res.status}`;
      const failure = new Error(`Telegram ${method} failed: ${safe(description)}`);
      // Attach the machine-readable parts so callers do not have to parse the
      // message: a 429 carries retry_after, which the publisher's backoff uses.
      if (lastCall.retryAfter) failure.retryAfter = lastCall.retryAfter;
      if (lastCall.httpStatus) failure.httpStatus = lastCall.httpStatus;
      if (lastCall.errorCode) failure.errorCode = lastCall.errorCode;
      throw failure;
    }
    return body.result;
  }

  return {
    sendMessage(chatId, text, options) {
      return call('sendMessage', Object.assign(
        { chat_id: chatId, text: truncateForTelegram(text), disable_web_page_preview: true },
        options || {}
      ));
    },
    /**
     * Send a video. Added for the optional deposit walkthrough; the caption is
     * truncated by Telegram's own limit, so callers pass short text.
     */
    sendVideo(chatId, video, options) {
      return call('sendVideo', Object.assign(
        { chat_id: chatId, video, supports_streaming: true },
        options || {}
      ));
    },
    setWebhook(params) {
      return call('setWebhook', params || {});
    },
    getWebhookInfo() {
      return call('getWebhookInfo', {});
    },
    getMe() {
      return call('getMe', {});
    },
    /**
     * Acknowledge an inline-keyboard press, which is what stops Telegram leaving
     * the button spinning. `options.text` shows a short toast to the user.
     */
    answerCallbackQuery(callbackQueryId, options) {
      return call('answerCallbackQuery', Object.assign(
        { callback_query_id: callbackQueryId },
        options || {}
      ));
    },
    /**
     * Pin a message in a chat. Requires the bot to be an administrator with the
     * "pin messages" right; a failure is returned to the caller, never retried
     * here.
     */
    pinChatMessage(chatId, messageId, options) {
      return call('pinChatMessage', Object.assign(
        { chat_id: chatId, message_id: messageId, disable_notification: true },
        options || {}
      ));
    },
    getLastCall() {
      return lastCall;
    }
  };
}

/**
 * Call a Telegram Bot API method and return a SAFE summary instead of throwing.
 *
 * createTelegramTransport.call() throws on a non-2xx response and hides the
 * HTTP status, so an operator cannot tell a 404 "Not Found" (malformed or wrong
 * bot token) from a 400 (bad parameters) or a network failure. This helper
 * returns the status/ok/description so a diagnosis can be made, while never
 * including the bot token in the returned object or the error text.
 *
 * @returns {Promise<{httpStatus:number|null, ok:boolean, errorCode:number|null,
 *                    description:string, result:object|null}>}
 */
async function probeTelegramMethod({ token, method, payload, fetchImpl } = {}) {
  const safeToken = normalizeTelegramToken(token);
  const doFetch = fetchImpl === undefined
    ? (typeof fetch === 'function' ? fetch : null)
    : fetchImpl;
  const scrub = (text) => String(text === null || text === undefined ? '' : text)
    .split(String(safeToken || '\u0000')).join('***');

  if (!safeToken) {
    return { httpStatus: null, ok: false, errorCode: null, description: 'TELEGRAM_BOT_TOKEN is not set', result: null };
  }
  if (typeof doFetch !== 'function') {
    return { httpStatus: null, ok: false, errorCode: null, description: 'No fetch implementation available for Telegram', result: null };
  }

  let res;
  try {
    res = await doFetch(`${TELEGRAM_API_BASE}/bot${safeToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {})
    });
  } catch (err) {
    return {
      httpStatus: null,
      ok: false,
      errorCode: null,
      description: scrub('Request failed: ' + (err && err.message ? err.message : err)),
      result: null
    };
  }

  let body = null;
  try { body = await res.json(); } catch (e) { body = null; }
  const httpStatus = typeof res.status === 'number' ? res.status : null;
  const ok = Boolean(body && body.ok === true);
  const description = body && body.description
    ? scrub(body.description)
    : (ok ? '' : 'HTTP ' + httpStatus);
  return {
    httpStatus,
    ok,
    errorCode: body && body.error_code ? body.error_code : null,
    description,
    result: ok && body.result && typeof body.result === 'object' ? body.result : null
  };
}

/**
 * Extract only the non-secret identity fields from a getMe result.
 * Bot usernames/ids are public, so this is safe to show an operator.
 */
function summarizeTelegramBot(result) {
  if (!result || typeof result !== 'object') return { botId: null, botUsername: null };
  return {
    botId: result.id !== undefined && result.id !== null ? result.id : null,
    botUsername: typeof result.username === 'string' ? result.username : null
  };
}

/** Extract only the non-secret fields from a getWebhookInfo result. */
function summarizeTelegramWebhook(result) {
  if (!result || typeof result !== 'object') return null;
  return {
    url: typeof result.url === 'string' ? result.url : '',
    pendingUpdateCount: result.pending_update_count || 0,
    lastErrorDate: result.last_error_date || null,
    lastErrorMessage: result.last_error_message || null
  };
}

/**
 * Updates the bot asks Telegram to deliver.
 *
 * Telegram treats this list as a DELIVERY WHITELIST: an update type that is not
 * listed is never sent to the webhook at all. Omitting `callback_query` therefore
 * silently disables every inline button the bot sends - the customer sees only the
 * local pressed state (no toast, no action) and NOTHING is recorded anywhere:
 * Telegram does not error for a filtered type, so `pending_update_count` stays 0
 * and `last_error_message` stays blank while every registration looks healthy.
 *
 * Keep this list in step with every kind of update the bot handles (see
 * routeUpdate): messages, edits of messages, and inline-keyboard presses.
 */
const TELEGRAM_ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query'];

/**
 * Decide whether the registered webhook must be re-asserted.
 *
 * Re-registration is required when the registered URL is not ours, or when
 * Telegram recorded a delivery error. A rejected secret token, a wrong path and
 * an unreachable host all surface to Telegram as a failed delivery and land in
 * `lastErrorMessage`, so this single check covers every "registered but the bot
 * never replies" case.
 *
 * Pure: no network, no secrets. `webhookSummary` comes from
 * summarizeTelegramWebhook(getWebhookInfo()).
 */
function planWebhookRegistration(webhookSummary, expectedUrl) {
  const info = webhookSummary || null;
  const currentUrl = info && typeof info.url === 'string' ? info.url : '';
  const lastError = info && info.lastErrorMessage ? String(info.lastErrorMessage) : '';
  if (currentUrl !== expectedUrl) {
    return {
      needsRegistration: true,
      reason: currentUrl ? 'url-mismatch' : 'no-webhook-registered',
      currentUrl,
      lastError
    };
  }
  if (lastError) {
    return { needsRegistration: true, reason: 'telegram-last-error', currentUrl, lastError };
  }
  return { needsRegistration: false, reason: 'up-to-date', currentUrl, lastError };
}

/**
 * Build the bot from injected collaborators.
 *
 * @param {object} deps
 * @param {object} deps.config    - resolveTelegramConfig(...) output
 * @param {object} deps.store     - see services/TelegramSupportStore.js
 * @param {object} deps.transport - createTelegramTransport(...) output
 * @param {object} [deps.logger]  - console-like logger (never receives secrets)
 * @param {object} [deps.deduper] - createUpdateDeduper(...) output
 * @param {object} [deps.threadMap] - createLimitedMap(...) output
 * @param {object} [deps.supportAI] - OPTIONAL support AI answerer
 *   (services/support/SupportAIService.js). Absent = AI off = the standard guide
 *   text. It receives ONLY the customer's message text and returns a string;
 *   it has no database, trading, withdrawal or account access.
 * @param {function} [deps.linkAccount] - OPTIONAL async ({ payload, chatId,
 *   telegramUserId }) => { ok, already?, reason? }. Consumes a single-use linking
 *   token. Absent = `/start lk_...` answers "temporarily unavailable".
 * @param {function} [deps.unlinkAccount] - OPTIONAL async ({ chatId,
 *   telegramUserId }) => { ok, removed }. Revokes the link for that chat.
 */
/**
 * Resolve the optional deposit-tutorial video URL.
 *
 * Disabled by default: an unset, blank, relative or non-https value keeps the bot
 * byte-identical to the text-only behaviour. Only an absolute https URL enables it,
 * so a typo can never make the bot send a broken or draft asset.
 */
function resolveDepositTutorialUrl(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { url: null, enabled: false, reason: 'unset' };
  let parsed = null;
  try {
    parsed = new URL(value);
  } catch (error) {
    return { url: null, enabled: false, reason: 'invalid-url' };
  }
  if (parsed.protocol !== 'https:') return { url: null, enabled: false, reason: 'not-https' };
  if (!parsed.hostname) return { url: null, enabled: false, reason: 'invalid-url' };
  return { url: value, enabled: true, reason: null };
}

/** True when the answered knowledge entry is a deposit question. */
function isDepositAnswer(reply) {
  if (!reply || typeof reply !== 'object') return false;
  if (reply.category === 'deposits') return true;
  return typeof reply.entryId === 'string' && reply.entryId.indexOf('deposits.') === 0;
}

function createTelegramSupportBot({ config, store, transport, logger, deduper, threadMap, supportAI,
                                  translator, onNewMembers, marketing, linkAccount, unlinkAccount,
                                  depositTutorialUrl, conversationEngine, stateCacheTtlMs, inbox }) {
  if (!store) throw new Error('createTelegramSupportBot requires a store');
  if (!transport) throw new Error('createTelegramSupportBot requires a transport');
  const log = logger || console;
  const cfg = config || {};
  // Optional AI answerer (Stage 2). Absent/null => AI off => standard guide text.
  // It is only ever handed the customer's message text (see composeCustomerReply).
  const ai = supportAI && typeof supportAI.ask === 'function' ? supportAI : null;
  // Optional TRANSLATION layer (see services/support/SupportTranslator.js). It is
  // independent of the answering layer: with `translator` absent, non-English
  // customers still get localized fixed strings, and English operator replies are
  // sent untranslated WITH an explicit notice to the operator.
  const translate = translator && typeof translator.fromEnglish === 'function' ? translator : null;
  const adminIds = Array.isArray(cfg.adminIds) ? cfg.adminIds.map(String) : [];
  // 'admins' (default) delivers one private message per TELEGRAM_ADMIN_IDS id;
  // 'group' is the legacy support-group path kept for revert.
  const notifyTarget = resolveNotifyTarget(cfg.notifyTarget);
  // Optional deposit walkthrough video. OFF unless an absolute https URL is
  // configured; every reply path stays byte-identical while it is off (see
  // sendDepositTutorial).
  const depositTutorial = resolveDepositTutorialUrl(depositTutorialUrl);
  // Optional HUMAN-ONLY support inbox bridge (services/SupportInboxBridge.js). It
  // gets first refusal on operator messages so /kxreply, /kxresolve, /kxassign and
  // plain replies to a notification land in the in-app conversation. Absent => the
  // bot behaves exactly as before.
  const supportInbox = inbox && typeof inbox.tryHandle === 'function' ? inbox : null;

  async function trySupportInbox(route, update) {
    if (!supportInbox) return null;
    try {
      return await supportInbox.tryHandle(route, update);
    } catch (error) {
      log.warn && log.warn('[Telegram] inbox bridge failed: ' + (error && error.message));
      return null;
    }
  }

  const routingConfig = { adminIds, supportChatId: cfg.supportChatId || null, notifyTarget };
  const seenUpdates = deduper || createUpdateDeduper({ max: 1000 });
  const forwarded = threadMap || createLimitedMap({ max: 500 });
  // Update ids already answered with the storage-degraded notice, so Telegram's
  // retries do not send the customer one apology per attempt.
  const degradedAcks = createUpdateDeduper({ max: 500 });

  // Durable conversational state (migration 047: telegram_support_conversations.context).
  // The row is the durable copy (it survives a restart/deploy); this bounded cache
  // is the live copy for the current process and is also what keeps short replies
  // working in an environment where the migration has not been applied yet.
  const stateCache = createLimitedMap({ max: 1000 });
  // Tests pass 0 to force a durable re-read on every load; production uses the
  // module default. An invalid value falls back to the default.
  const stateTtlMs = Number.isFinite(Number(stateCacheTtlMs)) && Number(stateCacheTtlMs) >= 0
    ? Number(stateCacheTtlMs)
    : STATE_CACHE_TTL_MS;
  const engine = conversationEngine && typeof conversationEngine.planTurn === 'function'
    ? conversationEngine
    : ConversationEngine;
  let contextPersistenceDisabled = false;
  let stateRefreshWarned = false;

  // Secret-free delivery telemetry: enough to locate the exact failing stage of
  // a delivery without ever recording a token, secret, JWT or message text.
  /**
   * Delivery trace.
   *
   * Records enough to locate the exact failing stage of a Telegram delivery
   * WITHOUT any secret or customer content: how many requests arrived, how many
   * passed/failed the secret check, the last update timestamp, the last routing
   * action, the last processing stage, the HTTP status we answered with, and the
   * outcome of the last Telegram API call (sendMessage status + description).
   */
  const stats = {
    requestsReceived: 0,
    secretPassed: 0,
    secretRejected: 0,
    updatesReceived: 0,
    duplicateUpdates: 0,
    processed: 0,
    ignored: 0,
    repliesSent: 0,
    storageFailures: 0,
    // Optional deposit walkthrough video: counts only, never the URL.
    tutorialsSent: 0,
    tutorialsFailed: 0,
    // Notification outcomes (customer messages + escalations). Counted
    // separately from repliesSent because they go to the OPERATORS, not to the
    // customer, and because "skipped" is a silent failure mode that must be
    // visible to an operator.
    notificationsSent: 0,
    notificationsFailed: 0,
    notificationsSkipped: 0,
    lastNotify: null,
    lastUpdateAt: null,
    lastUpdateId: null,
    lastAction: null,
    lastReason: null,
    lastStage: null,
    lastSecretRejectionAt: null,
    lastResponseStatus: null,
    lastResponseAt: null,
    lastPendingResult: null,
    lastErrorStage: null,
    lastError: null,
    lastErrorCode: null,
    lastErrorDetails: null,
    lastErrorHint: null,
    storageCause: null,
    lastRegistration: null,
    // Stage 2 AI answering. All zero while AI_SUPPORT_ENABLED is off.
    aiEnabled: Boolean(ai),
    aiReplies: 0,
    aiHandoffs: 0,
    aiFailures: 0,
    // Multilingual support. Counters only - never a message, a chat id or a key.
    languagesSupported: TELEGRAM_LANGUAGES.length,
    languageChanges: 0,
    languageRejected: 0,
    lastLanguage: null,
    languageDetected: 0,
    lastDetectedLanguage: null,
    lastDetection: null,
    translatorEnabled: Boolean(translate),
    translationsSucceeded: 0,
    translationsFailed: 0,
    lastTranslationReason: null,
    adminRepliesTranslated: 0,
    // Cases where the AI answered in the wrong language (Arabic script check) or
    // the approved English text could not be localized. Visible so a language
    // regression is observable rather than silent.
    aiLanguageMisses: 0,
    // Conversational dialogue layer - counters only, never message content.
    conversationalReplies: 0,
    knowledgeAnswers: 0,
    clarifications: 0,
    automationSuppressed: 0,
    tutorialLinksSent: 0,
    // True while the durable context column is writable; false means migration
    // 047 is absent (or the write failed) and state lives in this process only.
    conversationStatePersisted: true,
    // Durable re-reads after the cache expired (and skipped stale writes), so an
    // operator can tell a stale-cache problem from a storage problem.
    stateRefreshes: 0,
    staleStateWritesSkipped: 0
  };

  // Removes the bot token AND any account-linking payload (`lk_...`) from a log
  // line: an unexpected error string must never leak a single-use link token.
  const scrub = (message) => String(message === undefined || message === null ? '' : message)
    .replace(/lk_[A-Za-z0-9_-]{20,128}/g, 'lk_[redacted]')
    .split(String(cfg.token || '\u0000')).join('***')
    .slice(0, 300);

  function getStats() {
    return Object.assign({}, stats);
  }

  /** Called by the webhook route when the secret header is missing/mismatched. */
  function recordRejectedSecret() {
    stats.secretRejected += 1;
    stats.lastSecretRejectionAt = new Date().toISOString();
    stats.lastStage = 'secret-rejected';
    stats.lastPendingResult = 'rejected (Telegram records last_error_message and retries)';
  }

  /** Called by the webhook route for every POST it receives, before validation. */
  function recordRequest() {
    stats.requestsReceived += 1;
  }

  /** Called by the webhook route once the secret header has been verified. */
  function recordSecretPassed() {
    stats.secretPassed += 1;
  }

  /** Record the HTTP status this server answered the webhook with. */
  function noteResponse(statusCode) {
    stats.lastResponseStatus = statusCode;
    stats.lastResponseAt = new Date().toISOString();
    if (statusCode >= 200 && statusCode < 300) {
      stats.lastPendingResult = 'acknowledged 2xx (update leaves the Telegram pending queue)';
    } else if (statusCode === 401) {
      stats.lastPendingResult = 'rejected 401 (Telegram sets last_error_message and retries)';
    } else if (statusCode >= 500) {
      stats.lastPendingResult = 'retry 5xx (Telegram keeps it pending and retries)';
    } else {
      stats.lastPendingResult = `not-acknowledged ${statusCode} (Telegram keeps it pending and retries)`;
    }
  }

  /** Mark the phase of the update currently being processed. */
  function markStage(stage) {
    stats.lastStage = stage;
  }

  const warn = (message) => {
    if (log && typeof log.warn === 'function') log.warn(`[Telegram] ${message}`);
  };

  function getConfig() {
    return {
      token: cfg.token || '',
      supportChatId: cfg.supportChatId || null,
      adminIds: adminIds.slice(),
      notifyTarget,
      webhookSecret: cfg.webhookSecret || '',
      webhookSecretValid: isValidTelegramWebhookSecret(cfg.webhookSecret),
      baseUrl: cfg.baseUrl || ''
    };
  }

  function status() {
    return {
      configured: isTelegramConfigured(cfg),
      tokenConfigured: Boolean(cfg.token),
      webhookSecretConfigured: Boolean(cfg.webhookSecret),
      // Telegram-compatibility of the configured secret - booleans and a length
      // only, never the value. False means setWebhook will be REJECTED, which
      // silently leaves the previous webhook registration in place.
      webhookSecretFormatValid: isValidTelegramWebhookSecret(cfg.webhookSecret),
      webhookSecretLength: String(cfg.webhookSecret || '').length,
      webhookSecretIssues: describeTelegramWebhookSecret(cfg.webhookSecret),
      supportChatConfigured: Boolean(cfg.supportChatId),
      adminIdsConfigured: adminIds.length > 0,
      // Where customer notifications ACTUALLY go: 'admins' = one private message
      // per TELEGRAM_ADMIN_IDS id; 'group' = the legacy support-group path.
      notifyTarget,
      notifyRecipients: resolveNotifyRecipients().length,
      baseUrlConfigured: Boolean(cfg.baseUrl),
      webhookPath: '/api/telegram/webhook',
      // Whether the configured client can actually reach the Telegram tables.
      // Populated by checkStorage() at boot; null until then.
      storage: stats.lastErrorStage === 'storage-preflight'
        ? { ok: false, cause: stats.storageCause, code: stats.lastErrorCode, error: stats.lastError }
        : null,
      seenUpdates: seenUpdates.size(),
      threadedReplies: forwarded.size(),
      // Stage 2: whether the AI answerer is wired in, and which provider backs
      // it. Booleans/name only - never an API key or any configuration value.
      supportAIEnabled: Boolean(ai),
      aiProvider: ai && typeof ai.providerName === 'function' ? ai.providerName() : null,
      // In-app <-> Telegram bridge: destination, tracked notifications and the
      // translation counters (counts and reason codes only - no content, no key).
      // Without this the bridge's translation activity was invisible in the status
      // route, which is part of why a silent fallback went unnoticed.
      inbox: supportInbox && typeof supportInbox.describe === 'function'
        ? supportInbox.describe()
        : null,
      // Multilingual support: the accepted set, and whether a translation provider
      // is wired in. Booleans/names/counts only - never an API key.
      languagesSupported: TELEGRAM_LANGUAGES.slice(),
      translationEnabled: Boolean(translate),
      translationProvider: translate && typeof translate.describe === 'function'
        ? translate.describe().provider
        : null,
      // Last Telegram API call outcome (sendMessage status + Telegram's own
      // description) - token scrubbed, no chat id, no message text.
      lastApiCall: transport.getLastCall ? transport.getLastCall() : null,
      // Outcome of the most recent OPERATOR notification: how many recipients
      // accepted it, how many were skipped (none configured) or rejected by
      // Telegram, with Telegram's own reason. Secret-free: no token, no chat id,
      // no message text.
      lastNotify: stats.lastNotify,
      stats: getStats()
    };
  }

  function messageId(message) {
    return message && message.message_id !== undefined ? message.message_id : null;
  }

  function updateId(update) {
    return update && update.update_id !== undefined ? update.update_id : null;
  }

  /**
   * Send to the customer and persist a reply row.
   *
   * `direction` distinguishes the two outbound kinds the live CHECK allows:
   * DIRECTION_BOT for an automated acknowledgement/reply (the default, which
   * every automated call site relies on) and DIRECTION_AGENT for a reply typed
   * by a human support agent. Returns Telegram's result.
   */
  async function sendOutbound(conversation, body, direction = DIRECTION_BOT, options) {
    markStage('sendMessage');
    const sent = await transport.sendMessage(conversation.telegram_chat_id, body, options);
    stats.repliesSent += 1;
    await store.insertMessage({
      conversationId: conversation.id,
      direction,
      body
    });
    return sent;
  }

  /**
   * Resolve the recipients of a customer notification, at CALL time.
   *
   *   'admins' -> one private chat per TELEGRAM_ADMIN_IDS entry. A bot cannot
   *               start a conversation, so each admin must have pressed /start
   *               in a private chat with this bot at least once; otherwise
   *               Telegram answers 403 and that recipient is reported as failed.
   *   'group'  -> the legacy single TELEGRAM_SUPPORT_CHAT_ID chat.
   */
  function resolveNotifyRecipients() {
    const current = getConfig();
    if (notifyTarget === NOTIFY_TARGET_GROUP) {
      return current.supportChatId
        ? [{ chatId: String(current.supportChatId), target: NOTIFY_TARGET_GROUP }]
        : [];
    }
    return current.adminIds.map((id) => ({ chatId: String(id), target: NOTIFY_TARGET_ADMINS }));
  }

  /**
   * Deliver ONE internal notification per configured recipient for a customer
   * message or an escalation.
   *
   * The ONLY customer->operator path, and the only place that decides where a
   * notification goes.
   *
   * Deliberate properties (each one is a past production failure mode):
   *   - recipients are resolved through getConfig() at CALL time, so a
   *     notification always uses the configuration the running process is
   *     actually using (never a stale value copied somewhere else);
   *   - having NO recipient is logged LOUDLY. Silently doing nothing is what
   *     made "the config looks right but nothing arrives" so hard to diagnose;
   *   - one recipient failing never stops the others: every recipient is
   *     attempted independently and the counts are reported;
   *   - a Telegram rejection logs Telegram's OWN reason (error_code +
   *     description, token-scrubbed) plus our HTTP status, not a generic
   *     'failed' line;
   *   - it NEVER throws. The customer's reply is always sent BEFORE this, so a
   *     missing, unauthorized or unreachable recipient can never break, delay or
   *     alter the customer experience;
   *   - it sends exactly ONCE per recipient - no retry loop - so a notification
   *     can never be duplicated for the same recipient.
   *
   * Returns { sent, skipped, messageId, messageIds, sentCount, failedCount,
   * error } and records the outcome in stats.lastNotify for the operator status
   * route. No chat id, token or message text is ever recorded there.
   */
  async function notifySupport({ conversation, text, kind, status }) {
    const at = new Date().toISOString();
    const notificationStatus = status || null;
    const recipients = resolveNotifyRecipients();
    // Distinct prefixes so an operator can tell WHICH delivery path fired. The
    // group wording is kept verbatim because it is a documented log signature
    // operators grep during a revert.
    const label = notifyTarget === NOTIFY_TARGET_GROUP
      ? 'support group notification'
      : 'support admin notification';

    if (recipients.length === 0) {
      stats.notificationsSkipped += 1;
      stats.lastNotify = {
        kind,
        status: notificationStatus,
        at,
        target: notifyTarget,
        recipients: 0,
        sent: false,
        skipped: true,
        sentCount: 0,
        failedCount: 0,
        error: notifyTarget === NOTIFY_TARGET_GROUP
          ? 'TELEGRAM_SUPPORT_CHAT_ID is not configured in this process'
          : 'TELEGRAM_ADMIN_IDS is not configured in this process'
      };
      warn(`${label} (${kind}) SKIPPED: ` +
        `${notifyTarget === NOTIFY_TARGET_GROUP ? 'TELEGRAM_SUPPORT_CHAT_ID' : 'TELEGRAM_ADMIN_IDS'} ` +
        'is not set in this RUNNING process. Set it in the host environment and restart the service - ' +
        'the value is read at startup.');
      return {
        sent: false,
        skipped: true,
        messageId: null,
        messageIds: [],
        sentCount: 0,
        failedCount: 0,
        error: 'no notification recipients configured'
      };
    }

    const messageIds = [];
    const failures = [];
    for (const recipient of recipients) {
      try {
        // Direct Telegram Bot API sendMessage: one call per recipient.
        const sent = await transport.sendMessage(recipient.chatId, text);
        const sentId = sent && sent.message_id !== undefined ? sent.message_id : null;
        if (sentId !== null && sentId !== undefined) messageIds.push(sentId);
        else failures.push({ error: 'sendMessage returned no message id', httpStatus: null, errorCode: null });
      } catch (err) {
        // The real reason, straight from Telegram when we have it.
        const last = typeof transport.getLastCall === 'function' ? transport.getLastCall() : null;
        failures.push({
          error: scrub((last && last.description) || (err && err.message) || 'unknown error'),
          httpStatus: last ? last.httpStatus : null,
          errorCode: last ? last.errorCode : null
        });
      }
    }

    stats.notificationsSent += messageIds.length;
    stats.notificationsFailed += failures.length;
    stats.lastNotify = {
      kind,
      status: notificationStatus,
      at: new Date().toISOString(),
      target: notifyTarget,
      recipients: recipients.length,
      sent: messageIds.length > 0,
      skipped: false,
      sentCount: messageIds.length,
      failedCount: failures.length,
      error: failures.length ? failures[0].error : null,
      httpStatus: failures.length ? failures[0].httpStatus : null,
      errorCode: failures.length ? failures[0].errorCode : null
    };

    if (failures.length) {
      const first = failures[0];
      const context = first.httpStatus !== null || first.errorCode !== null
        ? ` (http ${first.httpStatus}, error_code ${first.errorCode})`
        : '';
      // Loud + actionable, and never thrown: the customer has already been
      // answered on every call path.
      warn(`${label} (${kind}) FAILED for ${failures.length}/${recipients.length} recipient(s), ` +
        `conversation ${conversation && conversation.id !== undefined ? conversation.id : 'unknown'}: ` +
        `${first.error}${context}. ` +
        (notifyTarget === NOTIFY_TARGET_GROUP
          ? 'Check that the bot is a member of the group and that TELEGRAM_SUPPORT_CHAT_ID is that group id.'
          : 'Check that each TELEGRAM_ADMIN_IDS id has started a private chat with the bot ' +
            '(a bot cannot message a user first).'));
    }

    return {
      sent: messageIds.length > 0,
      skipped: false,
      messageId: messageIds.length ? messageIds[0] : null,
      messageIds,
      sentCount: messageIds.length,
      failedCount: failures.length,
      error: failures.length ? failures[0].error : null
    };
  }

  /**
   * Reply straight to a chat WITHOUT touching storage.
   *
   * Deliberately storage-free: answering `/start`, `/help` and `/chatid` is a
   * pure function of the incoming update. A database problem (missing
   * table/column, RLS/service-key, outage) must never make the bot silent.
   */
  /**
   * Optionally deliver the deposit walkthrough video AFTER the text answer.
   *
   * Deliberately additive: the existing text guidance has already been sent by the
   * caller, so a missing URL, a Telegram rejection or a transport without sendVideo
   * can never remove, replace or delay a reply. Off unless an https URL is
   * configured (see resolveDepositTutorialUrl), which keeps an unset environment
   * byte-identical to the text-only behaviour.
   */
  async function sendDepositTutorial(conversation, language, reply) {
    if (!depositTutorial.enabled) return { sent: false, skipped: true, reason: 'disabled' };
    if (!isDepositAnswer(reply)) return { sent: false, skipped: true, reason: 'not-deposit' };
    if (typeof transport.sendVideo !== 'function') return { sent: false, skipped: true, reason: 'unsupported' };
    try {
      markStage('sendDepositTutorial');
      const sent = await transport.sendVideo(
        conversation.telegram_chat_id,
        depositTutorial.url,
        { caption: tCustomer(normalizeLanguage(language), 'tutorialCaption') }
      );
      stats.tutorialsSent += 1;
      return { sent: true, skipped: false, messageId: sent && sent.message_id };
    } catch (error) {
      // A failed video must never turn a delivered answer into a 500/redelivery.
      stats.tutorialsFailed += 1;
      warn(`deposit tutorial video failed; the text answer was already sent: ${scrub(error && error.message ? error.message : error)}`);
      return { sent: false, skipped: false, error: 'send-failed' };
    }
  }

  async function replyToChat(chatId, body, { stage = 'sendMessage' } = {}) {
    // `stage: null` keeps the CURRENT stage, which is what the storage-degraded
    // acknowledgement needs: it must not overwrite the storage stage that is the
    // whole point of the trace.
    if (stage) markStage(stage);
    const sent = await transport.sendMessage(chatId, body);
    stats.repliesSent += 1;
    return sent;
  }

  /**
   * Record a storage failure without letting it break a reply.
   *
   * Idempotent per error object: the same error can pass through an inner catch
   * (this function) and the outer per-update catch, and counting it twice would
   * make the failure counter drift away from reality.
   *
   * The PostgREST `code`/`details`/`hint` are preserved so the trace can name
   * the CAUSE (table missing vs column mismatch vs RLS vs constraint) instead of
   * only proving that something failed.
   */
  function noteStorageFailure(error) {
    if (error && error.__storageFailureNoted) return;
    if (error && typeof error === 'object') {
      try { error.__storageFailureNoted = true; } catch (err) { /* frozen error object */ }
    }
    stats.storageFailures += 1;
    stats.lastErrorStage = stats.lastStage || 'storage';
    stats.lastError = scrub(error && error.message ? error.message : error);
    stats.lastErrorCode = (error && error.supabase && error.supabase.code)
      || (error && error.code)
      || null;
    stats.lastErrorDetails = scrub((error && error.supabase && error.supabase.details)
      || (error && error.details) || '') || null;
    stats.lastErrorHint = scrub((error && error.supabase && error.supabase.hint)
      || (error && error.hint) || '') || null;
    stats.storageCause = classifyStorageError(error).cause;
    warn(`storage unavailable [${stats.lastErrorStage}] cause=${stats.storageCause}: ${stats.lastError}`);
  }

  /**
   * Best-effort customer acknowledgement when storage is unavailable.
   *
   * The update is still answered 5xx so Telegram redelivers it and the ticket is
   * not lost, but the customer must not be left in silence while that happens.
   * Deduplicated by update id so the retries do not produce one apology each.
   * In-process only: a restart can at worst produce one extra message, which is
   * preferable to silence.
   */
  async function acknowledgeStorageDegraded(update, route) {
    const id = updateId(update);
    if (id !== null && id !== undefined) {
      if (degradedAcks.has(id)) return false;
      degradedAcks.remember(id);
    }
    try {
      // Localized when we can still READ the language (a write-only failure, e.g.
      // RLS on insert); a best-effort read that fails leaves English, which is the
      // documented fallback for an unreadable language.
      const language = await readConversationLanguage(route.chatId);
      // `stage: null`: this reply is a consequence of the storage failure, so it
      // must not replace the storage stage in the trace.
      await replyToChat(route.chatId, tCustomer(language, 'storageDegraded'), { stage: null });
      return true;
    } catch (error) {
      warn(`degraded-storage acknowledgement failed: ${scrub(error && error.message ? error.message : error)}`);
      return false;
    }
  }

  /** Best-effort conversation bookkeeping; never blocks a reply. */
  async function rememberConversation(route, from) {
    try {
      markStage('storage:bookkeeping');
      const { conversation, created } = await store.upsertConversation({
        chatId: route.chatId,
        telegramUserId: route.fromId,
        username: from.username || null,
        displayName: telegramDisplayName(from)
      });
      // `created` distinguishes first contact from a returning customer. A store
      // that omits the flag is treated as "not new" (the pre-existing behaviour).
      return { conversation: conversation || null, created: created === true };
    } catch (error) {
      noteStorageFailure(error);
      return null;
    }
  }

  // ===========================================================================
  // Conversational state + dialogue engine
  // ===========================================================================

  function stateKey(conversation) {
    if (conversation && conversation.id !== undefined && conversation.id !== null) {
      return 'id:' + conversation.id;
    }
    return 'chat:' + String(conversation && conversation.telegram_chat_id ? conversation.telegram_chat_id : '');
  }

  function isContextObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  /**
   * The durable copy of the state, or `undefined` when it cannot be read.
   *
   * `undefined` (as opposed to `null`) is deliberate: it means "no answer", which
   * is what lets the caller keep a valid cached copy instead of wiping it. A row
   * without a `context` column (migration 047 not applied) also resolves to
   * `undefined`, so the feature keeps working from the cache alone.
   */
  async function readDurableState(conversation) {
    const chatId = conversation && conversation.telegram_chat_id;
    if (chatId !== undefined && chatId !== null
        && store && typeof store.getConversationByChatId === 'function') {
      try {
        const row = await store.getConversationByChatId(chatId);
        if (row && isContextObject(row.context)) return row.context;
      } catch (error) {
        // Keep the cached copy: a storage blip must not reset a live conversation.
        if (!stateRefreshWarned) {
          stateRefreshWarned = true;
          warn('conversation state could not be refreshed from the database; '
            + 'keeping the in-process copy: ' + scrub(error && error.message ? error.message : error));
        }
      }
    }
    // The row this request already loaded (it is fetched once per update).
    if (conversation && isContextObject(conversation.context)) return conversation.context;
    return undefined;
  }

  /**
   * Read the conversation's dialogue state.
   *
   * A FRESH cache entry is authoritative (fast path, no database read). Once it
   * is older than the TTL the durable `context` row is re-read, which is what
   * makes a resolution written by ANOTHER process visible here; and the stored
   * row is also what makes the state survive a restart or a deploy. A failed
   * re-read keeps the cached copy in use.
   * Never throws: a malformed payload resolves to an empty state.
   */
  async function loadConversationState(conversation) {
    const key = stateKey(conversation);
    const cached = stateCache.get(key);
    const cachedAt = cached ? Number(cached.cachedAt) : NaN;
    if (cached && Number.isFinite(cachedAt) && (Date.now() - cachedAt) < stateTtlMs) {
      return engine.normalizeState(cached.state);
    }

    const durable = await readDurableState(conversation);
    if (durable !== undefined) {
      // The row is the SHARED source of truth, so it wins on refresh. Note this is
      // deliberately NOT filtered against the cached copy: an operator `/close`
      // keeps the conversation's `lastUpdateId` (it starts no new update), so the
      // resolution can legitimately carry an id equal to or lower than this
      // process's last message - rejecting it here would keep the customer silent.
      const normalized = engine.normalizeState(durable);
      stateCache.set(key, { state: normalized, cachedAt: Date.now() });
      stats.stateRefreshes += 1;
      return normalized;
    }

    if (cached) return engine.normalizeState(cached.state);
    return engine.emptyState();
  }

  /** Numeric `lastUpdateId` of a state, or null when it is missing/invalid. */
  function stateUpdateId(state) {
    const value = state && state.lastUpdateId;
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }

  /** True when `candidate` is an OLDER snapshot than `reference`. */
  function isOlderState(candidate, reference) {
    const candidateId = stateUpdateId(candidate);
    const referenceId = stateUpdateId(reference);
    if (candidateId === null || referenceId === null) return false;
    return candidateId < referenceId;
  }

  // One promise chain per conversation, so two saves for the same conversation
  // are decided AND written in a defined order. Without it the guard alone is not
  // enough: two saves can both pass the check and then reach the database out of
  // order, letting the older snapshot land last.
  const stateSaveChains = new Map();

  function withStateSaveLock(key, task) {
    const previous = stateSaveChains.get(key) || Promise.resolve();
    // `then(task, task)` so a failed earlier save never blocks the next one.
    const result = previous.then(task, task);
    const tail = result.then(() => {}, () => {});
    stateSaveChains.set(key, tail);
    tail.then(() => {
      if (stateSaveChains.get(key) === tail) stateSaveChains.delete(key);
    });
    return result;
  }

  /**
   * Persist the dialogue state.
   *
   * MONOTONIC AND SERIALIZED. Two updates for the same conversation can be
   * handled concurrently (each webhook call is independent), so a slower EARLIER
   * update can finish last. Writing it blindly would rewind the conversation -
   * lose the deposit method the customer chose in the newer update, and move
   * `lastUpdateId` backwards so a redelivery is processed twice. Saves for one
   * conversation therefore run one at a time, and a save whose `lastUpdateId` is
   * lower than the newest state already applied is skipped. Equal ids are still
   * written (the idempotent retry / `/close` path), and a state without a usable
   * id is always written.
   *
   * Best effort by design: the customer reply must never fail because the state
   * column is missing (migration 047 not applied) or the write errored. The first
   * failure disables durable writes for the process and logs ONCE; the in-process
   * cache keeps the conversation coherent meanwhile.
   */
  async function saveConversationState(conversation, nextState) {
    const key = stateKey(conversation);
    const normalized = engine.normalizeState(nextState);
    return withStateSaveLock(key, () => persistConversationState(conversation, key, normalized));
  }

  async function persistConversationState(conversation, key, normalized) {
    const cached = stateCache.get(key);
    const baseline = cached
      ? cached.state
      : engine.normalizeState(conversation && conversation.context);
    if (isOlderState(normalized, baseline)) {
      stats.staleStateWritesSkipped += 1;
      markStage('state:stale-write-skipped');
      return engine.normalizeState(baseline);
    }

    stateCache.set(key, { state: normalized, cachedAt: Date.now() });
    if (!conversation || conversation.id === undefined || conversation.id === null) {
      return normalized;
    }
    if (contextPersistenceDisabled || typeof store.setConversationContext !== 'function') {
      return normalized;
    }
    try {
      markStage('storage:save-conversation-state');
      await store.setConversationContext({ conversationId: conversation.id, context: normalized });
    } catch (error) {
      contextPersistenceDisabled = true;
      stats.conversationStatePersisted = false;
      warn('conversation state could not be persisted (continuing in-process): '
        + scrub(error && error.message ? error.message : error));
    }
    return normalized;
  }

  /**
   * Mark an agent-controlled conversation as resolved, so automation resumes.
   *
   * Called by the operator `/close <conversation>` command. The resolution is
   * durable and timestamped: a LATER human reply starts a new handoff (see
   * isHumanHandlingConversation).
   */
  /**
   * A human replied: mark the conversation as under human control.
   *
   * Best effort and never throws - the operator's message has already been
   * delivered by the time this runs.
   */
  async function markHumanActive(conversation) {
    try {
      const current = await loadConversationState(conversation);
      await saveConversationState(conversation, Object.assign({}, current, {
        humanActiveAt: new Date().toISOString(),
        // A reply after a close starts a NEW takeover, so the previous
        // resolution must no longer count as "resolved".
        handoffResolvedAt: null,
        handoffResolvedMessageId: null
      }));
    } catch (error) {
      warn('human takeover could not be recorded: '
        + scrub(error && error.message ? error.message : error));
    }
  }

  async function markHumanHandoffResolved(conversation) {
    try {
      const current = await loadConversationState(conversation);
      // Remember WHICH message was the last human reply at the moment of the
      // close. Suppression then resumes by comparing message ids, so it no longer
      // depends on two different clocks agreeing (see isHumanHandlingConversation).
      let resolvedMessageId = null;
      try {
        const latest = await store.getLatestMessageByConversation({ conversationId: conversation.id });
        const latestId = latest ? Number(latest.id) : NaN;
        if (Number.isFinite(latestId) && latestId > 0) resolvedMessageId = latestId;
      } catch (error) {
        // Best effort: the state keeps a null id and the timestamp fallback in
        // isHumanHandlingConversation decides - which resumes rather than
        // silencing the conversation. Logged so a persistent store problem is
        // visible instead of looking like a normal close.
        warn('handoff close could not read the last message id; using the timestamp fallback: '
          + scrub(error && error.message ? error.message : error));
      }
      await saveConversationState(conversation, Object.assign({}, current, {
        pending: null,
        stage: 'closed',
        handoffRequestedAt: null,
        handoffResolvedAt: new Date().toISOString(),
        handoffResolvedMessageId: resolvedMessageId,
        humanActiveAt: null
      }));
    } catch (error) {
      warn('conversation handoff could not be marked resolved: '
        + scrub(error && error.message ? error.message : error));
    }
  }

  // ===========================================================================
  // Approved knowledge without an AI provider
  // ===========================================================================

  // AI answering is optional (AI_SUPPORT_ENABLED). Knowledge retrieval is
  // offline and deterministic, so factual questions can still be answered from
  // the approved base when the provider is off - one source of truth for facts,
  // and no invented answer. Loaded lazily and never at require time.
  let knowledgeRetriever;

  function getKnowledgeRetriever() {
    if (knowledgeRetriever !== undefined) return knowledgeRetriever;
    try {
      knowledgeRetriever = SupportKnowledge.createRetriever(SupportKnowledge.readKnowledge(), { minScore: 2 });
    } catch (error) {
      knowledgeRetriever = null;
      warn('approved knowledge could not be loaded; factual questions will be clarified: '
        + scrub(error && error.message ? error.message : error));
    }
    return knowledgeRetriever;
  }

  /**
   * Answer a factual question from the approved knowledge base.
   *
   * Returns null when nothing clears the retrieval threshold (the caller then
   * asks a natural clarifying question). Approved text is ENGLISH by
   * construction, so a non-English customer gets it through the existing
   * translation layer - or the localized safe fallback, never English.
   */
  async function answerFromKnowledge(language, question) {
    const retriever = getKnowledgeRetriever();
    if (!retriever || !question) return null;
    let retrievalText = question;
    if (language !== DEFAULT_LANGUAGE && translate && typeof translate.toEnglish === 'function') {
      try {
        const available = typeof translate.isAvailable !== 'function' || translate.isAvailable();
        if (available) {
          const translated = await translate.toEnglish(question, language);
          if (translated && translated.ok === true && typeof translated.text === 'string' && translated.text.trim()) {
            retrievalText = translated.text.trim();
          }
        }
      } catch (error) {
        // Retrieval translation is an optimization: fall back to the original text.
      }
    }
    let hits;
    try {
      hits = retriever.retrieve(retrievalText, { minScore: 2 });
    } catch (error) {
      return null;
    }
    if (!hits || hits.length === 0) return null;
    const top = hits[0];
    const approved = top.kind === 'info' ? top : (hits.find((h) => h.kind === 'info') || null);
    const entry = approved || top;
    if (!entry || !entry.answer) return null;
    const confident = !(entry.kind === 'handoff');
    if (language === DEFAULT_LANGUAGE) {
      return {
        text: entry.answer,
        confident,
        kind: entry.kind === 'handoff' ? 'handoff' : 'answer',
        entryId: entry.id,
        category: entry.category
      };
    }
    const localized = await translateForCustomer(entry.answer, language);
    if (localized) {
      return {
        text: localized,
        confident,
        kind: entry.kind === 'handoff' ? 'handoff' : 'answer',
        entryId: entry.id,
        category: entry.category
      };
    }
    stats.aiLanguageMisses += 1;
    return { text: uncertainCustomerReply(language), confident: false, kind: 'handoff' };
  }

  /** Render a dialogue plan into the exact text sent to the customer. */
  function renderPlan(language, plan) {
    const parts = [];
    (plan.lines || []).forEach((l) => {
      if (!l || !l.key) return;
      const text = tCustomer(language, l.key, l.vars || {});
      if (text) parts.push(text);
    });
    const tutorial = plan.tutorial && engine.TUTORIALS ? engine.TUTORIALS[plan.tutorial] : null;
    if (tutorial) {
      parts.push(tCustomer(language, 'depositTutorialLink', { method: tutorial.label, url: tutorial.url }));
    }
    return parts.join('\n\n');
  }

  /**
   * Render a dialogue plan's inline keyboard, if it has one.
   *
   * Only URL buttons are supported here: a URL button cannot run any logic, so a
   * keyboard can never introduce a second human-handoff mechanism or a callback
   * payload that some other handler has to learn. The labels are localized
   * (`btnBusiness` / `btnHowItWorks`); the URLs come from the engine constants so
   * the two published pages are defined exactly once.
   */
  function renderPlanKeyboard(language, plan) {
    const buttons = plan && Array.isArray(plan.keyboard) ? plan.keyboard : [];
    const row = [];
    for (const button of buttons) {
      if (!button || !button.key || !/^https:\/\//i.test(String(button.url || ''))) continue;
      const text = tCustomer(language, button.key);
      if (!text || text === button.key) continue;
      row.push({ text, url: button.url });
    }
    return row.length ? { inline_keyboard: [row] } : null;
  }

  /**
   * Compose the reply to an ORDINARY (non-command) customer message.
   *
   * No AI (the default): returns the standard acknowledgement/guide text, so the
   * behaviour of the bot is byte-identical to before Stage 2.
   *
   * With AI: asks the support AI layer for an answer built ONLY from approved
   * knowledge. SupportAIService itself performs the safety checks (no invented
   * facts, no promises, no secrets, no personalized advice, unresolved conflicts
   * and sensitive account topics handed to a human).
   *
   * The AI is handed NOTHING but the customer's message text - no chat id, no
   * user id, no account data, no wallet, no tools. It cannot read or write
   * anything; this function only receives a string back.
   *
   * Any failure (provider error, empty answer) falls back to the standard text,
   * so the customer is never left without a reply.
   */
  /**
   * Compose the customer-facing reply for ONE ordinary message.
   *
   * ENGLISH customers keep the pre-existing path EXACTLY (the AI answer verbatim,
   * else CUSTOMER_GUIDE_TEXT), so this release cannot change what an English
   * customer sees.
   *
   * NON-ENGLISH customers never receive English text:
   *   - a GENERATED answer is already in their language, because the AI receives
   *     an explicit highest-priority language directive; for Arabic AND Simplified
   *     Chinese the script is additionally verified (deterministic), so a model
   *     that ignored the directive is caught instead of being sent;
   *   - APPROVED knowledge text (a guardrail entry, or the approved answer used
   *     because the provider failed) is TRANSLATED, because the language changes
   *     while the facts must not;
   *   - the fixed fallbacks come from the localized dictionary.
   */
  async function composeCustomerReply(language, text) {
    const lang = normalizeLanguage(language);
    const question = String(text === null || text === undefined ? '' : text)
      .slice(0, SUPPORT_AI_MAX_QUESTION_CHARS);

    // Returns { text, confident }:
    //   text      - exactly what will be sent to the customer (unchanged shape).
    //   confident - true ONLY when the text is a real answer for this question
    //               (not the generic acknowledgement, not a handoff/refusal/
    //               uncertain fallback, and not a withheld/localization failure).
    //               It reflects the AI layer's own `needsHuman` signal, so the
    //               notification status is derived from the SAME decision the
    //               customer reply was built from - not a second rule set.
    if (lang === DEFAULT_LANGUAGE) {
      if (!ai) return { text: CUSTOMER_GUIDE_TEXT, confident: false, kind: 'ai-off' };
      // A disabled service must never change customer-visible behaviour.
      if (typeof ai.isEnabled === 'function' && !ai.isEnabled()) {
        return { text: CUSTOMER_GUIDE_TEXT, confident: false, kind: 'ai-off' };
      }
      try {
        markStage('support-ai');
        const result = await ai.ask(question, { language: DEFAULT_LANGUAGE });
        if (result && typeof result.answer === 'string' && result.answer.trim().length > 0) {
          stats.aiReplies += 1;
          if (result.needsHuman) stats.aiHandoffs += 1;
          return {
            text: result.answer.trim(),
            confident: result.needsHuman !== true,
            kind: result.kind || null,
            reason: result.reason || null,
            entryId: result.entryId || null,
            category: result.category || null
          };
        }
        stats.aiFailures += 1;
      } catch (error) {
        // The AI must never be able to silence support: log and fall back.
        stats.aiFailures += 1;
        warn(`support AI failed; sending the standard acknowledgement: ${scrub(error && error.message ? error.message : error)}`);
      }
      return { text: CUSTOMER_GUIDE_TEXT, confident: false, kind: 'ai-error' };
    }

    // ----- non-English customers ------------------------------------------
    if (!ai || (typeof ai.isEnabled === 'function' && !ai.isEnabled())) {
      // AI support is off/disabled: the localized fixed acknowledgement, never the
      // English guide text.
      return { text: tCustomer(lang, 'acknowledgement'), confident: false, kind: 'ai-off' };
    }

    let outcome = null;
    try {
      markStage('support-ai');
      outcome = await ai.ask(question, { language: lang });
    } catch (error) {
      stats.aiFailures += 1;
      warn(`support AI failed; sending the localized acknowledgement: ${scrub(error && error.message ? error.message : error)}`);
      return { text: tCustomer(lang, 'acknowledgement'), confident: false, kind: 'ai-error' };
    }

    if (outcome && typeof outcome.answer === 'string' && outcome.answer.trim().length > 0) {
      stats.aiReplies += 1;
      if (outcome.needsHuman) stats.aiHandoffs += 1;
      const answer = outcome.answer.trim();
      // The AI layer's explicit "a human should handle this" flag, reused as the
      // confidence signal rather than re-deriving one from kind/reason.
      const confident = outcome.needsHuman !== true;

      // PROVENANCE, not guesswork. ONLY text a MODEL wrote for this request is
      // assumed to already be in the customer's language. `modelGenerated === true`
      // is the explicit signal from SupportAIService; an outcome that does not set
      // it (approved knowledge-base wording - including everything the offline
      // `knowledge` provider returns - guardrails, handoffs, refusals, approved-text
      // fallbacks) is ENGLISH by construction and must be localized or replaced.
      // Treating `kind === 'answer'` as "the model answered in the customer's
      // language" is what leaked English into Portuguese conversations.
      const modelGenerated = outcome.modelGenerated === true;
      if (modelGenerated) {
        // Keep the hard script verification for Arabic: the script is unambiguous,
        // so a model that ignored the language directive is caught, not sent. No
        // heuristic Portuguese-vs-English detection is attempted (see the
        // documented limitation in SupportGuidelines).
        if (SupportGuidelines.hasExpectedScript(answer, lang)) {
          return { text: answer, confident, kind: outcome.kind || null, reason: outcome.reason || null, entryId: outcome.entryId || null, category: outcome.category || null };
        }
        stats.aiLanguageMisses += 1;
        warn('support AI answered outside the selected language (' + lang + '); handing off instead');
        return { text: uncertainCustomerReply(lang), confident: false, kind: 'handoff' };
      }

      // APPROVED English text whose language we cannot verify: localize it, or fall
      // back to the localized safe message rather than sending English.
      const localized = await translateForCustomer(answer, lang);
      if (localized) {
        return { text: localized, confident, kind: outcome.kind || null, reason: outcome.reason || null, entryId: outcome.entryId || null, category: outcome.category || null };
      }
      stats.aiLanguageMisses += 1;
      return { text: uncertainCustomerReply(lang), confident: false, kind: 'handoff' };
    }

    stats.aiFailures += 1;
    return {
      text: tCustomer(lang, localizedFallbackKey(outcome)),
      confident: false,
      kind: (outcome && outcome.kind) || 'unknown'
    };
  }

  /**
   * The localized "no approved answer" fallback.
   *
   * Named so the reply path can return it as a NON-confident outcome: the customer
   * protected by it has not received an approved answer, so the notification must
   * say a human is needed rather than claim the bot replied.
   */
  function uncertainCustomerReply(lang) {
    return tCustomer(lang, 'uncertain');
  }

  // ===========================================================================
  // Language support (dictionary + metadata live in services/telegram-i18n.js)
  // ===========================================================================

  /**
   * The conversation's language, with an EXPLICIT application-code fallback.
   *
   * The column is NOT NULL and constrained to 'en' / 'es' / 'pt' / 'fr' / 'ar' /
   * 'zh' (migration 032 established it, migration 060 widened it), so an
   * unsupported value cannot be stored. A storage failure, a read that returns no
   * row, or a value that is somehow not one of the six still resolves to English
   * HERE instead of surfacing as an error.
   *
   * READ-ONLY and best-effort, because the storage-independent commands
   * (/start, /help, /chatid, /language) use it: a database problem must degrade
   * the LANGUAGE, never silence the bot. For the same reason a failure here is
   * logged but NOT counted as a storage failure - that counter must keep meaning
   * "a write the customer depended on failed".
   */
  async function readConversationLanguage(chatId) {
    try {
      const conversation = await store.getConversationByChatId(chatId);
      return normalizeLanguage(conversation && conversation.language);
    } catch (error) {
      warn('conversation language could not be read; using ' + DEFAULT_LANGUAGE + ': ' +
        scrub(error && error.message ? error.message : error));
      return DEFAULT_LANGUAGE;
    }
  }

  /** Language of a conversation already in hand (no extra query). */
  function languageOf(conversation) {
    return normalizeLanguage(conversation && conversation.language);
  }

  /**
   * Persist the customer's choice, and only then mirror it in memory.
   *
   * The write is VERIFIED, never assumed. PostgREST answers 200 with an empty body
   * when an UPDATE matches no row, so an unverified write could leave the row on
   * its old language while the customer was told the change had been applied (and
   * every later reply/notice still used the old language).
   *
   * On a missing row or a stored value that differs from the request this throws:
   * the caller's existing error handling records the storage failure, the in-memory
   * row is left UNTOUCHED and no success confirmation is sent to the customer.
   */
  async function persistConversationLanguage(conversation, language, source) {
    if (typeof store.setConversationLanguage !== 'function') {
      throw new Error('the store does not implement setConversationLanguage');
    }
    const stored = await store.setConversationLanguage({ conversationId: conversation.id, language, source });
    const storedLanguage = stored && stored.language !== undefined && stored.language !== null
      ? normalizeLanguage(stored.language)
      : null;
    if (storedLanguage !== language) {
      throw new Error('the conversation language was not persisted (requested ' + language +
        ', stored ' + (storedLanguage === null ? 'nothing' : storedLanguage) + ')');
    }
    if (conversation && typeof conversation === 'object') {
      conversation.language = language;
      // Only a MANUAL choice sets the guard; 'detected' and 'default' stay
      // overridable by a later detection (the customer may switch language).
      if (source === 'manual') conversation.language_source = 'manual';
      else if (!conversation.language_source || conversation.language_source !== 'manual') {
        conversation.language_source = source || 'default';
      }
    }
  }

  /**
   * Auto-detection for an inbound customer message.
   *
   * Writes ONLY when the stored language was not chosen manually with /language.
   * Any failure (no detector, unreadable column, a thrown store error) returns the
   * stored language: detection can never break a conversation, and it can never
   * silence a reply.
   */
  async function resolveCustomerLanguage(conversation, text, from, options) {
    const current = languageOf(conversation);
    // FIRST CONTACT ONLY. Detection decides the language of a NEW conversation; it
    // never re-decides one that already has history. Without this, one pasted Arabic
    // or English sentence would flip a settled Portuguese conversation mid-thread -
    // and the customer would see an answer in a language they never chose. Changing
    // the language later is what /language is for.
    if (!options || options.firstMessage !== true) return current;
    if (process.env.KX_TRACE === '1') process.stderr.write('TRACE start current=' + current + ' src=' + (conversation && conversation.language_source) + '\n');
    // Detection runs ONCE per conversation, from the untouched default state. After
    // that the language is either DETECTED (settled from what the customer wrote) or
    // MANUAL (/language), and neither is re-guessed: a customer who opens with "Ola"
    // and later pastes an English sentence keeps Portuguese, and an operator can see
    // one stable answer per chat instead of a language that drifts message by message.
    if (conversation && conversation.language_source && conversation.language_source !== 'default') {
      return current;
    }
    try {
      const telegramLanguage = from && (from.language_code || from.languageCode);
      const detection = LanguageDetector.detect({ text, telegramLanguage, current });
      stats.lastDetection = {
        language: detection.language || null,
        source: detection.source,
        confidence: detection.confidence
      };
      if (process.env.KX_TRACE === '1') process.stderr.write('TRACE detected=' + JSON.stringify(detection) + '\n');
      if (!detection || !detection.language) return current;
      if (detection.confidence === 'low') return current; // one ambiguous word never flips
      // NEVER switch a conversation TO the default language. English is the
      // fallback: a Portuguese customer who happens to type one English sentence
      // must not silently start receiving un-translated English, and a customer who
      // wants English can choose it with /language. (Detection INTO any other
      // supported language is what this feature exists for.)
      if (detection.language === DEFAULT_LANGUAGE && current !== DEFAULT_LANGUAGE) return current;
      if (detection.language === current) return current;
      await persistConversationLanguage(conversation, detection.language, 'detected');
      stats.languageDetected += 1;
      stats.lastDetectedLanguage = detection.language;
      return detection.language;
    } catch (error) {
      warn('language detection skipped: ' + scrub(error && error.message ? error.message : error));
      return current;
    }
  }

  /**
   * Send the language picker (the existing inline keyboard).
   *
   * `text` overrides the localized prompt: first contact (/start on a brand-new
   * conversation) sends the tri-lingual welcome instead, while /language keeps the
   * localized prompt. The KEYBOARD and therefore the `lang:<code>` callback path
   * are identical in both cases.
   */
  async function sendLanguagePicker(chatId, language, text) {
    markStage('reply:language');
    const body = text === undefined || text === null ? tCustomer(language, 'languagePrompt') : text;
    const sent = await transport.sendMessage(chatId, body, {
      reply_markup: languageKeyboard()
    });
    stats.repliesSent += 1;
    return sent;
  }

  /** Acknowledge a button press so Telegram stops showing it as loading. */
  async function answerCallback(route, text) {
    if (!route.callbackId || typeof transport.answerCallbackQuery !== 'function') return;
    try {
      await transport.answerCallbackQuery(route.callbackId, text ? { text } : {});
    } catch (error) {
      // Cosmetic and never fatal: the customer still gets the durable
      // confirmation message below.
      warn('answerCallbackQuery failed: ' + scrub(error && error.message ? error.message : error));
    }
  }

  /**
   * Handle a `lang:<code>` inline-keyboard press.
   *
   * Order: identify the conversation -> validate the language -> persist ->
   * acknowledge the callback -> confirm in the NEW language. The conversation is
   * always resolved from the presser's OWN chat id (see routeUpdate), so a press
   * can only ever change the presser's own language.
   */
  async function handleLanguageCallback(route) {
    const requested = parseLanguageCallback(route.callbackData);
    // The PRESSER, never route.message.from: on a callback `route.message` is the
    // bot's own message (the one carrying the inline keyboard), so reading the
    // identity from there stored the bot's username/display name as the
    // customer's. route.from = callback_query.from, i.e. the person who pressed.
    const from = route.from || {};

    let conversation = null;
    try {
      markStage('storage:language-conversation');
      const upserted = await store.upsertConversation({
        chatId: route.chatId,
        telegramUserId: route.fromId,
        username: from.username || null,
        displayName: telegramDisplayName(from)
      });
      conversation = upserted.conversation;
    } catch (error) {
      noteStorageFailure(error);
      await answerCallback(route, null);
      throw error;
    }

    if (!requested) {
      // Unknown payload (a bare code, a wrong prefix, junk): change NOTHING, and
      // never echo the caller-supplied value back to the chat.
      const current = languageOf(conversation);
      stats.languageRejected += 1;
      await answerCallback(route, tCustomer(current, 'languageUnsupported', {
        // The NATIVE name, because this string is shown to the customer in their
        // own current language ("Vou continuar respondendo em Portugues").
        language: nativeLanguageName(current)
      }));
      return { handled: false, reason: 'unsupported-language' };
    }

    try {
      markStage('storage:set-language');
      await persistConversationLanguage(conversation, requested, 'manual');
    } catch (error) {
      noteStorageFailure(error);
      await answerCallback(route, null);
      throw error;
    }

    stats.languageChanges += 1;
    stats.lastLanguage = requested;
    const confirmation = tCustomer(requested, 'languageSet');
    await answerCallback(route, confirmation);
    await sendOutbound(conversation, confirmation);
    return { handled: true, action: 'language', language: requested };
  }

  /**
   * Translate a CUSTOMER message into English FOR THE OPERATOR ONLY.
   *
   * The operator surface is English by design. This never reaches the customer,
   * never throws, and a failure is reported as `{ ok: false }` so the notice can
   * say the translation is unavailable while still showing the ORIGINAL.
   */
  async function translateForOperator(text, language) {
    if (language === DEFAULT_LANGUAGE) return { ok: false, text: null, reason: 'not-needed' };
    if (!translate || typeof translate.toEnglish !== 'function') {
      stats.translationsFailed += 1;
      stats.lastTranslationReason = 'unavailable';
      return { ok: false, text: null, reason: 'unavailable' };
    }
    markStage('translate:to-english');
    const result = await translate.toEnglish(text, language);
    if (result && result.ok && typeof result.text === 'string' && result.text.trim()) {
      stats.translationsSucceeded += 1;
      return { ok: true, text: result.text.trim(), reason: null };
    }
    stats.translationsFailed += 1;
    stats.lastTranslationReason = (result && result.reason) || 'unavailable';
    return { ok: false, text: null, reason: (result && result.reason) || 'unavailable' };
  }

  /**
   * Translate CUSTOMER-FACING text into the customer's language.
   *
   * Returns null (never English, never unvalidated text) when translation is
   * unavailable or the translation layer withheld the output, so the caller can
   * fall back to a localized safe message.
   */
  async function translateForCustomer(text, language) {
    if (!translate || typeof translate.fromEnglish !== 'function') return null;
    markStage('translate:to-customer');
    const result = await translate.fromEnglish(text, language);
    if (result && result.ok && typeof result.text === 'string' && result.text.trim()
      && SupportGuidelines.hasExpectedScript(result.text, language)) {
      stats.translationsSucceeded += 1;
      return result.text.trim();
    }
    stats.translationsFailed += 1;
    stats.lastTranslationReason = (result && result.reason) || 'unavailable';
    return null;
  }

  /** English (operator) extras for a notice: language + translation if available. */
  async function operatorNoticeExtras(text, language) {
    if (language === DEFAULT_LANGUAGE) return { language, translation: null };
    const translated = await translateForOperator(text, language);
    return { language, translation: translated.ok ? translated.text : null };
  }

  /**
   * Translate an operator's ENGLISH reply into the customer's language.
   *
   * Returns the text to SEND plus an optional ENGLISH note for the operator. The
   * reply is never dropped and never silently mistranslated: when translation is
   * unavailable, or the language-aware safety check withheld the output, the
   * operator's own English text is sent and the operator is told why.
   */
  async function translateAdminReply(conversation, text) {
    const language = languageOf(conversation);
    if (language === DEFAULT_LANGUAGE) return { text, notice: null, translated: false };
    if (!translate || typeof translate.fromEnglish !== 'function') {
      stats.translationsFailed += 1;
      stats.lastTranslationReason = 'unavailable';
      return {
        text,
        notice: tOperator('translateUnavailableToAdmin', { language: languageName(language) }),
        translated: false
      };
    }
    markStage('translate:admin-reply');
    const result = await translate.fromEnglish(text, language);
    if (result && result.ok && typeof result.text === 'string' && result.text.trim()
      && SupportGuidelines.hasExpectedScript(result.text, language)) {
      stats.translationsSucceeded += 1;
      stats.adminRepliesTranslated += 1;
      return { text: result.text.trim(), notice: null, translated: true };
    }
    stats.translationsFailed += 1;
    const reason = (result && result.reason) || 'unavailable';
    stats.lastTranslationReason = reason;
    const notice = reason === 'unsafe'
      ? tOperator('translateBlockedToAdmin', {
        language: languageName(language),
        reason: (result.violations || []).join(', ') || 'policy'
      })
      : tOperator('translateUnavailableToAdmin', { language: languageName(language) });
    return { text, notice, translated: false };
  }

  /**
   * Map an AI outcome to the localized fixed string that replaces its English
   * fallback. Only used for NON-English customers: the English path returns the
   * AI layer's own text verbatim, so English behaviour is unchanged.
   */
  function localizedFallbackKey(outcome) {
    const reason = outcome && outcome.reason ? String(outcome.reason) : '';
    if (reason === 'empty') return 'promptForQuestion';
    if (reason === 'secret-shared') return 'secretShared';
    if (reason === 'secret-request') return 'secretRefusal';
    if (reason === 'status_check') return 'paymentStatus';
    const byKind = {
      handoff: 'humanHandoff',
      refusal: 'secretRefusal',
      unknown: 'uncertain',
      disabled: 'aiDisabled',
      guardrail: 'uncertain'
    };
    return (outcome && byKind[outcome.kind]) || 'uncertain';
  }

  /**
   * Whether a HUMAN agent - not the bot - was the most recent voice in this
   * conversation, evaluated on the stored thread BEFORE this incoming customer
   * message is written.
   *
   * Reuses the existing agent-direction rows (the same record a `/reply` writes),
   * so no new state and no schema change is needed. Read-only and fail-open: a
   * lookup that errors or is unavailable is treated as "no human handling", so a
   * status problem can never break a customer reply.
   *
   * Resumption after `/close` is decided by MESSAGE IDENTITY (the id of the last
   * human reply at close time) with a timestamp tolerance only as a fallback for
   * state written by an earlier build, so it never depends on two clocks.
   */
  async function isHumanHandlingConversation(conversation) {
    if (!conversation || conversation.id === undefined || conversation.id === null) return false;
    if (!store || typeof store.getLatestMessageByConversation !== 'function') return false;
    try {
      const latest = await store.getLatestMessageByConversation({ conversationId: conversation.id });
      const state = await loadConversationState(conversation);
      
      // A HUMAN TAKEOVER LASTS UNTIL IT IS CLOSED. `humanActiveAt` is written when
      // an operator actually replies and cleared by `/close`, so the bot stays silent
      // even after the customer sends several follow-up messages - the "latest
      // message is from an agent" test alone only covered the first one. A close
      // clears the flag, and a later human reply starts a new takeover.
      if (state.humanActiveAt && !state.handoffResolvedAt) return true;
      
      if (!latest || latest.direction !== DIRECTION_AGENT) return false;
      // Automation resumes after an operator closes the conversation
      // (`/close <conversation>` writes handoffResolvedAt). The resolution must be
      // NEWER than the last agent message: a later human reply starts a new
      // handoff and suppression applies again.
// Preferred test: MESSAGE IDENTITY. `markHumanHandoffResolved` records the
      // last human message id at the moment of the close, so a later human reply
      // (a higher id) re-applies suppression and nothing else does - no clock
      // comparison, no skew, no "resumed but still silent" contradiction.
      //
      // ONLY a positive id is trusted: when the close could not read one it
      // stores null, and treating that as id 0 would make every conversation
      // look resolved-but-silenced. Null falls through to the timestamp
      // fallback below, which resumes.
      const resolvedMessageId = state.handoffResolvedMessageId;
      if (Number.isFinite(resolvedMessageId) && resolvedMessageId > 0
          && Number.isFinite(Number(latest.id))) {
        return Number(latest.id) > resolvedMessageId;
      }
      if (state.handoffResolvedAt) {
        const resolvedAt = Date.parse(state.handoffResolvedAt);
        const agentAt = latest.created_at ? Date.parse(latest.created_at) : NaN;
        // FALLBACK for state written by an earlier build (no message id): compare
        // timestamps with a tolerance, because `handoffResolvedAt` comes from this
        // process clock while the message timestamp comes from the database clock.
        if (Number.isFinite(resolvedAt)
            && (!Number.isFinite(agentAt) || resolvedAt + HANDOFF_CLOCK_SKEW_TOLERANCE_MS >= agentAt)) {
          return false;
        }
      }
      return true;
    } catch (error) {
      warn('could not check whether a human is handling conversation ' +
        conversation.id + '; assuming not: ' + scrub(error && error.message ? error.message : error));
      return false;
    }
  }

  /**
   * The notification status for an ordinary customer message.
   *
   * The bot's own reply result is the ONLY input for the bot-replied vs
   * human-needed decision, and `reply.confident` is derived from the AI layer's
   * `needsHuman`, so this cannot drift from the customer reply. A human who was
   * the last to speak outranks both, because the other admins must not pile on.
   */
  function resolveNotificationStatus(humanHandling, reply) {
    if (humanHandling) return NOTIFICATION_STATUS.HUMAN_CONVERSATION;
    // An explicit "I want a human" is not a failed answer - the customer asked for
    // exactly this, so the operator sees HUMAN REQUESTED (not HUMAN NEEDED).
    if (reply && reply.humanRequested === true) return NOTIFICATION_STATUS.HUMAN_REQUESTED;
    return reply && reply.confident === true
      ? NOTIFICATION_STATUS.BOT_REPLIED
      : NOTIFICATION_STATUS.HUMAN_NEEDED;
  }

  async function handleUserUpdate(route, update) {
    const from = route.message.from || {};
    const command = route.command;

    // Partner-update consent. Deliberately storage-independent (like /start and
    // /help) so a database problem cannot silence the confirmation, and kept
    // SEPARATE from support: /unsubscribe never affects support replies.
    if (command && (command.name === 'subscribe' || command.name === 'unsubscribe')) {
      const lang = await readConversationLanguage(route.chatId);
      if (!marketing || typeof marketing.subscribe !== 'function'
          || typeof marketing.unsubscribe !== 'function') {
        await replyToChat(route.chatId, tCustomer(lang, 'subscribeUnavailable'));
        await rememberConversation(route, from);
        return { handled: true, action: command.name + '-unavailable' };
      }
      let outcome;
      try {
        outcome = command.name === 'subscribe'
          ? await marketing.subscribe({ chatId: route.chatId, userId: route.fromId, locale: lang })
          : await marketing.unsubscribe({ chatId: route.chatId });
      } catch (error) {
        warn('marketing ' + command.name + ' failed: ' + scrub(error && error.message ? error.message : error));
        outcome = { ok: false };
      }
      const ok = Boolean(outcome && outcome.ok);
      const key = ok
        ? (command.name === 'subscribe' ? 'subscribeSet' : 'unsubscribeSet')
        : 'subscribeUnavailable';
      await replyToChat(route.chatId, tCustomer(lang, key));
      await rememberConversation(route, from);
      return { handled: true, action: command.name + (ok ? '' : '-failed') };
    }

    // Commands answer WITHOUT storage so /start can never be silenced by a
    // database problem. Booking is best-effort and logged on failure.
    if (command && command.name === 'start') {
      markStage('reply:start');
      // FIRST CONTACT: a brand-new conversation is shown the welcome + the language
      // picker INSTEAD of the help text, so a new customer never has to know
      // /language and never receives English support content before choosing.
      //
      // A RETURNING customer is untouched: the picker is not repeated, their stored
      // language is never reset here (this path writes no language) and they keep
      // getting the localized help - with /language still available to change it.
      //
      // Storage-independent by design: if the bookkeeping read fails we cannot know
      // whether the conversation is new, so we degrade to the pre-existing help
      // reply rather than leave the customer in silence.
      const remembered = await rememberConversation(route, from);
      if (remembered && remembered.created) {
        await sendLanguagePicker(route.chatId, DEFAULT_LANGUAGE, FIRST_CONTACT_TEXT);
        return { handled: true, action: 'start-language-picker' };
      }
      // Localized, and still STORAGE-INDEPENDENT: a failed language read degrades
      // to English instead of silencing the bot.
      await replyToChat(route.chatId, tCustomer(await readConversationLanguage(route.chatId), 'help'));
      return { handled: true, action: 'help' };
    }

    if (command && command.name === 'help') {
      markStage('reply:help');
      // Localized, and still STORAGE-INDEPENDENT: a failed language read degrades
      // to English instead of silencing the bot.
      await replyToChat(route.chatId, tCustomer(await readConversationLanguage(route.chatId), 'help'));
      await rememberConversation(route, from);
      return { handled: true, action: 'help' };
    }

    if (command && command.name === 'chatid') {
      const chatIdLanguage = await readConversationLanguage(route.chatId);
      await replyToChat(route.chatId, tCustomer(chatIdLanguage, 'chatId', { id: route.chatId }));
      await rememberConversation(route, from);
      return { handled: true, action: 'chatid' };
    }

    if (command && command.name === 'language') {
      // Same storage-independent shape as /start and /help: the picker is always
      // shown - in the current language when it can be read, in English when not.
      // The selection itself is persisted by the callback handler, never here.
      await sendLanguagePicker(route.chatId, await readConversationLanguage(route.chatId));
      await rememberConversation(route, from);
      return { handled: true, action: 'language' };
    }

    let conversation = null;
    let created = false;
    try {
      markStage('storage:upsert-conversation');
      const upserted = await store.upsertConversation({
        chatId: route.chatId,
        telegramUserId: route.fromId,
        username: from.username || null,
        displayName: telegramDisplayName(from)
      });
      conversation = upserted.conversation;
      created = upserted.created;
    } catch (error) {
      // A ticket cannot be queued without storage. Do NOT answer 2xx: rethrow so
      // the handler returns 500 and Telegram retries the update instead of
      // dropping the customer's message forever.
      noteStorageFailure(error);
      await acknowledgeStorageDegraded(update, route);
      throw error;
    }

    if (command && command.name === 'escalate') {
      const reason = command.rest || 'User requested human support';
      // The live escalations table requires support_message_id NOT NULL (the id
      // of the escalated message), so the incoming customer message is persisted
      // FIRST and that exact row id is referenced. A storage failure here keeps
      // the update queued (500) instead of writing a null reference.
      let escalated = null;
      try {
        markStage('storage:insert-message');
        const inserted = await store.insertMessage({
          conversationId: conversation.id,
          direction: DIRECTION_CUSTOMER,
          body: route.text || reason
        });
        escalated = inserted && inserted.message ? inserted.message : null;
      } catch (error) {
        noteStorageFailure(error);
        await acknowledgeStorageDegraded(update, route);
        throw error;
      }
      if (!escalated || escalated.id === undefined || escalated.id === null) {
        const missingId = new Error('escalation aborted: the inserted message did not return an id');
        noteStorageFailure(missingId);
        await acknowledgeStorageDegraded(update, route);
        throw missingId;
      }
      markStage('storage:create-escalation');
      await store.createEscalation({ conversationId: conversation.id, supportMessageId: escalated.id });
      // The conversation status is deliberately NOT written: the live CHECK
      // rejected the legacy vocabulary with 23514. The escalation row above is
      // the authoritative record (see CONFIRMED_CONVERSATION_STATUSES).
      // Same single direct-delivery path as a new customer message. The previous
      // inline copy swallowed Telegram's reason entirely (it logged a bare
      // "escalation notice failed"), which made this failure undiagnosable.
      const escalationLanguage = languageOf(conversation);
      // A plain /escalate carries OUR OWN English fallback reason, not the customer's
      // words, so it is NOT sent for reverse translation: an already-English text comes
      // back unchanged from the translator and the notice then claimed the English
      // translation was "unavailable". Customer-authored text is translated as before.
      const reasonLanguage = command.rest ? escalationLanguage : DEFAULT_LANGUAGE;
      const reasonTranslation = await operatorNoticeExtras(reason, reasonLanguage);
      await notifySupport({
        conversation,
        kind: 'escalation',
        // The customer explicitly asked for a human: the status is not inferred.
        status: NOTIFICATION_STATUS.HUMAN_REQUESTED,
        text: buildEscalationNotice(conversation, route, reason, {
          language: escalationLanguage,
          reasonLanguage: reasonLanguage,
          translation: reasonTranslation.translation
        })
      });
      await sendOutbound(conversation, tCustomer(escalationLanguage, 'escalationAck'));
      return { handled: true, action: 'escalate' };
    }

    const text = route.text;
    if (!text) {
      await sendOutbound(conversation, tCustomer(languageOf(conversation), 'textOnly'));
      return { handled: true, action: 'unsupported-content' };
    }

    // Judge "a human was the last to reply" BEFORE this customer message is
    // stored, so the incoming text cannot itself count as the latest message.
    // Read-only and fail-open (see isHumanHandlingConversation).
    const humanHandling = await isHumanHandlingConversation(conversation);

    // Durable idempotency AND ordering. The in-process deduper above is empty
    // after a restart, so a redelivered update would otherwise answer (and
    // store) the customer twice; a late/out-of-order update would otherwise
    // overwrite newer conversational state. The last processed Telegram
    // update_id is persisted with the state, and update ids are monotonic per
    // bot. Missing ids (tests, unusual payloads) are simply not checked.
    const priorState = await loadConversationState(conversation);
    const updateIdNum = Number(update && update.update_id);
    if (priorState.lastUpdateId !== null && Number.isFinite(updateIdNum)
        && updateIdNum <= Number(priorState.lastUpdateId)) {
      stats.duplicateUpdates += 1;
      stats.lastAction = 'stale-update-ignored';
      markStage('done:stale-update-ignored');
      return { handled: true, action: 'stale-update-ignored' };
    }

    try {
      markStage('storage:insert-message');
      await store.insertMessage({
        conversationId: conversation.id,
        direction: DIRECTION_CUSTOMER,
        body: text
      });
    } catch (error) {
      // Same contract as the conversation upsert: keep the update queued (500 so
      // Telegram redelivers) but never leave the customer in silence.
      noteStorageFailure(error);
      await acknowledgeStorageDegraded(update, route);
      throw error;
    }

    // Automatic detection (never overrides an explicit /language choice): a
    // customer who writes Vietnamese is answered in Vietnamese from the first
    // message, without having to find /language.
    const language = await resolveCustomerLanguage(conversation, text, from, {
      firstMessage: priorState.lastUpdateId === null
    });

    // ACTIVE HUMAN HANDOFF: a human was the last to speak in this thread, so no
    // automated reply is produced. The message is still stored and still
    // notified (status HUMAN_CONVERSATION), so the operator keeps the full
    // history and the customer never receives a bot message that contradicts
    // the human who is handling them. Automation resumes when an operator runs
    // `/close <conversation>` (see isHumanHandlingConversation).
    if (humanHandling) {
      stats.automationSuppressed += 1;
      await saveConversationState(conversation, Object.assign({}, priorState, {
        lastUpdateId: Number.isFinite(updateIdNum) ? updateIdNum : priorState.lastUpdateId
      }));
      markStage('notifyOperators');
      const notice = await notifySupport({
        conversation,
        kind: 'customer-message',
        status: NOTIFICATION_STATUS.HUMAN_CONVERSATION,
        text: buildForwardText(conversation, conversation.telegram_chat_id, customerLabel(conversation, from), text,
          Object.assign(await operatorNoticeExtras(text, language), {
          languageSource: conversation && conversation.language_source,
            status: NOTIFICATION_STATUS.HUMAN_CONVERSATION,
            answer: null
          }))
      });
      if (notice.sent) {
        for (const messageId of notice.messageIds) forwarded.set(messageId, conversation.telegram_chat_id);
        return { handled: true, action: 'human-handoff-active' };
      }
      return {
        handled: true,
        action: notice.skipped ? 'human-handoff-stored' : 'human-handoff-notify-failed'
      };
    }

    // Customer commands answered from the STORED conversation state. Placed AFTER
    // the human-handoff branch on purpose: while a human is handling the chat the
    // bot stays silent, commands included, so it can never talk over the operator.
    if (command && (command.name === 'tutorial' || command.name === 'progress' || command.name === 'next')) {
      let commandPlan = null;
      try {
        commandPlan = engine.planCommand(command.name, { state: priorState });
      } catch (error) {
        warn('conversation command failed; falling back to the normal reply: '
          + scrub(error && error.message ? error.message : error));
      }
      if (commandPlan) {
        const rendered = renderPlan(language, commandPlan);
        if (rendered) {
          markStage('reply:command-' + command.name);
          await replyToChat(route.chatId, rendered);
          const commandState = Object.assign({}, commandPlan.nextState, {
            lastUpdateId: Number.isFinite(updateIdNum) ? updateIdNum : priorState.lastUpdateId
          });
          await saveConversationState(conversation, commandState);
          if (commandPlan.tutorial) stats.tutorialLinksSent += 1;
          markStage('done:command-' + command.name);
          return { handled: true, action: 'command-' + command.name };
        }
      }
    }

    // The dialogue layer decides the reply from the message AND the question the
    // bot asked before it. A plan can be "handled" (procedural reply), or it can
    // ask the approved-knowledge/AI layer to answer a factual question.
    let plan = null;
    try {
      plan = engine.planTurn({ text, state: priorState });
    } catch (error) {
      warn('conversation engine failed; falling back to a single-turn reply: '
        + scrub(error && error.message ? error.message : error));
    }

    const nextState = plan && plan.nextState ? Object.assign({}, plan.nextState) : Object.assign({}, priorState);
    if (Number.isFinite(updateIdNum)) nextState.lastUpdateId = updateIdNum;

    let reply = null;
    if (plan && plan.handled === true) {
      const rendered = renderPlan(language, plan);
      if (rendered) {
        // A deposit-guidance reply carries the deposits category so the EXISTING
        // optional walkthrough video (TELEGRAM_DEPOSIT_TUTORIAL_URL) still fires
        // when it is configured. Unset (the default) sends nothing extra.
        const depositPlan = plan.intent === 'deposit' || plan.intent === 'buy_crypto'
          || plan.intent === 'deposit_method';
        reply = {
          text: rendered,
          confident: plan.confident !== false,
          kind: 'conversation',
          reason: plan.intent || null,
          entryId: null,
          category: depositPlan ? 'deposits' : null,
          humanRequested: plan.humanRequested === true,
          // Inline buttons on a trust answer (registration / how it works).
          replyMarkup: renderPlanKeyboard(language, plan)
        };
        stats.conversationalReplies += 1;
        if (plan.tutorial) stats.tutorialLinksSent += 1;
      }
    }

    if (!reply) {
      const plannedQuery = plan && plan.knowledge ? plan.knowledge : text;
      const query = language === DEFAULT_LANGUAGE ? plannedQuery : text;
      reply = await composeCustomerReply(language, query);
      const aiActive = Boolean(ai && (typeof ai.isEnabled !== 'function' || ai.isEnabled()));
      // With AI answering off, the approved knowledge base can still answer a
      // factual question - deterministically, offline and from the same source of
      // truth. This is what replaces the old one-size-fits-all acknowledgement.
      const knowledgeEligible = !aiActive || reply.kind === 'ai-error';
      if (!reply.confident && knowledgeEligible) {
        const kb = await answerFromKnowledge(language, query);
        if (kb) {
          reply = kb;
          stats.knowledgeAnswers += 1;
        }
      }
      // Nothing matched and no approved answer exists: ask ONE natural clarifying
      // question instead of reporting an unrecognised message. Handoff/refusal/
      // guardrail answers are authoritative and are kept as they are.
      const unhelpful = !reply.confident
        && (!reply.kind || reply.kind === 'unknown' || reply.kind === 'generic'
          || reply.kind === 'disabled' || reply.kind === 'ai-off' || reply.kind === 'ai-error'
          || reply.kind === 'clarify');
      if (unhelpful) {
        reply = {
          text: tCustomer(language, 'clarifyTopic'),
          confident: false,
          kind: 'clarify',
          reason: 'no-match',
          entryId: null,
          category: null
        };
        stats.clarifications += 1;
        // Persist what was ACTUALLY sent. The planned state can still describe an
        // offer the customer never received (for example "anything else?"), and a
        // stored offer that does not match the last message is what let a later
        // "thank you" replay the abandoned question. Recording the fallback state
        // keeps the stored context honest.
        nextState.pending = (engine.PENDING && engine.PENDING.CLARIFY) || 'clarify';
        nextState.stage = 'clarify';
      }
    }

    // SEND FIRST, then decide: the awaited sendMessage is the proof that the
    // customer actually received the reply. If it throws, this function propagates
    // (HTTP 500) and NO notification is produced, so a Telegram send failure can
    // never be reported to an admin as "BOT REPLIED".
    await sendOutbound(conversation, reply.text, DIRECTION_BOT,
      reply.replyMarkup ? { reply_markup: reply.replyMarkup } : undefined);
    // Additive and best-effort: the answer above is already delivered, so this can
    // only ever add a video for a deposit question, never change the reply.
    await sendDepositTutorial(conversation, language, reply);

    // PERSIST ONLY AFTER THE REPLY WAS DELIVERED. If sendMessage throws, the state
    // must not advance: Telegram redelivers the same update, and re-playing it
    // against an already-advanced state would apply the customer's answer twice.
    await saveConversationState(conversation, nextState);

    // Notify the operators through the single direct-delivery path. This
    // runs AFTER the customer's reply above and can never throw, so a broken,
    // unauthorized or unreachable recipient cannot affect the customer in any way.
    markStage('notifyOperators');
    // The OPERATOR notice is ENGLISH regardless of the customer's language: the
    // original message is always preserved, and an English translation is added
    // when one is available (with an explicit marker when it is not).
    //
    // `status` reports what ACTUALLY happened (see resolveNotificationStatus), and
    // the customer answer is quoted back ONLY for a confirmed bot reply.
    const noticeStatus = resolveNotificationStatus(humanHandling, reply);
    const notice = await notifySupport({
      conversation,
      kind: 'customer-message',
      status: noticeStatus,
      text: buildForwardText(conversation, conversation.telegram_chat_id, customerLabel(conversation, from), text,
        Object.assign(await operatorNoticeExtras(text, language), {
          languageSource: conversation && conversation.language_source,
          status: noticeStatus,
          answer: noticeStatus === NOTIFICATION_STATUS.BOT_REPLIED ? reply.text : null
        }))
    });
    if (notice.sent) {
      // Map EVERY delivered notification id -> customer chat id, so any admin can
      // answer by replying to the notification THEY received.
      for (const messageId of notice.messageIds) forwarded.set(messageId, conversation.telegram_chat_id);
      return { handled: true, action: 'forwarded' };
    }
    // Established action names kept as stable telemetry identifiers: 'no
    // recipient configured' vs 'Telegram rejected the delivery'. notifySupport
    // has already logged the real reason and recorded it in stats.lastNotify.
    return { handled: true, action: notice.skipped ? 'stored-without-group' : 'forward-failed' };
  }

  /**
   * Resolve a /reply, /close or /escalate target to a conversation.
   *
   * The group notification shows BOTH handles ("Conversation: #42" and
   * "Chat ID: 555111"), so an agent can use either. The Telegram chat id is
   * tried FIRST so every existing /reply <chat_id> keeps working exactly as
   * before; the conversation number (with or without a leading '#') is then
   * accepted as the documented convenience form, which is what the notification
   * prints in its hint line.
   */
  async function resolveConversationTarget(rawTarget) {
    const target = String(rawTarget === null || rawTarget === undefined ? '' : rawTarget)
      .trim()
      .replace(/^#/, '');
    if (!target) return null;

    const byChatId = await store.getConversationByChatId(target);
    if (byChatId) return byChatId;

    if (/^\d+$/.test(target) && typeof store.getConversationById === 'function') {
      return await store.getConversationById(Number(target));
    }
    return null;
  }

  /**
   * Answer `/chatid` and `/id` PRIVATELY.
   *
   * Reached only for a configured operator (TELEGRAM_ADMIN_IDS) who sends the
   * command in a group that is not the support group. The id goes to the
   * operator's private chat so it is never posted to the group's members.
   *
   * A bot cannot start a conversation: if the operator has never pressed /start
   * in a private chat with it, Telegram answers 403. In that case we post a
   * short, ID-FREE notice in the group explaining how to fix it - we never fall
   * back to publishing the id, and a failure to post the notice is swallowed
   * because the group may be read-only.
   */
  async function handleChatIdPrivate(route) {
    const lines = [
      `Chat ID: ${route.chatId}`,
      `Chat type: ${route.chatType}`
    ];
    if (route.chatTitle) lines.push(`Chat title: ${route.chatTitle}`);
    lines.push(`Your user ID: ${route.fromId}`);
    lines.push('Set this as TELEGRAM_MARKETING_CHAT_ID for a partner group, or as TELEGRAM_SUPPORT_CHAT_ID for the support group.');

    try {
      await replyToChat(route.fromId, lines.join('\n'), { stage: 'chatid:dm' });
      return { handled: true, action: 'chatid-private' };
    } catch (error) {
      const call = transport.getLastCall ? transport.getLastCall() : null;
      const code = call && call.errorCode ? call.errorCode : null;
      const reason = code ? `dm-failed:${code}` : 'dm-failed';
      markStage('chatid:dm-failed');
      const name = telegramDisplayName(route.message && route.message.from) || 'Admin';
      const notice = [
        `${name}, I can only send the Chat ID in a private message.`,
        'Open a private chat with me (tap my name, then Start), send /start, then run /chatid again in this group.'
      ].join('\n');
      try {
        await transport.sendMessage(route.chatId, notice);
      } catch (ignored) {
        // The group can be read-only or the bot can lack send rights; the trace
        // (lastApiCall + action) still records that the private send failed.
      }
      return { handled: true, action: 'chatid-private-failed', reason };
    }
  }

  /**
   * Operator command handler.
   *
   * Serves BOTH the legacy support group (when TELEGRAM_NOTIFY_TARGET=group) and
   * an admin's PRIVATE chat with the bot (the default, so an operator can act in
   * the very chat the notification arrived in). Every command and the
   * reply-to-notification path are chat-type agnostic; only the /chatid hints and
   * the /help text differ.
   */
  async function handleGroupUpdate(route, update) {
    if (!route.isAdmin) return { handled: false, reason: 'non-admin-group-message' };
    const command = route.command;

    if (command) {
      switch (command.name) {
        case 'chatid':
        case 'id': {
          const lines = [
            `Chat ID: ${route.chatId}`,
            `Chat type: ${route.chatType}`
          ];
          if (route.chatTitle) lines.push(`Chat title: ${route.chatTitle}`);
          lines.push(`Your user ID: ${route.fromId}`);
          if (route.chatType === 'private') {
            lines.push('You receive customer notifications here. Keep this user ID in TELEGRAM_ADMIN_IDS.');
          } else if (notifyTarget === NOTIFY_TARGET_GROUP) {
            lines.push('Set TELEGRAM_SUPPORT_CHAT_ID to the Chat ID above to enable forwarding.');
          } else {
            lines.push('Customer notifications are delivered to TELEGRAM_ADMIN_IDS, not to this group.');
          }
          await transport.sendMessage(route.chatId, lines.join('\n'));
          return { handled: true, action: 'chatid' };
        }
        case 'help': {
          await transport.sendMessage(
            route.chatId,
            route.chatType === 'private' ? ADMIN_HELP_TEXT_PRIVATE : ADMIN_HELP_TEXT
          );
          return { handled: true, action: 'help' };
        }
        case 'reply': {
          const target = command.args[0];
          const body = target ? command.rest.slice(target.length).trim() : '';
          if (!target || !body) {
            await transport.sendMessage(route.chatId, 'Usage: /reply <conversation number or chat id> <message>');
            return { handled: true, action: 'reply-usage' };
          }
          const conversation = await resolveConversationTarget(target);
          if (!conversation) {
            await transport.sendMessage(route.chatId, `No conversation found for chat ${target}.`);
            return { handled: true, action: 'reply-missing' };
          }
          // ONLY the reply TEXT is translated: the command itself was parsed
          // above and is never sent to the customer or translated.
          const translated = await translateAdminReply(conversation, body);
          // A human operator typed this -> 'agent', never 'bot'.
          await sendOutbound(conversation, translated.text, DIRECTION_AGENT);
          // Record the takeover so suppression lasts until an explicit `/close`, not
          // just until the customer's next message (best effort: a state problem must
          // never block the operator's reply).
          await markHumanActive(conversation);
          await transport.sendMessage(route.chatId, translated.notice
            ? `Sent to chat ${conversation.telegram_chat_id}. ${translated.notice}`
            : `Sent to chat ${conversation.telegram_chat_id}.`);
          return { handled: true, action: 'reply', translated: translated.translated };
        }
        case 'close': {
          const target = command.args[0];
          if (!target) {
            await transport.sendMessage(route.chatId, 'Usage: /close <conversation number or chat id>');
            return { handled: true, action: 'close-usage' };
          }
          const conversation = await resolveConversationTarget(target);
          if (!conversation) {
            await transport.sendMessage(route.chatId, `No conversation found for chat ${target}.`);
            return { handled: true, action: 'close-missing' };
          }
          // Conversation status is deliberately NOT written (live CHECK
          // vocabulary unconfirmed) - see CONFIRMED_CONVERSATION_STATUSES.
          // The dialogue state records the resolution (durably, when migration
          // 047 is applied), which is what lets the bot speak to the customer
          // again without inventing a status literal.
          await markHumanHandoffResolved(conversation);
          // Only claim that automation resumed when suppression is genuinely
          // cleared. If a newer human reply arrived after the snapshot the close
          // took, automated replies stay paused and the operator is told so.
          const stillSuppressed = await isHumanHandlingConversation(conversation);
          await transport.sendMessage(route.chatId, stillSuppressed
            ? `Conversation #${conversation.id} closed, but a newer agent message keeps automated replies paused. Run /close again after your last reply.`
            : `Conversation #${conversation.id} closed. Automated replies are enabled again.`);
          return { handled: true, action: 'close' };
        }
        case 'escalate': {
          const target = command.args[0];
          if (!target) {
            await transport.sendMessage(route.chatId, 'Usage: /escalate <conversation number or chat id> [reason]');
            return { handled: true, action: 'escalate-usage' };
          }
          const conversation = await resolveConversationTarget(target);
          if (!conversation) {
            await transport.sendMessage(route.chatId, `No conversation found for chat ${target}.`);
            return { handled: true, action: 'escalate-missing' };
          }
          // The live table requires support_message_id, so an agent escalation
          // references the customer's newest stored message. With nothing stored
          // there is no valid reference, so it is refused rather than inserted
          // with null.
          const latest = await store.getLatestMessageByConversation({
            conversationId: conversation.id,
            direction: DIRECTION_CUSTOMER
          });
          if (!latest || latest.id === undefined || latest.id === null) {
            await transport.sendMessage(route.chatId, `No stored message for chat ${target}; nothing to escalate.`);
            return { handled: true, action: 'escalate-no-message' };
          }
          markStage('storage:create-escalation');
          await store.createEscalation({ conversationId: conversation.id, supportMessageId: latest.id });
          // Status is not written (live CHECK vocabulary unconfirmed) - the
          // escalation row above is the record.
          await transport.sendMessage(route.chatId, `Conversation #${conversation.id} escalated.`);
          return { handled: true, action: 'escalate' };
        }
        case 'language': {
          // An operator's private chat is a conversation too, so the picker works
          // there as well instead of the command being silently ignored.
          await sendLanguagePicker(route.chatId, await readConversationLanguage(route.chatId));
          return { handled: true, action: 'language' };
        }
        default:
          return { handled: false, reason: 'unknown-command' };
      }
    }

    const repliedTo = route.message.reply_to_message && route.message.reply_to_message.message_id;
    if (repliedTo !== undefined && repliedTo !== null) {
      if (!route.text) return { handled: false, reason: 'empty-reply' };
      const targetChatId = forwarded.get(repliedTo);
      if (!targetChatId) return { handled: false, reason: 'reply-unmapped' };
      const conversation = await store.getConversationByChatId(targetChatId);
      if (!conversation) return { handled: false, reason: 'reply-conversation-missing' };
      // A human agent replied to the forwarded message -> 'agent', never 'bot'.
      // The operator writes English; the customer receives their own language.
      const translated = await translateAdminReply(conversation, route.text);
      await sendOutbound(conversation, translated.text, DIRECTION_AGENT);
      if (translated.notice) {
        // English notice to the operator only - never a customer-facing message.
        try {
          await transport.sendMessage(route.chatId, translated.notice);
        } catch (error) {
          warn('operator notice could not be delivered: ' + scrub(error && error.message ? error.message : error));
        }
      }
      return { handled: true, action: 'admin-reply', translated: translated.translated };
    }

    return { handled: false, reason: 'group-no-action' };
  }

  /**
   * A new member joined a group.
   *
   * The onboarding handler is OPTIONAL: when the marketing group is not
   * configured (or onboarding is disabled) the update is acknowledged and
   * ignored. It can never fail the webhook - a welcome message is a nice-to-have,
   * while a 5xx makes Telegram redeliver the update forever.
   */
  async function handleJoinUpdate(route) {
    if (!route || !route.members || !route.members.length) {
      return { handled: false, reason: 'no-members' };
    }
    if (typeof onNewMembers !== 'function') {
      stats.lastAction = 'join-ignored';
      stats.lastReason = 'onboarding-not-configured';
      return { handled: false, reason: 'onboarding-not-configured' };
    }
    try {
      markStage('onboarding:welcome');
      const result = await onNewMembers({
        chatId: route.chatId,
        chatType: route.chatType,
        members: route.members,
        messageId: route.messageId
      });
      stats.lastAction = result && result.sent ? 'welcome-sent' : 'welcome-skipped';
      stats.lastReason = (result && result.skipped) || null;
      if (result && result.sent) stats.repliesSent += 1;
      markStage('done:' + stats.lastAction);
      return { handled: true, action: stats.lastAction, reason: stats.lastReason };
    } catch (error) {
      const detail = scrub(error && error.message ? error.message : error);
      warn('welcome handler failed (the update is still acknowledged): ' + detail);
      stats.lastAction = 'welcome-failed';
      stats.lastReason = 'onboarding-error';
      return { handled: false, reason: 'onboarding-error' };
    }
  }

  // -------------------------------------------------------------------------
  // Account linking (Phase 1)
  //
  // A Telegram chat may be linked to a Kalderix account ONLY by presenting a
  // single-use token the user minted from an authenticated web session. The
  // identity bound is the one Telegram authenticated for THIS update: the chat
  // id (and, for a private chat, the same value as the sender id). A username,
  // display name or anything typed into the chat is never used as proof.
  //
  // Linking is confined to PRIVATE chats: in a group the chat id is the group,
  // not a person, so there is nothing safe to bind.
  // -------------------------------------------------------------------------
  const LINK_PREFIX = 'lk_';
  const LINK_PAYLOAD_MAX = 140;
  // Same shape the server mints (32 random bytes -> 43 base64url characters).
  // Bounded, but slightly wider than the exact length so an encoding change
  // cannot silently reject valid tokens.
  const LINK_PAYLOAD_RE = /^lk_[A-Za-z0-9_-]{20,128}$/;

  /** Decide whether this update is an account-link action (null = normal flow). */
  function accountLinkAction(route) {
    if (!route || route.chatType !== 'private') return null;
    if (!route.chatId || String(route.chatId) !== String(route.fromId)) return null;
    const command = route.command;
    if (!command) return null;
    if (command.name === 'unlink') return 'unlink';
    if (command.name === 'start'
        && typeof command.rest === 'string'
        && command.rest.indexOf(LINK_PREFIX) === 0) {
      return 'link';
    }
    return null;
  }

  /**
   * Map an internal linking reason to a customer-facing string. Deliberately
   * coarse: every "bad token" outcome collapses into the same message so a
   * stranger cannot probe whether a hash exists, while the two ownership
   * conflicts (which concern the caller's own chat) are stated plainly.
   */
  function accountLinkReplyKey(reason) {
    switch (reason) {
      case 'expired':
      case 'used':
      case 'invalid':
      case 'invalid_chat':
        return 'linkInvalid';
      case 'chat_linked_elsewhere':
        return 'linkChatTaken';
      case 'account_linked_elsewhere':
        return 'linkAccountBusy';
      case 'rate_limited':
        return 'linkRateLimited';
      default:
        return 'linkUnavailable';
    }
  }

  /**
   * Run `/start lk_<token>` or `/unlink` in a private chat.
   *
   * Replies contain no email address, balance, deposit information or account
   * identifier, and the token is never echoed back.
   */
  async function handleAccountLink(route, action) {
    const chatId = route.chatId;
    const telegramUserId = route.fromId || null;
    const lang = await readConversationLanguage(chatId).catch(() => DEFAULT_LANGUAGE);

    if (action === 'unlink') {
      markStage('link:unlink');
      if (typeof unlinkAccount !== 'function') {
        await replyToChat(chatId, tCustomer(lang, 'unlinkUnavailable'));
        return { handled: true, action: 'unlink-unavailable' };
      }
      let outcome = null;
      try {
        outcome = await unlinkAccount({ chatId, telegramUserId });
      } catch (error) {
        warn('unlink failed: ' + scrub(error && error.message ? error.message : error));
      }
      if (!outcome || outcome.ok !== true) {
        await replyToChat(chatId, tCustomer(lang, 'unlinkUnavailable'));
        return { handled: true, action: 'unlink-unavailable' };
      }
      await replyToChat(chatId, tCustomer(lang, outcome.removed ? 'unlinkRemoved' : 'unlinkNotLinked'));
      return { handled: true, action: outcome.removed ? 'unlink-removed' : 'unlink-not-linked' };
    }

    markStage('link:consume');
    const payload = String(route.command.rest || '');
    // Format check BEFORE any database work. A malformed payload never reaches
    // the service and never costs a query.
    if (payload.length > LINK_PAYLOAD_MAX || !LINK_PAYLOAD_RE.test(payload)) {
      await replyToChat(chatId, tCustomer(lang, 'linkInvalid'));
      return { handled: true, action: 'link-invalid' };
    }
    if (typeof linkAccount !== 'function') {
      await replyToChat(chatId, tCustomer(lang, 'linkUnavailable'));
      return { handled: true, action: 'link-unavailable' };
    }

    let outcome = null;
    try {
      outcome = await linkAccount({ payload, chatId, telegramUserId });
    } catch (error) {
      warn('account link failed: ' + scrub(error && error.message ? error.message : error));
    }
    if (!outcome) {
      await replyToChat(chatId, tCustomer(lang, 'linkUnavailable'));
      return { handled: true, action: 'link-unavailable' };
    }
    if (outcome.ok === true) {
      await replyToChat(chatId, tCustomer(lang, outcome.already === true ? 'linkAlready' : 'linkSuccess'));
      return { handled: true, action: outcome.already === true ? 'link-already' : 'link-success' };
    }
    const reason = typeof outcome.reason === 'string' ? outcome.reason : 'invalid';
    await replyToChat(chatId, tCustomer(lang, accountLinkReplyKey(reason)));
    return { handled: true, action: 'link-refused:' + reason };
  }

  async function handleUpdate(update) {
    stats.updatesReceived += 1;
    stats.lastUpdateAt = new Date().toISOString();
    // Reset per-update so the reported stage always belongs to THIS update.
    stats.lastErrorStage = null;
    markStage('parsed');

    const id = updateId(update);
    stats.lastUpdateId = id;
    if (seenUpdates.has(id)) {
      stats.duplicateUpdates += 1;
      stats.lastAction = 'duplicate';
      markStage('duplicate');
      return { handled: true, action: 'duplicate' };
    }

    const route = routeUpdate(update, routingConfig);
    markStage('routed:' + route.kind);
    if (route.kind === 'ignore') {
      stats.ignored += 1;
      stats.lastAction = 'ignored';
      stats.lastReason = route.reason;
      stats.lastStage = 'ignored:' + route.reason;
      return { handled: false, reason: route.reason };
    }

    try {
      // Account linking is handled BEFORE the normal dispatch so an operator's
      // private chat works exactly like a customer's: `/start lk_...` and
      // `/unlink` are account actions, not support conversations.
      const linkAction = accountLinkAction(route);
      const result = linkAction
        ? await handleAccountLink(route, linkAction)
        : route.kind === 'callback'
          ? await handleLanguageCallback(route)
          : route.kind === 'chatid'
            ? await handleChatIdPrivate(route)
            : route.kind === 'join'
              ? await handleJoinUpdate(route)
              : (route.kind === 'group' || route.kind === 'admin')
                ? ((await trySupportInbox(route, update)) || await handleGroupUpdate(route, update))
                : await handleUserUpdate(route, update);
      stats.processed += 1;
      stats.lastAction = (result && result.action) || (result && result.handled ? 'handled' : 'no-action');
      stats.lastReason = (result && result.reason) || null;
      markStage('done:' + stats.lastAction);
      seenUpdates.remember(id);
      return result;
    } catch (error) {
      // Attribute the failure to the stage that actually threw (storage/sendMessage/
      // forward), falling back to a generic marker.
      stats.lastErrorStage = stats.lastErrorStage || stats.lastStage || 'processing';
      // Count EVERY storage failure exactly once, whether or not an inner catch
      // already reported it. Previously only the two conversation-upsert paths
      // called noteStorageFailure, so a failing insertMessage/escalation/status
      // write produced status=500 with storageFailures=0 - a trace that proved
      // something failed without saying what.
      if (String(stats.lastErrorStage).startsWith('storage')
        || String(stats.lastStage || '').startsWith('storage')) {
        noteStorageFailure(error);
      }
      stats.lastError = scrub(error && error.message ? error.message : error);
      stats.lastAction = 'error';
      stats.lastReason = 'processing-error';
      throw error;
    }
  }

  /**
   * Read-only storage preflight.
   *
   * Verifies the Telegram tables are actually reachable with the client the bot
   * was built with (a missing table/column, RLS or a missing service key all
   * fail here). Called at boot so a broken store is visible immediately instead
   * of silently swallowing every customer message. Never throws; never returns
   * or logs a secret.
   */
  async function checkStorage() {
    const tables = {};
    let allOk = true;
    const recordFailure = (table, error) => {
      allOk = false;
      const classified = classifyStorageError(error);
      tables[table] = {
        ok: false,
        code: classified.code,
        cause: classified.cause,
        message: scrub(error && error.message ? error.message : error)
      };
    };

    // The conversations probe is the REAL call the write path makes, so it detects
    // a missing table, RLS, a bad service key and an outage. It is kept first for
    // exactly that reason.
    //
    // It does NOT verify the columns: it is a `select('*')`, which succeeds even
    // when the columns the store writes are absent - the CONVERSATION_PROBE_COLUMNS
    // probe below covers that (a missing `language` used to be invisible).
    try {
      await store.getConversationByChatId(cfg.supportChatId || '0');
      tables.conversations = { ok: true };
    } catch (error) {
      recordFailure('conversations', error);
    }

    // Every table then gets a read-only probe with the exact column list the store
    // reads/writes. This separates "table missing" from "column missing", which a
    // plain existence check cannot.
    //
    // `conversations` is included even though it was just called for real: that
    // call is a `select('*')`, so it still succeeds when a column the store WRITES
    // is absent (a missing `language` used to be reported as "conversations ok"
    // while every language change failed with PGRST204). The probe therefore
    // covers CONVERSATION_PROBE_COLUMNS, `language` included.
    //
    // `label` is the short key used in the telemetry output; `table` is the REAL
    // relation that is queried. Keep them separate: passing the short label as
    // the table name asked PostgREST for public.messages / public.escalations
    // and logged a false PGRST205 even when the real tables existed.
    const probes = [
      { label: 'conversations', table: 'telegram_support_conversations', columns: CONVERSATION_PROBE_COLUMNS },
      { label: 'messages', table: 'telegram_support_messages', columns: ['id', 'conversation_id', 'direction', 'body', 'created_at'] },
      { label: 'escalations', table: 'telegram_support_escalations', columns: ['id', 'conversation_id', 'support_message_id', 'created_at'] }
    ];
    for (const probe of probes) {
      // A probe never MASKS a failure the real call already recorded for that
      // label: with the table itself missing, an unsupported or successful column
      // probe must not downgrade `ok:false` to `ok:null`/`ok:true` (that would
      // hide the outage behind the label it belongs to).
      const recordProbe = (value) => {
        if (!tables[probe.label] || tables[probe.label].ok !== false) tables[probe.label] = value;
      };
      if (typeof store.probeColumns !== 'function') {
        recordProbe({ ok: null, reason: 'probe-not-supported' });
        continue;
      }
      try {
        await store.probeColumns(probe.table, probe.columns);
        recordProbe({ ok: true });
      } catch (error) {
        recordFailure(probe.label, error);
      }
    }

    // A read probe cannot see an RLS/INSERT or CHECK-constraint problem - those
    // only surface on a real write, which is why the live error is captured
    // separately by the delivery trace.
    if (allOk) {
      return { ok: true, error: null, tables };
    }

    const firstFailure = Object.values(tables).find((t) => t && t.ok === false) || {};
    stats.lastErrorStage = 'storage-preflight';
    stats.lastError = firstFailure.message || 'storage preflight failed';
    stats.lastErrorCode = firstFailure.code || null;
    stats.storageCause = firstFailure.cause || null;
    return {
      ok: false,
      error: firstFailure.message || 'storage preflight failed',
      code: firstFailure.code || null,
      cause: firstFailure.cause || null,
      tables
    };
  }

  /**
   * Compare Telegram's registered webhook with what this deployment expects and
   * re-register when they differ.
   *
   * Re-registering also re-asserts `secret_token`. That repairs the common
   * production failure where the webhook was registered before (or without) the
   * current secret, after which every delivery is rejected and the bot is
   * silent even though getMe and setWebhook both report success.
   *
   * Never throws and never returns or logs a secret value.
   *
   * @param {object} [options]
   * @param {boolean} [options.force] - re-register even when the current state
   *   looks healthy. Used on boot, because `getWebhookInfo` does NOT reveal
   *   whether a secret_token is registered, so only an explicit re-assert can
   *   guarantee the running config matches Telegram's.
   */
  async function ensureWebhookRegistration({ force = false } = {}) {
    const result = await runWebhookRegistration(force);
    // Keep the last registration outcome so the trace can answer "did the
    // webhook we think we registered actually get registered?".
    stats.lastRegistration = {
      at: new Date().toISOString(),
      ok: result.ok,
      reRegistered: Boolean(result.reRegistered),
      reason: result.reason || null,
      error: result.error || null,
      probeError: result.probeError || null
    };
    return result;
  }

  async function runWebhookRegistration(force) {
    const expectedUrl = cfg.baseUrl ? `${cfg.baseUrl}/api/telegram/webhook` : null;
    if (!isTelegramConfigured(cfg) || !expectedUrl) {
      return { ok: false, reason: 'not-configured', reRegistered: false, plan: null, webhook: null };
    }

    // Telegram only accepts a secret_token made of A-Z a-z 0-9 _ - (1-256
    // chars). Calling setWebhook with anything else fails with
    // "Bad Request: secret token contains illegal characters" and leaves the
    // PREVIOUS registration in place - the bot then silently receives nothing
    // while getMe/setWebhook look fine. Refuse early with a precise, secret-free
    // reason instead of letting Telegram answer opaquely.
    if (!isValidTelegramWebhookSecret(cfg.webhookSecret)) {
      return {
        ok: false,
        reason: 'invalid-webhook-secret-format',
        reRegistered: false,
        plan: null,
        webhook: null,
        secret: describeTelegramWebhookSecret(cfg.webhookSecret),
        hint: 'Telegram allows only A-Z a-z 0-9 _ - (1-256 chars). Generate a ' +
          'compliant value with: node scripts/generate-telegram-secret.js'
      };
    }

    let summary = null;
    let probeError = null;
    try {
      summary = summarizeTelegramWebhook(await transport.getWebhookInfo());
    } catch (error) {
      probeError = scrub(error && error.message ? error.message : error);
    }

    const plan = planWebhookRegistration(summary, expectedUrl);
    const base = { plan, webhook: summary, probeError };

    // Without a reliable "current state" we still re-assert once: registering
    // the correct URL + secret is idempotent and is the safer default.
    const needsRegistration = force || probeError ? true : plan.needsRegistration;
    if (!needsRegistration) {
      return Object.assign({ ok: true, reRegistered: false, reason: plan.reason }, base);
    }

    try {
      await transport.setWebhook({
        url: expectedUrl,
        secret_token: cfg.webhookSecret,
        allowed_updates: TELEGRAM_ALLOWED_UPDATES
      });
      return Object.assign({
        ok: true,
        reRegistered: true,
        reason: force ? 'forced-reassert' : (probeError ? 'probe-failed-reasserted' : plan.reason)
      }, base);
    } catch (error) {
      return Object.assign({
        ok: false,
        reRegistered: false,
        reason: 'set-webhook-failed',
        error: scrub(error && error.message ? error.message : error)
      }, base);
    }
  }

  /** Register the webhook with Telegram. Never returns the secret token. */
  async function setWebhook() {
    if (!cfg.token) throw new Error('TELEGRAM_BOT_TOKEN is not set');
    if (!cfg.webhookSecret) throw new Error('TELEGRAM_WEBHOOK_SECRET is not set');
    if (!cfg.baseUrl) throw new Error('BASE_URL is not set');
    const url = `${cfg.baseUrl}/api/telegram/webhook`;
    await transport.setWebhook({
      url,
      secret_token: cfg.webhookSecret,
      allowed_updates: TELEGRAM_ALLOWED_UPDATES
    });
    return { url, webhookPath: '/api/telegram/webhook' };
  }

  async function getWebhookInfo() {
    return transport.getWebhookInfo();
  }

  return {
    handleUpdate,
    setWebhook,
    getWebhookInfo,
    getConfig,
    status,
    ensureWebhookRegistration,
    checkStorage,
    getStats,
    recordRequest,
    recordSecretPassed,
    recordRejectedSecret,
    noteResponse,
    markStage
  };
}

/**
 * Build the Express route handler for POST /api/telegram/webhook.
 *
 * Behaviour (all fail-closed):
 *   - 503 when the bot is not configured (no token or no webhook secret).
 *   - 401 when the X-Telegram-Bot-Api-Secret-Token header is missing/mismatched
 *     (constant-time compare). The header value is never logged.
 *   - 200 when the update was processed.
 *   - 500 when processing failed, so the update stays queued, Telegram retries
 *     it, and `getWebhookInfo.last_error_message` finally shows the failure.
 *
 * The ENTIRE body is inside one try/catch so no exception (config read, header
 * read, logging) can escape without a recorded status and a response.
 *
 * Every response logs one secret-free evidence line carrying the delivery trace:
 * requests received, secret pass/reject counts, last update/action/stage, replies
 * sent, the last sendMessage HTTP status + Telegram description, and what the
 * answer means for Telegram's pending queue.
 */
function createTelegramWebhookHandler({ bot, logger }) {
  if (!bot) throw new Error('createTelegramWebhookHandler requires a bot');
  const log = logger || console;

  return async function telegramWebhookHandler(req, res) {
    const safeCall = (fn) => {
      try { return fn(); } catch (err) { return null; }
    };

    const evidence = (status) => {
      const stats = safeCall(() => (bot.getStats ? bot.getStats() : {})) || {};
      const api = safeCall(() => (bot.status ? bot.status().lastApiCall : null));
      const lastSend = api
        ? `${api.method} http=${api.httpStatus} ok=${api.ok}` +
          (api.errorCode ? ` error_code=${api.errorCode}` : '') +
          (api.description ? ` desc="${api.description}"` : '')
        : 'none';
      return [
        `status=${status}`,
        `requests=${stats.requestsReceived}`,
        `secretPassed=${stats.secretPassed}`,
        `secretRejected=${stats.secretRejected}`,
        `updates=${stats.updatesReceived}`,
        `duplicates=${stats.duplicateUpdates}`,
        `lastUpdateAt=${stats.lastUpdateAt}`,
        `lastUpdateId=${stats.lastUpdateId}`,
        `lastAction=${stats.lastAction}`,
        `lastStage=${stats.lastStage}`,
        `lastErrorStage=${stats.lastErrorStage}`,
        `lastErrorCode=${stats.lastErrorCode}`,
        `storageCause=${stats.storageCause}`,
        `lastError="${String(stats.lastError || '').slice(0, 200)}"`,
        `repliesSent=${stats.repliesSent}`,
        `storageFailures=${stats.storageFailures}`,
        `lastSendMessage=${lastSend}`,
        `pendingResult=${stats.lastPendingResult}`
      ].join(' ');
    };

    // Records the status + trace and sends the response exactly once.
    const respond = (status, payload, level = 'log') => {
      safeCall(() => { if (typeof bot.noteResponse === 'function') bot.noteResponse(status); });
      safeCall(() => {
        if (log && typeof log[level] === 'function') log[level](`[Telegram] ${evidence(status)}`);
      });
      if (res.headersSent) return res;
      return res.status(status).json(payload);
    };

    try {
      safeCall(() => { if (typeof bot.recordRequest === 'function') bot.recordRequest(); });

      const config = bot.getConfig();
      if (!isTelegramConfigured(config)) {
        return respond(503, { ok: false, error: 'Telegram bot not configured' }, 'warn');
      }

      const provided = typeof req.get === 'function'
        ? req.get('x-telegram-bot-api-secret-token')
        : (req.headers ? req.headers['x-telegram-bot-api-secret-token'] : undefined);

      if (!verifyTelegramWebhookSecret(provided, config.webhookSecret)) {
        safeCall(() => { if (typeof bot.recordRejectedSecret === 'function') bot.recordRejectedSecret(); });
        if (log && typeof log.warn === 'function') {
          // A MISSING header while a secret IS configured is the signature of a
          // webhook registered without (or with a different) secret_token:
          // Telegram cannot match, so every delivery is refused and the bot looks
          // dead even though getMe/setWebhook both succeed. Re-registering repairs
          // it; the startup reconciliation does this automatically.
          log.warn(provided
            ? '[Telegram] Webhook rejected: secret token header does not match'
            : '[Telegram] Webhook rejected: secret token header missing - the registered webhook carries no/another secret_token');
        }
        return respond(401, { ok: false, error: 'invalid_secret', secretProvided: Boolean(provided) }, 'warn');
      }
      safeCall(() => { if (typeof bot.recordSecretPassed === 'function') bot.recordSecretPassed(); });

      const result = await bot.handleUpdate(req.body);
      const action = result && result.action
        ? result.action
        : (result && result.handled ? 'handled' : 'no-action');
      return respond(200, { ok: true, handled: Boolean(result && result.handled), action });
    } catch (error) {
      // A processing failure is NOT a delivered update. Answering 200 here would
      // make Telegram drop the customer's message forever AND record no error at
      // all (a silently dead bot). 500 keeps the update queued, makes Telegram
      // retry it, and surfaces the failure in getWebhookInfo.last_error_message.
      const stats = safeCall(() => (bot.getStats ? bot.getStats() : {})) || {};
      const stage = stats.lastErrorStage || stats.lastStage || 'processing';
      if (log && typeof log.error === 'function') {
        log.error(`[Telegram] processing failed at ${stage}: ` +
          (error && error.message ? error.message : error) +
          ' (answering 500 so Telegram retries; check storage/webhook config)');
      }
      return respond(500, { ok: false, error: 'processing_failed', stage }, 'error');
    }
  };
}

module.exports = {
  TELEGRAM_API_BASE,
  TELEGRAM_MAX_MESSAGE_LENGTH,
  DIRECTION_CUSTOMER,
  DIRECTION_BOT,
  DIRECTION_AGENT,
  NOTIFICATION_STATUS,
  STORAGE_DEGRADED_TEXT,
  STORAGE_ERROR_CAUSES,
  classifyStorageError,
  USER_HELP_TEXT,
  FIRST_CONTACT_TEXT,
  CUSTOMER_GUIDE_TEXT,
  SUPPORT_AI_MAX_QUESTION_CHARS,
  ESCALATION_ACK,
  resolveDepositTutorialUrl,
  isDepositAnswer,
  ADMIN_HELP_TEXT,
  ADMIN_HELP_TEXT_PRIVATE,
  parseAdminIds,
  normalizeTelegramId,
  canonicalizeTelegramChatId,
  TELEGRAM_CHAT_ID_FORMAT,
  resolveNotifyTarget,
  NOTIFY_TARGET_ADMINS,
  NOTIFY_TARGET_GROUP,
  TELEGRAM_NOTIFY_TARGET_ENV,
  TELEGRAM_TOKEN_FORMAT,
  TELEGRAM_SECRET_FORMAT,
  TELEGRAM_SECRET_ALPHABET,
  stripSurroundingQuotes,
  normalizeTelegramToken,
  isValidTelegramToken,
  isValidTelegramWebhookSecret,
  generateTelegramWebhookSecret,
  describeTelegramWebhookSecret,
  findTelegramTokenKeyVariants,
  describeTelegramToken,
  resolveTelegramConfig,
  probeTelegramMethod,
  summarizeTelegramBot,
  summarizeTelegramWebhook,
  TELEGRAM_ALLOWED_UPDATES,
  planWebhookRegistration,
  timingSafeStringEqual,
  verifyTelegramWebhookSecret,
  isTelegramConfigured,
  truncateForTelegram,
  extractMessageText,
  telegramDisplayName,
  parseCommand,
  routeUpdate,
  createUpdateDeduper,
  createLimitedMap,
  buildForwardText,
  buildEscalationNotice,
  createTelegramTransport,
  createTelegramSupportBot,
  createTelegramWebhookHandler
};
