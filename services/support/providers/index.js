'use strict';

/**
 * Provider registry for the support AI layer.
 *
 * Stage 1 ships the offline `knowledge` provider as the default. The `openai`
 * and `anthropic` adapters exist so the provider can be selected later purely
 * through environment variables - but both stay UNAVAILABLE until an API key is
 * supplied (and an injected/real fetch exists), so nothing calls out by default.
 */

const { createKnowledgeProvider } = require('./KnowledgeProvider');
const { createHttpLLMProvider } = require('./HttpLLMProvider');

const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const DEFAULT_ANTHROPIC_MODEL = 'claude-3-5-haiku-20241022';
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';
const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_TIMEOUT_MS = 8000;

const SUPPORTED_PROVIDERS = Object.freeze(['knowledge', 'openai', 'anthropic', 'deepseek']);

/**
 * Parse an OpenAI-compatible chat-completions response.
 *
 * `message.content` is a string on the documented shape, but gateways in front of
 * the same API also return a PART ARRAY (`[{ type: 'text', text: '...' }]`) or the
 * legacy `choices[0].text`. All three are "the model's answer"; none of them is
 * `reasoning_content`, which is chain of thought and must never reach a customer.
 */
function parseOpenAICompatibleAnswer(body) {
  const choice = body && body.choices && body.choices[0];
  if (!choice) return null;
  const message = choice.message;
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .filter((part) => part !== '');
    return parts.length ? parts.join('') : null;
  }
  if (typeof choice.text === 'string') return choice.text;
  return null;
}

/**
 * Normalize an optional base URL override. Returns null for anything that is not
 * a plain http(s) URL, so a malformed value falls back to the provider default
 * instead of producing a broken endpoint.
 */
function normalizeBaseUrl(raw) {
  const value = String(raw === null || raw === undefined ? '' : raw).trim().replace(/\/+$/, '');
  if (!value) return null;
  if (!/^https?:\/\/[^\s]+$/i.test(value)) return null;
  return value;
}

function buildOpenAIProvider({ apiKey, model, timeoutMs, fetchImpl, buildPrompt }) {
  return createHttpLLMProvider({
    name: 'openai',
    apiKey,
    model: model || DEFAULT_OPENAI_MODEL,
    timeoutMs,
    fetchImpl,
    buildPrompt,
    endpoint: 'https://api.openai.com/v1/chat/completions',
    buildRequest: ({ model: m, prompt, instructions }) => ({
      url: 'https://api.openai.com/v1/chat/completions',
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + apiKey
        },
        body: JSON.stringify({
          model: m,
          temperature: 0,
          messages: [
            { role: 'system', content: instructions },
            { role: 'user', content: prompt }
          ]
        })
      }
    }),
    parseAnswer: parseOpenAICompatibleAnswer
  });
}

/**
 * DeepSeek provider.
 *
 * DeepSeek exposes an OpenAI-compatible chat-completions API, so it shares the
 * same request parsing and the same safety pipeline as the other HTTP providers:
 * the model only ever receives the retrieved APPROVED knowledge plus the support
 * instructions, and its answer is filtered by SupportGuidelines.assertSafeAnswer
 * before a customer can see it. The approved knowledge base remains the source of
 * truth - the model is explicitly told it must not add amounts, times or policies
 * that are not in it, and a NO_ANSWER reply falls back to the approved text.
 *
 * The base URL is overridable for a proxy/self-hosted gateway; it must be a plain
 * http(s) URL. The API key is never logged or returned.
 */
function buildDeepSeekProvider({ apiKey, model, timeoutMs, fetchImpl, baseUrl, buildPrompt }) {
  const base = normalizeBaseUrl(baseUrl) || DEFAULT_DEEPSEEK_BASE_URL;
  const endpoint = base + '/chat/completions';
  return createHttpLLMProvider({
    name: 'deepseek',
    apiKey,
    model: model || DEFAULT_DEEPSEEK_MODEL,
    timeoutMs,
    fetchImpl,
    buildPrompt,
    endpoint,
    buildRequest: ({ model: m, prompt, instructions }) => ({
      url: endpoint,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + apiKey
        },
        body: JSON.stringify({
          model: m,
          temperature: 0,
          stream: false,
          messages: [
            { role: 'system', content: instructions },
            { role: 'user', content: prompt }
          ]
        })
      }
    }),
    parseAnswer: parseOpenAICompatibleAnswer
  });
}

function buildAnthropicProvider({ apiKey, model, timeoutMs, fetchImpl, buildPrompt }) {
  return createHttpLLMProvider({
    name: 'anthropic',
    apiKey,
    model: model || DEFAULT_ANTHROPIC_MODEL,
    timeoutMs,
    fetchImpl,
    buildPrompt,
    endpoint: 'https://api.anthropic.com/v1/messages',
    buildRequest: ({ model: m, prompt, instructions }) => ({
      url: 'https://api.anthropic.com/v1/messages',
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: m,
          max_tokens: 512,
          system: instructions,
          messages: [{ role: 'user', content: prompt }]
        })
      }
    }),
    parseAnswer: (body) => body && Array.isArray(body.content) && body.content[0]
      ? body.content[0].text : null
  });
}

/**
 * Build the configured provider. Unknown names fall back to `knowledge` so a
 * typo can never accidentally enable an external provider.
 */
function createProvider(name, options = {}) {
  const providerName = String(name || 'knowledge').trim().toLowerCase();
  const opts = {
    apiKey: options.apiKey || null,
    model: options.model || null,
    timeoutMs: Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS,
    fetchImpl: options.fetchImpl,
    baseUrl: options.baseUrl || null,
    // The caller's prompt builder MUST travel with the options. The translation layer
    // supplies its own so it reuses this provider's auth/timeout/error machinery
    // without inheriting the "answer from the approved knowledge" framing; every
    // builder below already accepts it. Dropping it here silently sent every
    // translation request as a knowledge-answer request with an EMPTY approved-
    // knowledge section, and the model's documented response to that ("reply with
    // exactly NO_ANSWER") made the operator notice say "English translation:
    // unavailable" for every Portuguese/Arabic message.
    buildPrompt: options.buildPrompt
  };

  switch (providerName) {
    case 'openai':
      return buildOpenAIProvider(opts);
    case 'anthropic':
      return buildAnthropicProvider(opts);
    case 'deepseek':
      return buildDeepSeekProvider(opts);
    case 'knowledge':
    default:
      return createKnowledgeProvider();
  }
}

function listProviders() {
  return SUPPORTED_PROVIDERS.slice();
}

module.exports = {
  SUPPORTED_PROVIDERS,
  DEFAULT_OPENAI_MODEL,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_DEEPSEEK_MODEL,
  DEFAULT_DEEPSEEK_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  createProvider,
  listProviders,
  normalizeBaseUrl,
  parseOpenAICompatibleAnswer,
  buildOpenAIProvider,
  buildAnthropicProvider,
  buildDeepSeekProvider
};
