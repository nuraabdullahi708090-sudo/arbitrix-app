'use strict';

/**
 * Deterministic language detection for INBOUND customer messages.
 *
 * WHY NOT A LIBRARY
 *   The bot must answer in the language the customer actually writes. A statistical
 *   detector would add a dependency and an unpredictable failure mode, and for the
 *   seven languages this product ships a small, explainable set of signals is
 *   enough: scripts (Arabic, Chinese), letters that only one supported language
 *   uses, and the most common function words. Every decision is testable.
 *
 * PRECEDENCE
 *   1. Script: Arabic -> ar, Han -> zh (unambiguous, one signal is enough).
 *   2. Vietnamese-only letters (d with stroke, o/u with horn, a-breve, tone marks).
 *   3. Language-unique letters for es / pt / fr (n-tilde, a/o-tilde, cedilla).
 *   4. Common function words, scored; two distinct hits, or one in a longer message.
 *   5. Telegram's own `from.language_code` (the client's UI language).
 *   6. Nothing: return null and let the caller keep the stored language.
 *
 * HONEST LIMITATION: very short messages ("ok", "sim", "3") carry no reliable
 * signal. The detector then reports LOW confidence and the caller keeps the stored
 * language instead of flipping on one word.
 */

const SUPPORTED = ['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'];

const ARABIC = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const HAN = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

// Letters that appear in exactly one supported language (composed forms: no NFD
// folding, because we want what the customer actually typed).
// Vietnamese-only letters. Bare acircumflex/ecircumflex/ocircumflex are NOT
// included: French and Portuguese use them ("etre", "hotel", "pode"), which made a
// French question look Vietnamese. The letters below are either Vietnamese-specific
// (d-stroke, a-breve, o-horn, u-horn) or carry a Vietnamese tone mark.
const VI_ONLY = /[\u0103\u0111\u01a1\u01b0\u1ea1\u1ea3\u1ea5\u1ea7\u1ea9\u1eab\u1ead\u1eaf\u1eb1\u1eb3\u1eb5\u1eb7\u1eb9\u1ebb\u1ebd\u1ebf\u1ec1\u1ec3\u1ec5\u1ec7\u1ec9\u1ecb\u1ecd\u1ecf\u1ed1\u1ed3\u1ed5\u1ed7\u1ed9\u1edb\u1edd\u1edf\u1ee1\u1ee3\u1ee5\u1ee7\u1ee9\u1eeb\u1eed\u1eef\u1ef1\u1ef3\u1ef5\u1ef7\u1ef9]/;
const ES_ONLY = /[\u00f1\u00bf\u00a1]/; // n-tilde, inverted question/exclamation
const PT_ONLY = /[\u00e3\u00f5]/; // a-tilde, o-tilde
// Only the oe-ligature: a CEDILLA is Portuguese too ("fa\u00e7o"), so treating it as
// French classified "Como fa\u00e7o para sacar?" as French.
const FR_ONLY = /[\u0153]/;

// Two tiers per language. STRONG words are distinctive enough to identify a
// language on their own; WEAK words are shared with a sibling (es/pt/fr all use
// "de", "que", "por") and only count towards a total. Single-character words are
// deliberately absent: "a" and "e" are Portuguese words AND English articles, and
// including them classified "Is Kalderix a scam?" as Portuguese.
const MARKERS = {
  en: {
    strong: /\b(account|deposit|withdraw|withdrawal|trading|money|thanks|thank|hello|please|your|want|need|funds|balance|payment)\b/g,
    weak: /\b(the|and|you|is|are|was|have|has|with|from|this|that|how|what|can|not|my|help|hi|to|of|for|in|on)\b/g
  },
  es: {
    strong: /\b(dinero|cuenta|retirar|depositar|quiero|puedo|gracias|hola|cuando|porque|tambi\u00e9n|tambien|necesito|ayuda)\b/g,
    weak: /\b(el|la|los|las|un|una|de|que|por|para|con|mi|tu|su|es|esta|est\u00e1|como|del)\b/g
  },
  pt: {
    strong: /\b(obrigado|obrigada|dinheiro|conta|sacar|depositar|quero|posso|quando|porque|preciso|voc\u00ea|voce|ajuda|saque)\b/g,
    weak: /\b(um|uma|de|que|por|para|com|meu|minha|seu|sua|esta|est\u00e1|como|n\u00e3o|nao|do|da)\b/g
  },
  fr: {
    strong: /\b(bonjour|merci|argent|compte|retirer|d\u00e9poser|deposer|vous|nous|quand|parce|avec|besoin|aide|je|veux)\b/g,
    weak: /\b(le|la|les|un|une|de|des|que|qui|pour|mon|ma|mes|est|sont|du|dans)\b/g
  },
  vi: {
    // Accented forms plus the unaccented spellings customers actually type. Words
    // that are ALSO ordinary English/Portuguese words (can, ban, co, va, la, da) are
    // excluded on purpose: they made "How much CAN I make" look Vietnamese.
    strong: /\b(kh\u00f4ng|khong|\u0111\u01b0\u1ee3c|duoc|ti\u1ec1n|tien|kho\u1ea3n|khoan|mu\u1ed1n|muon|c\u1ea7n|cua|c\u1ee7a|t\u00f4i|toi|b\u1ea1n|voi|v\u1edbi|nh\u01b0|nhu|n\u1ea1p|nap|r\u00fat|rut|xin ch\u00e0o|xin chao|c\u1ea3m \u01a1n|cam on)\b/g,
    weak: /\b(v\u00e0|l\u00e0|n\u00e0y|g\u00ec)\b/g
  }
};

function countMarkers(text, language) {
  const entry = MARKERS[language];
  if (!entry) return 0;
  const count = (re) => {
    if (!re) return 0;
    re.lastIndex = 0;
    const seen = new Set();
    let match;
    while ((match = re.exec(text)) !== null) {
      seen.add(match[1].toLowerCase());
      if (re.lastIndex === match.index) re.lastIndex += 1;
    }
    return seen.size;
  };
  // A distinctive word is worth two shared ones, so "deposit" alone identifies
  // English while "de ... que" needs company before it decides anything.
  return count(entry.strong) * 2 + count(entry.weak);
}

function normalize(value) {
  const base = String(value === null || value === undefined ? '' : value).trim().toLowerCase().split(/[-_]/)[0];
  return SUPPORTED.indexOf(base) !== -1 ? base : null;
}

/**
 * Detect the language of one inbound message.
 *
 * @param {object} input
 * @param {string} input.text                the customer's message
 * @param {string} [input.telegramLanguage]  Telegram's `from.language_code` (e.g. "vi")
 * @param {string} [input.current]           language currently stored for the chat
 * @returns {{language: string|null, source: string, confidence: string, reason: string}}
 */
function detect(input) {
  const text = String((input && input.text) || '');
  const telegramLanguage = normalize(input && input.telegramLanguage);
  const fallback = {
    language: telegramLanguage || null,
    source: telegramLanguage ? 'telegram' : 'none',
    confidence: 'low',
    reason: telegramLanguage ? 'telegram-language-code' : 'no-text-signal'
  };
  if (!text.trim()) return fallback;

  // 1. Scripts are unambiguous.
  if (ARABIC.test(text)) return { language: 'ar', source: 'script', confidence: 'high', reason: 'arabic-script' };
  if (HAN.test(text)) return { language: 'zh', source: 'script', confidence: 'high', reason: 'han-script' };

  // 2. Letters used by exactly one supported language.
  if (VI_ONLY.test(text)) return { language: 'vi', source: 'letters', confidence: 'high', reason: 'vietnamese-letters' };
  if (ES_ONLY.test(text)) return { language: 'es', source: 'letters', confidence: 'high', reason: 'spanish-letters' };
  if (PT_ONLY.test(text)) return { language: 'pt', source: 'letters', confidence: 'high', reason: 'portuguese-letters' };
  if (FR_ONLY.test(text)) return { language: 'fr', source: 'letters', confidence: 'high', reason: 'french-letters' };

  // 3. Common words, weighted (a distinctive word scores 2, a shared one 1).
  //    A minimum of 2 keeps a bare "thanks"/"hola" from flipping the language, and
  //    the winner must beat the runner-up so a shared-word tie decides nothing.
  const scored = ['vi', 'es', 'pt', 'fr', 'en']
    .map((language) => ({ language, score: countMarkers(text, language) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored.length) {
    const best = scored[0];
    const second = scored[1] ? scored[1].score : 0;
    // A words-only decision must CLEARLY beat the current language, not merely
    // differ from it: two distinctive Vietnamese words in an otherwise English
    // sentence must not flip an English conversation. Script and letter matches
    // never reach this branch (they return earlier, with high confidence).
    const currentScore = (input && input.current)
      ? (scored.find((entry) => entry.language === input.current) || { score: 0 }).score
      : 0;
    if (best.score >= 4 && best.score > second + 2 && best.score > currentScore) {
      // English is DETECTED by the same rule rather than assumed, so a customer
      // whose stored language is Vietnamese and who now writes in English switches.
      return {
        language: best.language,
        source: 'words',
        confidence: best.score >= 4 ? 'high' : 'medium',
        reason: 'function-words'
      };
    }
  }

  return fallback;
}

module.exports = { detect, normalize, SUPPORTED, MARKERS };
