'use strict';

/**
 * Manual Vietnamese <-> English translation panel (HTTP surface).
 *
 * WHAT THIS IS
 *   A two-box utility for a human operator: paste a Vietnamese message from a
 *   prospect, read the English; write the English reply, copy the Vietnamese.
 *   Nothing here sends a message, answers a conversation or talks to Messenger.
 *   The operator copies the result and pastes it by hand.
 *
 * IT REUSES, IT DOES NOT REBUILD
 *   The engine is services/support/SupportTranslator.js (the same one the
 *   Telegram support bot uses), so prompts, the DeepSeek adapter, timeout,
 *   error scrubbing and the fidelity checks are the production ones.
 *
 * ACCESS
 *   Admin only: authMiddleware (a real session JWT) AND adminMiddleware (the
 *   CURRENT database admin flag, cached 60 s). A signed-in customer gets 403.
 *   The route never reads an actor id from the request body.
 *
 * SECRETS
 *   The DeepSeek key is read from the server environment only. It is never put
 *   into a response, a log line or the page. Responses carry the translation and
 *   nothing about the provider configuration.
 *
 * FIDELITY
 *   Both directions are checked for values that must survive unchanged
 *   (numbers, amounts, percentages, URLs, emoji) using the shared fidelity
 *   extractor. English -> Vietnamese is customer-facing, so a changed value, a
 *   dropped emoji or an untranslated English sentence is REFUSED, not handed
 *   over.
 *   Vietnamese -> English is a reading aid, so the text is returned with an
 *   explicit warning listing what changed. Neither direction is ever silently
 *   altered, and the operator's wording is never rewritten on the model's
 *   initiative.
 */

const {
  createSupportTranslator,
  resolveTranslationConfig
} = require('./support/SupportTranslator');
const SupportGuidelines = require('./support/SupportGuidelines');
const { protectedTokenDiff, MAX_MESSAGE_CHARS } = require('./support/TranslationValueGuard');

const ROUTE = '/api/admin/support/translate';
const STATUS_ROUTE = '/api/admin/support/translate/status';
const PAGE_ROUTE = '/admin/translate';
const PAGE_FILE = 'translate.html';

/** Hard cap on the pasted message. Also the translator's own per-call cap. */
const MAX_INPUT_CHARS = MAX_MESSAGE_CHARS;

/** Per-admin throttle: protects the DeepSeek balance from a stuck key/loop. */
const RATE_LIMIT_MAX = 40;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_KEYS = 200;

const DIRECTIONS = Object.freeze({
  'vi-en': Object.freeze({ from: 'vi', to: 'en' }),
  'en-vi': Object.freeze({ from: 'en', to: 'vi' })
});

/**
 * Sliding-window limiter keyed by admin user id. Pruning keeps the map bounded:
 * only administrators reach this code, so the entry count is small anyway.
 */
function createRateLimiter(options) {
  const max = Number(options && options.max) || RATE_LIMIT_MAX;
  const windowMs = Number(options && options.windowMs) || RATE_LIMIT_WINDOW_MS;
  const hits = new Map();
  return function check(userId) {
    const key = String(userId === null || userId === undefined ? 'unknown' : userId);
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((at) => now - at < windowMs);
    if (recent.length >= max) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000)) };
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > RATE_LIMIT_MAX_KEYS) {
      hits.forEach((times, entry) => {
        const alive = times.filter((at) => now - at < windowMs);
        if (alive.length === 0) hits.delete(entry);
        else hits.set(entry, alive);
      });
    }
    return { allowed: true };
  };
}

/**
 * Build a translator for this panel.
 *
 * 1. The shared instance is used when it is already usable, so there is one
 *    configuration and one provider in the process.
 * 2. When it is not (no SUPPORT_TRANSLATION_PROVIDER, or the operator switched
 *    the bot's translation layer off) but DEEPSEEK_API_KEY is configured, this
 *    panel gets its own instance pointed at DeepSeek - the engine and the
 *    credential are the existing ones, nothing new is introduced.
 * 3. Otherwise there is no translator and the route answers 503.
 */
function resolvePanelTranslator(options) {
  const opts = options || {};
  const env = opts.env || {};
  const shared = opts.sharedTranslator || null;

  try {
    if (shared && shared.isAvailable()) return shared;
  } catch (error) {
    // A broken shared translator is not fatal: fall through to the fallback.
  }

  const factory = typeof opts.translatorFactory === 'function'
    ? opts.translatorFactory
    : (config) => createSupportTranslator({
      config,
      logger: opts.logger,
      fetchImpl: opts.fetchImpl
    });

  try {
    const base = resolveTranslationConfig(env);
    const deepseekKey = String(env.DEEPSEEK_API_KEY || '').trim();
    const usable = base.enabled === true && base.provider !== 'off' && Boolean(base.apiKey);
    if (!usable && !deepseekKey) return null;
    const config = usable ? base : Object.assign({}, base, {
      enabled: true,
      provider: 'deepseek',
      providerSource: 'translate-panel',
      apiKey: deepseekKey,
      model: base.model || 'deepseek-chat'
    });
    // The panel accepts a little more text than a chat message; the cap still
    // bounds provider cost per call.
    const panel = factory(Object.assign({}, config, { maxChars: MAX_INPUT_CHARS }));
    return panel && panel.isAvailable() ? panel : null;
  } catch (error) {
    return null;
  }
}

const MESSAGES = Object.freeze({
  'invalid-direction': 'Choose a translation direction: Vietnamese to English, or English to Vietnamese.',
  'empty-text': 'Paste the message you want translated.',
  'too-long': 'That message is too long. Paste up to ' + MAX_INPUT_CHARS + ' characters and try again.',
  'not-configured': 'Translation is not configured on this server (no DeepSeek credential).',
  'rate-limited': 'Too many translations in a short time. Wait a moment and try again.',
  'provider-error': 'The translation service could not be reached. Try again in a moment.',
  'no-answer': 'The translation service did not return a translation. Try again, or shorten the message.',
  'echo': 'The translation came back unchanged. Try again, or shorten the message.',
  'unsafe': 'The result was withheld by the safety check. Reword your message and try again.',
  'wrong-language': 'The translation did not come back in the requested language. Try again.',
  'partially-translated': 'Part of the message stayed in English, so the result was withheld. Try again.',
  'fidelity': 'The translation changed a number, amount, percentage or link, so the result was withheld. Try again.',
  'error': 'Translation failed. Try again.'
});

const STATUS_FOR_REASON = Object.freeze({
  'invalid-direction': 400,
  'empty-text': 400,
  'too-long': 413,
  'not-configured': 503,
  'rate-limited': 429,
  'provider-error': 502,
  'no-answer': 502,
  'echo': 422,
  'unsafe': 422,
  'wrong-language': 422,
  'partially-translated': 422,
  'fidelity': 422
});

function registerSupportTranslateRoutes(app, deps) {
  const options = deps || {};
  const authMiddleware = options.authMiddleware;
  const adminMiddleware = options.adminMiddleware;
  const logger = options.logger || console;
  if (typeof authMiddleware !== 'function' || typeof adminMiddleware !== 'function') {
    throw new Error('registerSupportTranslateRoutes: authMiddleware and adminMiddleware are required');
  }

  let cached = null;
  let resolved = false;
  function translatorNow() {
    if (resolved) return cached;
    resolved = true;
    cached = resolvePanelTranslator(options);
    try {
      const describe = cached && typeof cached.describe === 'function' ? cached.describe() : null;
      logger.log('[translate-panel] ' + (cached ? 'enabled (provider=' + describe.provider + ')' : 'unavailable (no usable translator)'));
    } catch (error) {
      // Logging must never break wiring.
    }
    return cached;
  }

  const limiter = createRateLimiter(options.rateLimit);
  const guards = [authMiddleware, adminMiddleware];

  app.get(STATUS_ROUTE, guards, function (req, res) {
    res.json({ ok: true, available: Boolean(translatorNow()), maxChars: MAX_INPUT_CHARS });
  });

  app.post(ROUTE, guards, async function (req, res) {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const direction = String(body.direction || '').trim();
      const text = typeof body.text === 'string' ? body.text.trim() : '';

      if (!Object.prototype.hasOwnProperty.call(DIRECTIONS, direction)) {
        return res.status(400).json({ ok: false, error: 'invalid-direction', message: MESSAGES['invalid-direction'] });
      }
      if (!text) {
        return res.status(400).json({ ok: false, error: 'empty-text', message: MESSAGES['empty-text'] });
      }
      if (text.length > MAX_INPUT_CHARS) {
        return res.status(413).json({
          ok: false,
          error: 'too-long',
          message: MESSAGES['too-long'],
          maxChars: MAX_INPUT_CHARS
        });
      }

      const translator = translatorNow();
      if (!translator) {
        return res.status(503).json({ ok: false, error: 'not-configured', message: MESSAGES['not-configured'] });
      }

      const limit = limiter(req.user && req.user.id);
      if (!limit.allowed) {
        res.set('Retry-After', String(limit.retryAfter));
        return res.status(429).json({
          ok: false,
          error: 'rate-limited',
          message: MESSAGES['rate-limited'],
          retryAfter: limit.retryAfter
        });
      }

      const pair = DIRECTIONS[direction];
      // The customer-answer safety denylist is deliberately NOT applied here: the
      // operator wrote the English text and the Vietnamese is a faithful rendering
      // of it, so policing the wording would block ordinary replies (the Vietnamese
      // denylist, for example, treats "đã được xác nhận" - "is confirmed" - as a
      // payment claim). What IS enforced, in both directions, is that the meaning
      // was not altered: values are compared below, and the customer-facing
      // direction additionally fails closed on any untranslated English.
      const result = await translator.translate(text, pair.from, pair.to, { validate: false });

      if (!result || result.ok !== true) {
        const reason = (result && result.reason) || 'error';
        const status = STATUS_FOR_REASON[reason] || 502;
        const payload = {
          ok: false,
          error: reason,
          message: MESSAGES[reason] || MESSAGES.error
        };
        if (Array.isArray(result && result.violations) && result.violations.length) {
          payload.violations = result.violations.slice(0, 20);
        }
        if (reason === 'rate-limited') res.set('Retry-After', '60');
        return res.status(status).json(payload);
      }

      const diff = protectedTokenDiff(text, result.text);
      const warning = diff.missingEmoji.length
        ? { code: 'values-changed', values: [], emoji: diff.missingEmoji.slice(0, 20) }
        : null;

      if (pair.to === 'vi') {
        // Customer-facing text: a changed amount or link, a dropped emoji, or a
        // sentence the model left in English is withheld rather than handed over.
        const violations = diff.changed
          .concat(diff.missingEmoji.map((emoji) => 'missing-emoji:' + emoji))
          .slice(0, 20);
        if (violations.length) {
          return res.status(422).json({
            ok: false,
            error: 'fidelity',
            message: MESSAGES.fidelity,
            violations
          });
        }
        const residual = SupportGuidelines.findResidualEnglish(text, result.text, 'vi');
        if (residual) {
          return res.status(422).json({
            ok: false,
            error: 'partially-translated',
            message: MESSAGES['partially-translated'],
            violations: ['untranslated:' + residual]
          });
        }
      }

      return res.json({
        ok: true,
        direction,
        translation: result.text,
        warning: diff.changed.length
          ? { code: 'values-changed', values: diff.changed.slice(0, 20), emoji: warning ? warning.emoji : [] }
          : warning
      });
    } catch (error) {
      // A translator failure is a result, not an exception, so reaching here
      // means a bug or a broken collaborator. Log a fixed code: the request text
      // and the provider message are NOT logged.
      try {
        logger.warn('[translate-panel] request failed (' + ((error && error.name) || 'Error') + ')');
      } catch (logFailure) { /* never break the response */ }
      return res.status(500).json({ ok: false, error: 'error', message: MESSAGES.error });
    }
  });

  return { ROUTE, STATUS_ROUTE, PAGE_ROUTE, PAGE_FILE };
}

module.exports = {
  registerSupportTranslateRoutes,
  resolvePanelTranslator,
  protectedTokenDiff,
  createRateLimiter,
  MAX_INPUT_CHARS,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  ROUTE,
  STATUS_ROUTE,
  PAGE_ROUTE,
  PAGE_FILE,
  DIRECTIONS,
  MESSAGES
};
