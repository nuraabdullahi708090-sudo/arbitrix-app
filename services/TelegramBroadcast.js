'use strict';

/**
 * Configuration, destination validation and send-side helpers for the Telegram
 * marketing publisher.
 *
 * DESIGN RULES
 *   1. NOTHING here sends anything by itself: it only describes WHERE a post may
 *      go and whether the outbound call is allowed to happen now.
 *   2. A destination is NEVER taken from the database row. It is resolved from
 *      `audience` + configuration at send time, so a malformed or tampered queue
 *      row cannot redirect a post to an arbitrary chat.
 *   3. A missing or malformed chat id disables that destination rather than
 *      falling back to "some chat". The worker treats "no destination" as a
 *      retryable configuration error and never sends.
 *
 * No secrets are read, returned or logged here.
 */

const { canonicalizeTelegramChatId } = require('./TelegramSupportService');
const { BRAND } = require('./brand');
const { normalizeLocale, DEFAULT_LOCALE } = require('./MarketingContent');

/** Telegram channels and supergroups always have a -100... id. */
const CHANNEL_ID_FORMAT = /^-100\d{6,}$/;

const AUDIENCES = Object.freeze(['group', 'channel', 'subscribers']);

function firstString(...values) {
  for (const value of values) {
    const s = String(value === null || value === undefined ? '' : value).trim();
    if (s) return s;
  }
  return '';
}

function boolFromEnv(value, fallback) {
  const s = String(value === null || value === undefined ? '' : value).trim().toLowerCase();
  if (!s) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function intFromEnv(value, fallback, min, max) {
  const n = Number.parseInt(String(value === null || value === undefined ? '' : value).trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/** Accept 'https://t.me/name', '@name' or 'name' and return the t.me URL. */
function telegramProfileUrl(raw) {
  const value = firstString(raw);
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) {
    // Only Telegram hosts are accepted, so a mistyped value cannot inject an
    // arbitrary link into an official-looking message.
    return /^https?:\/\/(t\.me|telegram\.me)\//i.test(value) ? value : '';
  }
  const handle = value.replace(/^@+/, '');
  if (!/^[A-Za-z0-9_]{3,64}$/.test(handle)) return '';
  return 'https://t.me/' + handle;
}

function httpUrl(raw) {
  const value = firstString(raw);
  if (!value) return '';
  return /^https?:\/\/[^\s]+$/i.test(value) ? value : '';
}

/**
 * Confirmed official destinations for the partner onboarding messages.
 * A configured value always wins; these are only the fallbacks used when the
 * environment leaves a value empty, so the approved welcome can never render a
 * missing or invented link.
 */
const OFFICIAL_LINKS = Object.freeze({
  registerUrl: BRAND.url('/?action=create-account'),
  howItWorksUrl: BRAND.url('/how-it-works'),
  supportUrl: 'https://t.me/ArbitrixSupportBot',
  // The two current payment partners. Official support above is NOT a partner.
  partnerSupportAlexUrl: 'https://t.me/AlexArbitrix',
  partnerSupportOliviaUrl: 'https://t.me/OliviaArbitrix'
});

/**
 * Classify a chat id that was supplied but could not be canonicalized.
 *
 * A @username (or a t.me link, or any non-numeric value) is a common paste: the
 * Bot API resolves it for getChat, but the publisher addresses destinations by
 * numeric id only, so such a value silently becomes "not configured". Keeping
 * the reason lets the worker log it and the readiness check explain it instead
 * of leaving an operator with a channel that quietly never publishes.
 */
function describeInvalidChatId(raw) {
  const value = firstString(raw);
  if (!value) return null;
  if (/^@/.test(value)) return 'username-not-supported';
  if (/^(https?:\/\/)?(t\.me|telegram\.me)\//i.test(value)) return 'username-not-supported';
  return 'malformed-chat-id';
}

/**
 * Resolve the whole marketing configuration from an env-shaped object.
 * Presence booleans only - never a token or a secret.
 */
function resolveMarketingConfig(env) {
  const e = env || {};
  const baseUrl = firstString(e.BASE_URL).replace(/\/+$/, '');
  const rawGroupId = firstString(e.TELEGRAM_MARKETING_CHAT_ID);
  const rawChannelId = firstString(e.TELEGRAM_ANNOUNCEMENT_CHAT_ID);
  // Group-only mode: the announcement channel is switched OFF by configuration.
  // The channel code, its templates and every stored row stay untouched, so
  // clearing this one variable reactivates the channel without a deploy.
  const groupOnly = boolFromEnv(e.TELEGRAM_MARKETING_GROUP_ONLY, false);
  const groupChatId = canonicalizeTelegramChatId(rawGroupId) || '';
  const rawChannelChatId = canonicalizeTelegramChatId(rawChannelId) || '';
  const groupChatIdInvalid = groupChatId ? null : describeInvalidChatId(rawGroupId);
  const channelChatIdInvalid = rawChannelChatId ? null : describeInvalidChatId(rawChannelId);
  // A channel is a different chat. If both variables hold the same id, the
  // operator almost certainly pasted the group twice, so the CHANNEL destination
  // is disabled (fail closed) instead of publishing announcement copy into the
  // partner group. The group keeps working.
  const channelConflictsWithGroup = Boolean(groupChatId) && rawChannelChatId === groupChatId;
  const registerUrl = httpUrl(e.TELEGRAM_MARKETING_REGISTER_URL) ||
    (baseUrl ? baseUrl + '/?action=create-account' : OFFICIAL_LINKS.registerUrl);
  return {
    enabled: boolFromEnv(e.TELEGRAM_MARKETING_ENABLED, false),
    dryRun: boolFromEnv(e.TELEGRAM_MARKETING_DRY_RUN, true),
    groupChatId,
    groupOnly,
    channelChatId: groupOnly || channelConflictsWithGroup ? '' : rawChannelChatId,
    channelConflictsWithGroup,
    // Set only when a value was supplied that is not a numeric chat id, so the
    // worker and the readiness check can say why the destination is empty.
    groupChatIdInvalid,
    channelChatIdInvalid: groupOnly ? null : channelChatIdInvalid,
    locale: normalizeLocale(e.TELEGRAM_MARKETING_LOCALE || DEFAULT_LOCALE),
    timezone: firstString(e.TELEGRAM_MARKETING_TIMEZONE) || 'UTC',
    tickMs: intFromEnv(e.TELEGRAM_MARKETING_TICK_MS, 60000, 15000, 900000),
    workerId: firstString(e.TELEGRAM_MARKETING_WORKER_ID) || 'marketing-worker',
    // Migration 043: how long a claim is owned before another worker may
    // recover it. Bounded 30..900s; the default is far longer than one send.
    leaseSeconds: intFromEnv(e.TELEGRAM_MARKETING_LEASE_SECONDS, 180, 30, 900),
    registerUrl,
    howItWorksUrl: httpUrl(e.TELEGRAM_MARKETING_HOW_IT_WORKS_URL) ||
      (baseUrl ? baseUrl + '/how-it-works' : OFFICIAL_LINKS.howItWorksUrl),
    announcementUrl: httpUrl(e.TELEGRAM_ANNOUNCEMENT_CHANNEL_URL) ||
      (firstString(e.TELEGRAM_ANNOUNCEMENT_CHANNEL_USERNAME)
        ? telegramProfileUrl(e.TELEGRAM_ANNOUNCEMENT_CHANNEL_USERNAME)
        : ''),
    supportUrl: telegramProfileUrl(e.TELEGRAM_SUPPORT_USERNAME) || OFFICIAL_LINKS.supportUrl,
    partnerSupportAlexUrl: telegramProfileUrl(e.TELEGRAM_PARTNER_SUPPORT_USERNAME) ||
      OFFICIAL_LINKS.partnerSupportAlexUrl,
    partnerSupportOliviaUrl: telegramProfileUrl(e.TELEGRAM_PARTNER_SUPPORT_USERNAME_2) ||
      OFFICIAL_LINKS.partnerSupportOliviaUrl,
    // Kept as the primary partner for callers that still treat it as one value
    // (stored posts and the readiness summary); the renderers use both above.
    partnerSupportUrl: telegramProfileUrl(e.TELEGRAM_PARTNER_SUPPORT_USERNAME) ||
      OFFICIAL_LINKS.partnerSupportAlexUrl,
    baseUrl
  };
}

/** Safe, secret-free summary for logs and the admin status route. */
function describeMarketingConfig(config) {
  const c = config || {};
  return {
    enabled: Boolean(c.enabled),
    dryRun: Boolean(c.dryRun),
    groupOnly: Boolean(c.groupOnly),
    groupConfigured: Boolean(c.groupChatId),
    channelConfigured: Boolean(c.channelChatId),
    // Both variables holding the same id: the channel is disabled on purpose.
    channelConflictsWithGroup: Boolean(c.channelConflictsWithGroup),
    // 'username-not-supported' / 'malformed-chat-id' when a value was supplied
    // that the publisher cannot address, otherwise null.
    groupChatIdInvalid: c.groupChatIdInvalid || null,
    channelChatIdInvalid: c.channelChatIdInvalid || null,
    locale: normalizeLocale(c.locale),
    timezone: c.timezone || 'UTC',
    registerUrlConfigured: Boolean(c.registerUrl),
    howItWorksUrlConfigured: Boolean(c.howItWorksUrl),
    announcementUrlConfigured: Boolean(c.announcementUrl),
    supportUrlConfigured: Boolean(c.supportUrl),
    partnerSupportUrlConfigured: Boolean(c.partnerSupportAlexUrl),
    partnerSupportOliviaUrlConfigured: Boolean(c.partnerSupportOliviaUrl)
  };
}

/**
 * Validate a destination chat id against configuration.
 * Returns { ok, chatId, reason }.
 */
function validateDestination(chatId, config) {
  const id = String(chatId === null || chatId === undefined ? '' : chatId).trim();
  if (!id) return { ok: false, chatId: '', reason: 'missing-chat-id' };
  if (!CHANNEL_ID_FORMAT.test(id)) return { ok: false, chatId: id, reason: 'malformed-chat-id' };
  const allowed = [config && config.groupChatId, config && config.channelChatId]
    .filter(Boolean)
    .map(String);
  if (!allowed.length) return { ok: false, chatId: id, reason: 'no-destination-configured' };
  if (!allowed.includes(id)) return { ok: false, chatId: id, reason: 'chat-not-configured' };
  return { ok: true, chatId: id, reason: null };
}

/** Resolve the configured chat for an audience. Never trusts a stored chat_id. */
function chatIdForAudience(audience, config) {
  const a = AUDIENCES.includes(audience) ? audience : 'group';
  if (a === 'channel') return { audience: a, chatId: (config && config.channelChatId) || '', reason: 'announcement-channel-not-configured' };
  if (a === 'subscribers') return { audience: a, chatId: '', reason: null };
  return { audience: a, chatId: (config && config.groupChatId) || '', reason: 'marketing-group-not-configured' };
}

/**
 * Diagnose the queue against the configured destinations.
 *
 * Returns stable CODES, not prose, so the admin API, the operator console and a
 * browser can present the same fact in their own wording. A configured
 * destination with no upcoming post is a WARNING, not an error: that is exactly
 * the state that left the announcement channel silent for weeks while every
 * other signal (enabled, paused=false, heartbeat healthy) said OK.
 */
function describeQueueHealth(options) {
  const opts = options || {};
  const upcoming = opts.upcoming || {};
  const warnings = [];
  // Group-only mode is a deliberate configuration, not a fault: no channel
  // warning of any kind, and an empty channel queue is exactly what is wanted.
  if (opts.groupOnly) {
    // channel intentionally inactive
  } else if (!opts.channelConfigured) warnings.push('channel-not-configured');
  else if (!(Number(upcoming.channel) > 0)) warnings.push('channel-configured-no-upcoming-posts');
  if (opts.groupConfigured && !(Number(upcoming.group) > 0)) {
    warnings.push('group-configured-no-upcoming-posts');
  }
  return { level: warnings.length ? 'warn' : 'ok', warnings };
}

/**
 * How long a worker may go without writing a heartbeat before an operator should
 * treat it as dead. Three default tick intervals (60s), so one slow tick or one
 * deploy bounce does not raise a false alarm.
 */
const WORKER_HEARTBEAT_STALE_MS = 180000;

/**
 * Evaluate worker liveness from the control row.
 *
 * Returns counts and timestamps only - no chat id, no token, no message text.
 * A missing heartbeat is reported as unhealthy rather than guessed at.
 *
 * @param {object} control telegram_marketing_control row (snake_case columns)
 * @param {{now?:number, staleMs?:number}} options
 */
function workerHealth(control, options) {
  const opts = options || {};
  const staleMs = Number.isFinite(Number(opts.staleMs)) && Number(opts.staleMs) > 0
    ? Number(opts.staleMs)
    : WORKER_HEARTBEAT_STALE_MS;
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const raw = control && control.worker_heartbeat_at ? String(control.worker_heartbeat_at) : '';
  const at = raw ? Date.parse(raw) : NaN;
  if (!raw || !Number.isFinite(at)) {
    return {
      heartbeatAt: null,
      ageMs: null,
      staleAfterMs: staleMs,
      healthy: false,
      workerId: (control && control.worker_id) || null,
      version: (control && control.worker_version) || null,
      note: 'no heartbeat recorded - the worker has never run or cannot reach the database'
    };
  }
  const ageMs = Math.max(now - at, 0);
  return {
    heartbeatAt: new Date(at).toISOString(),
    ageMs,
    staleAfterMs: staleMs,
    healthy: ageMs <= staleMs,
    workerId: (control && control.worker_id) || null,
    version: (control && control.worker_version) || null,
    note: ageMs <= staleMs ? null : 'heartbeat is older than the stale window'
  };
}

/**
 * Per-chat rate limiter. Telegram's documented ceiling for one group is about
 * 20 messages per minute; the default here is deliberately lower so ordinary
 * support traffic is never crowded out.
 */
function createRateLimiter(options) {
  const opts = options || {};
  const maxPerMinute = Math.min(Math.max(Number(opts.maxPerMinute) || 15, 1), 20);
  const windowMs = Number(opts.windowMs) || 60000;
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const buckets = new Map();

  return {
    maxPerMinute,
    take(chatId) {
      const key = String(chatId);
      const now = clock();
      const recent = (buckets.get(key) || []).filter((t) => now - t < windowMs);
      if (recent.length >= maxPerMinute) {
        const waitMs = windowMs - (now - recent[0]);
        buckets.set(key, recent);
        return { ok: false, waitMs: Math.max(waitMs, 1000) };
      }
      recent.push(now);
      buckets.set(key, recent);
      return { ok: true, waitMs: 0 };
    },
    reset(chatId) {
      if (chatId === undefined) buckets.clear();
      else buckets.delete(String(chatId));
    }
  };
}

/** Exponential backoff with a ceiling, in milliseconds. */
function backoffMs(attempt, options) {
  const opts = options || {};
  const baseMs = Number(opts.baseMs) || 60000;
  const maxMs = Number(opts.maxMs) || 3600000;
  const n = Math.min(Math.max(Number(attempt) || 1, 1), 10);
  return Math.min(baseMs * Math.pow(2, n - 1), maxMs);
}

/** True when the error is a Telegram 429 and carries a retry_after hint. */
function retryAfterMs(error) {
  if (!error) return 0;
  const direct = Number(error.retryAfter || (error.parameters && error.parameters.retry_after));
  if (Number.isFinite(direct) && direct > 0) return direct * 1000;
  const match = /retry[_\s-]?after["'\s:=]*(\d+)/i.exec(String(error.message || ''));
  if (match) return Number(match[1]) * 1000;
  return 0;
}

module.exports = {
  OFFICIAL_LINKS,
  CHANNEL_ID_FORMAT,
  WORKER_HEARTBEAT_STALE_MS,
  AUDIENCES,
  resolveMarketingConfig,
  describeMarketingConfig,
  describeQueueHealth,
  workerHealth,
  validateDestination,
  chatIdForAudience,
  createRateLimiter,
  backoffMs,
  retryAfterMs,
  telegramProfileUrl,
  httpUrl
};
