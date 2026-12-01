'use strict';

/**
 * Value guard for a MANUAL translation (the admin panel and the CLI).
 *
 * The translator's own validation is written for customer-facing support text:
 * it can withhold a translation entirely. A manual tool needs a slightly
 * different contract - the operator is reading or preparing a message - so this
 * module only reports what did NOT survive the round trip, and the caller decides
 * whether that is a warning (reading aid) or a refusal (customer-facing text).
 *
 * It reuses SupportGuidelines.checkTranslationFidelity rather than re-implementing
 * number/amount/percentage/URL extraction, and adds emoji, which the fidelity
 * checker does not cover and which carry tone in a Messenger conversation.
 */

const SupportGuidelines = require('./SupportGuidelines');

/** Hard cap on one message. Bounds provider cost per call. */
const MAX_MESSAGE_CHARS = 4000;

const EMOJI = /\p{Extended_Pictographic}/gu;

/** Multiset of emoji in `text`, one entry per occurrence. */
function emojiList(text) {
  const value = String(text === null || text === undefined ? '' : text);
  return value.match(EMOJI) || [];
}

/**
 * Compare `source` with `output` for the values a translation must carry across
 * unchanged.
 *
 * @returns {{changed:string[], missingEmoji:string[]}} both empty when nothing
 *          was altered.
 */
function protectedTokenDiff(source, output) {
  const fidelity = SupportGuidelines.checkTranslationFidelity(source, output);
  const changed = [].concat(
    fidelity.missingNumbers.map((value) => 'missing-number:' + value),
    fidelity.addedNumbers.map((value) => 'added-number:' + value),
    fidelity.missingUrls.map((value) => 'missing-url:' + value),
    fidelity.addedUrls.map((value) => 'added-url:' + value)
  );
  const remaining = emojiList(output);
  const missingEmoji = [];
  emojiList(source).forEach((emoji) => {
    const index = remaining.indexOf(emoji);
    if (index === -1) missingEmoji.push(emoji);
    else remaining.splice(index, 1);
  });
  return { changed, missingEmoji };
}

module.exports = { protectedTokenDiff, emojiList, MAX_MESSAGE_CHARS };
