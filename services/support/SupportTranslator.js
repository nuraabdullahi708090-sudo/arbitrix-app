'use strict';

/**
 * SupportTranslator - the translation layer for multilingual Telegram support.
 *
 * WHAT IT IS FOR
 *   1. customer message -> English, so an ENGLISH-speaking operator can read a
 *      Portuguese/Arabic message in the admin notification;
 *   2. English operator reply -> the customer's language, so the same operator
 *      can answer a Portuguese/Arabic customer without translating by hand.
 *
 * SEPARATE FROM THE ANSWERING LAYER
 * Translation is its OWN gate (`SUPPORT_TRANSLATION_ENABLED`). It deliberately
 * does not depend on `AI_SUPPORT_ENABLED`, because the operator workflow must
 * keep working when automated AI answering is switched off.
 *
 * IT NEVER INVENTS
 *   - The prompt forbids adding, removing, softening or strengthening anything,
 *     and requires numbers/amounts/dates/tickers/commands to be copied exactly.
 *   - NO_ANSWER from the model is treated as "translation unavailable", never as
 *     content to pass on.
 *   - A translation that merely echoes the input is rejected (the model refused
 *     or answered in the source language), again as "unavailable".
 *   - Customer-facing output is validated by SupportGuidelines before it is
 *     returned, with the target language's supplementary denylist. A rejection
 *     is reported as `unsafe:<violations>` so the caller can fall back instead of
 *     silently sending unvalidated text.
 *   - FIDELITY: a customer-facing translation must carry every number, amount,
 *     percentage and URL of the source across UNCHANGED. A mismatch is reported as
 *     `fidelity:<violations>` and the caller falls back, so a translation can never
 *     quietly alter a minimum deposit, a withdrawal rule or a link.
 *   - LANGUAGE: Arabic output must be Arabic script and Simplified Chinese output
 *     must contain Han characters (both deterministic). For es / fr / zh a long
 *     verbatim English run in the OUTPUT is reported as `partially-translated`, so a
 *     half-translated answer is never presented as a complete one. pt / ar keep
 *     their previous checks exactly.
 *
 * SAFETY LIMITATION (see the delivery report)
 *   The multilingual denylist is a SUPPLEMENT to the English checks, not a
 *   parity replacement, and it fails CLOSED. It is not a substitute for a
 *   human/translation review before enabling external providers for pt/ar.
 *
 * NEVER THROWS: every failure is an `{ ok: false, reason }` result, so a
 * translation failure can never break the customer's reply or an operator's
 * message. The API key is never logged or returned.
 */

const SupportGuidelines = require('./SupportGuidelines');
const { createProvider, DEFAULT_TIMEOUT_MS } = require('./providers');

const TRANSLATION_ENABLED_ENV = 'SUPPORT_TRANSLATION_ENABLED';
const TRANSLATION_PROVIDER_ENV = 'SUPPORT_TRANSLATION_PROVIDER';
const TRANSLATION_MODEL_ENV = 'SUPPORT_TRANSLATION_MODEL';
const TRANSLATION_BASE_URL_ENV = 'SUPPORT_TRANSLATION_BASE_URL';
const DEFAULT_MAX_TRANSLATION_CHARS = 1500;

/** Languages this layer will translate between (English is the pivot). */
const TRANSLATABLE_LANGUAGES = Object.freeze(['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi']);

/** Providers that can actually translate. `knowledge` is offline, so never. */
const TRANSLATABLE_PROVIDERS = Object.freeze(['openai', 'anthropic', 'deepseek']);
const OFF_VALUES = Object.freeze(['off', 'none', 'disabled', 'false', 'knowledge']);

function baseLanguage(language) {
  return SupportGuidelines.baseLanguage(language);
}

function isTranslatable(language) {
  return TRANSLATABLE_LANGUAGES.indexOf(baseLanguage(language)) !== -1;
}

/**
 * Read translation configuration from an env-shaped object.
 *
 * Default ENABLED, but that alone does nothing: an HTTP provider also needs an
 * API key, so with no credential configured the layer reports itself
 * unavailable and every caller falls back safely. Setting
 * SUPPORT_TRANSLATION_ENABLED=false disables it explicitly even when a key
 * exists (the data-flow switch: see the privacy note in the delivery report).
 */
function normalizeProvider(value) {
  return String(value === null || value === undefined ? '' : value).trim().toLowerCase();
}

/**
 * Resolve the TRANSLATION provider independently of the ANSWER provider.
 *
 * `AI_SUPPORT_PROVIDER` keeps generating answers (the offline `knowledge`
 * provider is the normal choice). `SUPPORT_TRANSLATION_PROVIDER` names a
 * DIFFERENT, HTTP-capable provider used only to translate an already-approved
 * answer. Three cases, in order:
 *
 *  1. explicit value -> that provider, or `off` (an unknown name is never
 *     guessed at: a typo must not silently enable a provider);
 *  2. unset -> inherit `AI_SUPPORT_PROVIDER` when it can translate, else `off`
 *     (backwards compatible: a deployment that already answers with deepseek
 *     keeps translating with deepseek and needs no new variable);
 *  3. `off`/`none`/`disabled`/`false`/`knowledge` -> explicitly off.
 *
 * Credentials are never duplicated: the provider's own key variable is used,
 * and `AI_SUPPORT_API_KEY` is only consulted when the translation provider is
 * the SAME provider the answer layer uses (so a key is never sent to a
 * different vendor).
 */
function resolveTranslationConfig(env) {
  const e = env || {};
  const answerProvider = normalizeProvider(e.AI_SUPPORT_PROVIDER) || 'knowledge';
  const requestedProvider = normalizeProvider(e[TRANSLATION_PROVIDER_ENV]);

  let provider;
  let providerSource;
  if (!requestedProvider) {
    provider = TRANSLATABLE_PROVIDERS.indexOf(answerProvider) !== -1 ? answerProvider : 'off';
    providerSource = 'inherited';
  } else if (OFF_VALUES.indexOf(requestedProvider) !== -1) {
    provider = 'off';
    providerSource = 'explicit';
  } else if (TRANSLATABLE_PROVIDERS.indexOf(requestedProvider) !== -1) {
    provider = requestedProvider;
    providerSource = 'explicit';
  } else {
    provider = 'off';
    providerSource = 'unknown';
  }

  const sameAsAnswerProvider = provider !== 'off' && provider === answerProvider;
  const providerKeyEnv = provider === 'openai' ? 'OPENAI_API_KEY'
    : provider === 'anthropic' ? 'ANTHROPIC_API_KEY'
    : provider === 'deepseek' ? 'DEEPSEEK_API_KEY'
    : null;
  const apiKey = provider === 'off' ? null : String(
    (providerKeyEnv ? e[providerKeyEnv] : '') ||
    (sameAsAnswerProvider ? e.AI_SUPPORT_API_KEY : '') || ''
  ).trim() || null;
  const maxCharsRaw = Number(e.SUPPORT_TRANSLATION_MAX_CHARS);
  const timeoutRaw = Number(e.AI_SUPPORT_TIMEOUT_MS);
  const enabledByOperator = String(e[TRANSLATION_ENABLED_ENV] || 'true').trim().toLowerCase() === 'true';

  return {
    // `enabled` answers "can this layer translate at all", so an explicit off
    // provider disables it even when the operator switch is on.
    enabled: enabledByOperator && provider !== 'off',
    enabledByOperator,
    provider,
    providerSource,
    requestedProvider: requestedProvider || null,
    answerProvider,
    model: String(e[TRANSLATION_MODEL_ENV] || (sameAsAnswerProvider ? e.AI_SUPPORT_MODEL : '') || '').trim() || null,
    apiKey,
    baseUrl: String(
      e[TRANSLATION_BASE_URL_ENV] || (sameAsAnswerProvider ? e.AI_SUPPORT_BASE_URL : '') || ''
    ).trim() || null,
    timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_TIMEOUT_MS,
    maxChars: Number.isFinite(maxCharsRaw) && maxCharsRaw > 0 ? maxCharsRaw : DEFAULT_MAX_TRANSLATION_CHARS
  };
}

/** Secret-free description (never the key value, never the endpoint). */
function describeTranslationConfig(config) {
  const cfg = config || {};
  return {
    enabled: cfg.enabled === true,
    provider: cfg.provider || 'off',
    providerSource: cfg.providerSource || null,
    answerProvider: cfg.answerProvider || null,
    model: cfg.model || null,
    hasApiKey: Boolean(cfg.apiKey),
    maxChars: cfg.maxChars,
    languages: TRANSLATABLE_LANGUAGES.slice(),
    // Which languages are verified, and how. Observability only: an operator can
    // see that es / fr / zh are guarded by the residual-English check rather than
    // by a script check.
    languageChecks: {
      script: SupportGuidelines.SCRIPT_CHECKED_LANGUAGES.slice(),
      residualEnglish: SupportGuidelines.RESIDUAL_CHECK_LANGUAGES.slice()
    }
  };
}

// Provider errors are UNTRUSTED. A provider may echo the request - or part of it -
// in its error message, which would put the customer's text, and possibly a
// credential, into the application log. Nothing below logs a raw provider message:
// the name is reduced to a safe identifier and the message is passed through the
// EXISTING redactSecrets() and capped. Reused rather than reimplemented, so one
// rule set decides what counts as a secret everywhere.
const MAX_ERROR_DETAIL = 200;
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,40}$/;
// A provider that echoes the request usually echoes a whole phrase, not one word.
// Any run of this length that also appears in the request is removed, so an echoed
// message cannot survive in the log even when it contains no credential shape.
const MIN_ECHO_RUN = 16;

/** Remove any run of `detail` that also occurs in the request we sent. */
function scrubEcho(detail, sourceText) {
  const source = String(sourceText === null || sourceText === undefined ? '' : sourceText)
    .replace(/\s+/g, ' ')
    .trim();
  if (!source || detail.length < MIN_ECHO_RUN) return detail;
  let out = '';
  let index = 0;
  while (index < detail.length) {
    let run = 0;
    if (source.indexOf(detail.substr(index, MIN_ECHO_RUN)) !== -1) {
      run = MIN_ECHO_RUN;
      while (index + run < detail.length && source.indexOf(detail.substr(index, run + 1)) !== -1) {
        run += 1;
      }
    }
    if (run >= MIN_ECHO_RUN) {
      out += '[redacted]';
      index += run;
    } else {
      out += detail[index];
      index += 1;
    }
  }
  return out;
}

/**
 * Log-safe description of an error. Total: it can never throw.
 * `sourceText` is the text we sent, so an echoed request is removed as well.
 */
function describeError(error, sourceText) {
  try {
    const rawName = error && typeof error.name === 'string' ? error.name : '';
    const name = SAFE_ERROR_NAME.test(rawName) ? rawName : 'Error';
    const rawMessage = error && error.message !== undefined && error.message !== null
      ? error.message
      : (typeof error === 'string' ? error : '');
    let detail = '';
    try {
      detail = String(SupportGuidelines.redactSecrets(String(rawMessage)) || '');
    } catch (redactionError) {
      detail = '';
    }
    detail = detail.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_DETAIL);
    try {
      detail = scrubEcho(detail, sourceText);
    } catch (echoFailure) {
      detail = '[unavailable]';
    }
    return detail ? name + ': ' + detail : name;
  } catch (describeFailure) {
    return 'Error';
  }
}

function createSupportTranslator(options = {}) {
  const config = options.config || resolveTranslationConfig(options.env || process.env || {});
  const logger = options.logger || null;
  // Logging must never change translation behaviour: a logger that throws must not
  // turn a soft fallback ("provider-error") into an exception the caller has to
  // handle, so every call is contained here rather than at each call site.
  const warn = (message) => {
    try {
      if (!logger) return;
      const text = '[SupportTranslator] ' + String(message);
      if (typeof logger.warn === 'function') logger.warn(text);
      else if (typeof logger.log === 'function') logger.log(text);
    } catch (logFailure) {
      // A broken logger is not a translation failure.
    }
  };

  // One transport per direction, built lazily. `buildPrompt` is what makes this
  // reuse the existing provider machinery (auth, timeout, abort, error scrubbing)
  // without inheriting the "answer from the approved knowledge" prompt.
  const byDirection = new Map();
  const providerFactory = typeof options.providerFactory === 'function'
    ? options.providerFactory
    : (from, to) => (config.provider === 'off' ? null : createProvider(config.provider, {
      apiKey: config.apiKey,
      model: config.model,
      timeoutMs: config.timeoutMs,
      baseUrl: config.baseUrl,
      fetchImpl: options.fetchImpl,
      buildPrompt: (text) => SupportGuidelines.buildTranslationPrompt(from, to, text)
    }));

  function providerFor(from, to) {
    const key = from + '->' + to;
    if (!byDirection.has(key)) byDirection.set(key, providerFactory(from, to));
    return byDirection.get(key);
  }

  /**
   * True only when a translation can actually be attempted: an HTTP-capable
   * provider WITH a credential. The offline `knowledge` provider can never
   * translate, so it is explicitly excluded.
   */
  function isAvailable() {
    if (config.enabled !== true || config.provider === 'off') return false;
    try {
      const provider = providerFor('en', 'pt');
      return Boolean(provider && provider.kind === 'http' && provider.available === true);
    } catch (error) {
      warn('provider could not be constructed: ' + describeError(error, ''));
      return false;
    }
  }

  /**
   * Translate `text` from one supported language to another.
   *
   * @returns {Promise<{ok:boolean, text:string, reason:string|null,
   *                    violations?:string[]}>} never throws.
   */
  async function translate(text, from, to, { validate = false } = {}) {
    const source = String(text === null || text === undefined ? '' : text).trim();
    const fromCode = baseLanguage(from);
    const toCode = baseLanguage(to);

    if (!source) return { ok: false, text: '', reason: 'empty' };
    if (fromCode === toCode) return { ok: true, text: source, reason: 'same-language' };
    if (!isTranslatable(fromCode) || !isTranslatable(toCode)) {
      return { ok: false, text: '', reason: 'unsupported-language' };
    }
    // English is the pivot: both supported directions involve it.
    if (fromCode !== 'en' && toCode !== 'en') {
      return { ok: false, text: '', reason: 'unsupported-direction' };
    }
    if (!isAvailable()) return { ok: false, text: '', reason: 'unavailable' };
    // A message that is too long is NOT truncated: a partial translation of a
    // support message is worse than none, so the caller shows the original.
    if (source.length > config.maxChars) return { ok: false, text: '', reason: 'too-long' };

    let output = null;
    let noAnswerReason = '';
    try {
      const generated = await providerFor(fromCode, toCode).generate({
        question: source,
        hits: [],
        instructions: SupportGuidelines.TRANSLATION_INSTRUCTIONS
      });
      output = generated && typeof generated.text === 'string' ? generated.text.trim() : null;
      if (generated && typeof generated.noAnswerReason === 'string') noAnswerReason = generated.noAnswerReason;
    } catch (error) {
      // Never surfaced to a customer. The provider's message is UNTRUSTED (it can
      // echo the request), so only a sanitised name and a redacted, length-capped
      // detail are logged - never the raw text.
      warn('translation failed: ' + describeError(error, source));
      return { ok: false, text: '', reason: 'provider-error' };
    }

    if (!output) {
      // Fixed sub-code only: `declined` (the model said NO_ANSWER), `empty`
      // (nothing usable in the response) or `reasoning-only` (the text was in the
      // reasoning channel, which must never reach a customer). The caller-facing
      // reason stays 'no-answer' so every existing message is unchanged.
      const code = /^[a-z][a-z-]{0,19}$/.test(noAnswerReason) ? noAnswerReason : 'unknown';
      warn('translation produced no usable answer (' + code + ')');
      return { ok: false, text: '', reason: 'no-answer' };
    }
    if (output === source) return { ok: false, text: '', reason: 'echo' };
    if (output.length > config.maxChars * 2) return { ok: false, text: '', reason: 'too-long-output' };

    if (validate) {
      const violations = SupportGuidelines.assertSafeAnswer(output, { language: toCode });
      if (violations.length > 0) {
        warn('translated text withheld by the safety check: ' + violations.join(', '));
        return { ok: false, text: '', reason: 'unsafe', violations };
      }
      if (!SupportGuidelines.hasExpectedScript(output, toCode)) {
        warn('translated text withheld: it is not in the requested language (' + toCode + ')');
        return { ok: false, text: '', reason: 'wrong-language' };
      }
      // FIDELITY. The approved English source is the source of truth, so a
      // translation may not change a number, amount, percentage or URL. FAIL-CLOSED:
      // a mismatch is reported as unavailable and the caller keeps its localized
      // fallback, so an altered deposit minimum or withdrawal rule can never reach a
      // customer.
      const fidelity = SupportGuidelines.checkTranslationFidelity(source, output);
      const mismatchCount = fidelity.missingNumbers.length + fidelity.addedNumbers.length
        + fidelity.missingUrls.length + fidelity.addedUrls.length;
      if (mismatchCount > 0) {
        warn('translated text withheld: it changed a value (missing=['
          + fidelity.missingNumbers.concat(fidelity.missingUrls).join('|')
          + '] added=[' + fidelity.addedNumbers.concat(fidelity.addedUrls).join('|') + '])');
        return {
          ok: false,
          text: '',
          reason: 'fidelity',
          violations: fidelity.missingNumbers.map((n) => 'missing-value:' + n)
            .concat(fidelity.addedNumbers.map((n) => 'added-value:' + n))
            .concat(fidelity.missingUrls.map((u) => 'missing-url:' + u))
            .concat(fidelity.addedUrls.map((u) => 'added-url:' + u))
        };
      }
      // PARTIALLY UNTRANSLATED OUTPUT. An echo check only catches a model that
      // returned EVERYTHING unchanged; a model that translates one sentence and
      // leaves the rest in English would otherwise be presented to the customer as
      // fully translated. Applies to the es / fr / zh / vi directions; the
      // pre-existing pt / ar behaviour is unchanged. Runs AFTER fidelity so that an
      // altered amount is reported as the (more specific) money problem.
      const residual = SupportGuidelines.findResidualEnglish(source, output, toCode);
      if (residual) {
        warn('translated text withheld: it still contains untranslated English (' + toCode + ')');
        return { ok: false, text: '', reason: 'partially-translated', violations: ['untranslated:' + residual] };
      }
    }

    return { ok: true, text: output, reason: null };
  }

  /** customer language -> English (for the ENGLISH operator notification). */
  function toEnglish(text, sourceLanguage) {
    return translate(text, sourceLanguage, 'en');
  }

  /**
   * English -> the customer's language.
   *
   * `validate` defaults to TRUE because this direction always produces
   * CUSTOMER-FACING text (an operator reply, or approved knowledge restated for
   * the customer), so the language-aware safety check is applied here rather
   * than left to each caller.
   */
  function fromEnglish(text, targetLanguage, options2 = {}) {
    return translate(text, 'en', targetLanguage, { validate: options2.validate !== false });
  }

  return {
    toEnglish,
    fromEnglish,
    translate,
    isAvailable,
    describe: () => describeTranslationConfig(config),
    config,
    languages: () => TRANSLATABLE_LANGUAGES.slice()
  };
}

module.exports = {
  TRANSLATION_ENABLED_ENV,
  DEFAULT_MAX_TRANSLATION_CHARS,
  TRANSLATABLE_LANGUAGES,
  resolveTranslationConfig,
  describeTranslationConfig,
  createSupportTranslator,
  isTranslatable,
  baseLanguage
};
