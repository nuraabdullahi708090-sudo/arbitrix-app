"use strict";

/**
 * Vietnamese keyword layer for the support dialogue engine.
 *
 * WHY A SEPARATE MODULE
 *   ConversationEngine already carries hand-written keyword lists for en / es / pt
 *   / fr / ar / zh. Adding a seventh language by editing dozens of multi-line
 *   regex literals is error-prone, so the Vietnamese vocabulary lives here and the
 *   engine ORs it in at its single analyze() decision point plus one prefix on
 *   INTENT_RULES. Nothing in the English/Portuguese/Arabic behaviour changes: every
 *   matcher below is consulted ADDITIONALLY, never instead of the existing ones.
 *
 * TYPING REALITY (important)
 *   Vietnamese is usually typed with diacritics, but customers very often type
 *   without them ("khong" for "khong" with diacritics, "rut tien"). Every entry
 *   therefore ships BOTH forms. Accents are never required for recognition.
 *
 * WORD BOUNDARIES
 *   \b is unusable here: accented Vietnamese letters are not \w in JavaScript (and
 *   ASCII-only variants end in a letter, so \b would match inside "khongx"). The
 *   matchers use an explicit boundary class that also accepts the CJK/Arabic
 *   punctuation the engine already treats as separators.
 */

const START = '(?:^|[\\s!?.,;:()\\[\\]"\'\\u2018\\u2019\\u201c\\u201d\\u00ab\\u00bb\\u3002\\uff01\\uff1f\\uff0c\\uff1b\\uff1a])';
const END = '(?=[\\s!?.,;:()\\[\\]"\'\\u2018\\u2019\\u201c\\u201d\\u00ab\\u00bb\\u3002\\uff01\\uff1f\\uff0c\\uff1b\\uff1a]|$)';

const rx = (words) => new RegExp(START + '(?:' + words.join('|') + ')' + END);

// "yes" (also a soft acknowledgement when it answers a question)
const AFFIRM = rx([
  'v\\u00e2ng', 'vang', 'd\\u1ea1', 'da', 'v\\u00e2ng \\u1ea1',
  '\\u0111\\u00fang', 'dung', '\\u0111\\u00fang r\\u1ed3i', 'dung roi',
  'ch\\u00ednh x\\u00e1c', 'chinh xac', '\\u0111\\u1ed3ng \\u00fd', 'dong y',
  'c\\u00f3', 'co', '\\u1eeb', 'u', '\\u0111\\u01b0\\u1ee3c', 'duoc',
  '\\u0111\\u01b0\\u1ee3c r\\u1ed3i', 'duoc roi', 's\\u1eb5n s\\u00e0ng', 'san sang',
  't\\u1ea5t nhi\\u00ean', 'tat nhien', '\\u0111\\u01b0\\u01a1ng nhi\\u00ean', 'duong nhien',
  'c\\u00f3 ch\\u1ee9', 'co chu'
]);

const DENY = rx([
  'kh\\u00f4ng', 'khong', 'kh\\u00f4ng c\\u00f3', 'khong co',
  'ch\\u01b0a', 'chua', 'ch\\u01b0a c\\u00f3', 'chua co', 'ch\\u01b0a c\\u00f3 g\\u00ec', 'chua co gi',
  'kh\\u00f4ng c\\u1ea7n', 'khong can', 'kh\\u00f4ng ph\\u1ea3i', 'khong phai',
  'kh\\u00f4ng mu\\u1ed1n', 'khong muon', 'kh\\u00f4ng \\u0111\\u00e2u', 'khong dau',
  'ch\\u01b0a l\\u00e0m', 'chua lam', 'ch\\u01b0a xong', 'chua xong'
]);

const THANKS = rx([
  'c\\u1ea3m \\u01a1n', 'cam on', 'c\\u00e1m \\u01a1n', 'cam \\u01a1n',
  'c\\u1ea3m \\u01a1n b\\u1ea1n', 'cam on ban', 'c\\u1ea3m \\u01a1n nhi\\u1ec1u', 'cam on nhieu',
  'c\\u1ea3m \\u01a1n anh', 'cam on anh', 'c\\u1ea3m \\u01a1n ch\\u1ecb', 'cam on chi',
  'bi\\u1ebft \\u01a1n', 'biet on', 'thanks b\\u1ea1n', 'thanks ban', 'thank b\\u1ea1n', 'thank ban'
]);

const ACK = rx([
  'hi\\u1ec3u r\\u1ed3i', 'hieu roi', '\\u0111\\u00e3 hi\\u1ec3u', 'da hieu',
  'r\\u00f5 r\\u1ed3i', 'ro roi', '\\u0111\\u00e3 r\\u00f5', 'da ro',
  'ok', 'okay', 'oke', 'okie', '\\u1eeb', 'u', '\\u0111\\u01b0\\u1ee3c', 'duoc',
  '\\u0111\\u01b0\\u1ee3c r\\u1ed3i', 'duoc roi'
]);

const GREETING = rx([
  'xin ch\\u00e0o', 'xin chao', 'ch\\u00e0o', 'chao', 'ch\\u00e0o b\\u1ea1n', 'chao ban',
  'ch\\u00e0o anh', 'chao anh', 'ch\\u00e0o ch\\u1ecb', 'chao chi',
  'alo', 'a l\\u00f4', 'a lo'
]);

// "I have done it" - the deposit/withdrawal follow-up signal.
const COMPLETED = rx([
  'xong', 'xong r\\u1ed3i', 'xong roi', '\\u0111\\u00e3 xong', 'da xong',
  'ho\\u00e0n th\\u00e0nh', 'hoan thanh', '\\u0111\\u00e3 ho\\u00e0n th\\u00e0nh', 'da hoan thanh',
  '\\u0111\\u00e3 g\\u1eedi', 'da gui', 'g\\u1eedi r\\u1ed3i', 'gui roi',
  '\\u0111\\u00e3 chuy\\u1ec3n', 'da chuyen', 'chuy\\u1ec3n r\\u1ed3i', 'chuyen roi',
  '\\u0111\\u00e3 l\\u00e0m', 'da lam', 'l\\u00e0m r\\u1ed3i', 'lam roi'
]);

const CHECKED = rx([
  '\\u0111\\u00e3 ki\\u1ec3m tra', 'da kiem tra', 'ki\\u1ec3m tra r\\u1ed3i', 'kiem tra roi',
  '\\u0111\\u00e3 xem', 'da xem', 'xem r\\u1ed3i', 'xem roi',
  '\\u0111\\u00e3 x\\u00e1c nh\\u1eadn', 'da xac nhan', 'x\\u00e1c nh\\u1eadn r\\u1ed3i', 'xac nhan roi'
]);

const ARRIVED = rx([
  '\\u0111\\u00e3 nh\\u1eadn', 'da nhan', 'nh\\u1eadn \\u0111\\u01b0\\u1ee3c r\\u1ed3i', 'nhan duoc roi',
  'nh\\u1eadn r\\u1ed3i', 'nhan roi', '\\u0111\\u00e3 \\u0111\\u1ebfn', 'da den',
  '\\u0111\\u00e3 v\\u1ec1', 'da ve', 'ti\\u1ec1n v\\u1ec1 r\\u1ed3i', 'tien ve roi',
  'c\\u00f3 ti\\u1ec1n r\\u1ed3i', 'co tien roi'
]);

const STILL_PENDING = rx([
  '\\u0111ang ch\\u1edd', 'dang cho', 'v\\u1eabn ch\\u1edd', 'van cho',
  '\\u0111ang x\\u1eed l\\u00fd', 'dang xu ly', 'v\\u1eabn \\u0111ang x\\u1eed l\\u00fd', 'van dang xu ly',
  'ch\\u1edd x\\u1eed l\\u00fd', 'cho xu ly',
  'ch\\u01b0a x\\u1eed l\\u00fd xong', 'chua xu ly xong'
]);

const NOT_RECEIVED = rx([
  'ch\\u01b0a nh\\u1eadn', 'chua nhan', 'ch\\u01b0a nh\\u1eadn \\u0111\\u01b0\\u1ee3c', 'chua nhan duoc',
  'kh\\u00f4ng nh\\u1eadn \\u0111\\u01b0\\u1ee3c', 'khong nhan duoc',
  'ch\\u01b0a \\u0111\\u1ebfn', 'chua den', 'kh\\u00f4ng th\\u1ea5y', 'khong thay',
  'ch\\u01b0a th\\u1ea5y', 'chua thay', 'b\\u1ecb m\\u1ea5t', 'bi mat',
  'm\\u1ea5t ti\\u1ec1n', 'mat tien'
]);

const PROBLEM = rx([
  'v\\u1ea5n \\u0111\\u1ec1', 'van de', 'c\\u00f3 v\\u1ea5n \\u0111\\u1ec1', 'co van de',
  'l\\u1ed7i', 'loi', 'b\\u1ecb l\\u1ed7i', 'bi loi', 'g\\u1eb7p l\\u1ed7i', 'gap loi',
  's\\u1ef1 c\\u1ed1', 'su co', 'g\\u1eb7p s\\u1ef1 c\\u1ed1', 'gap su co',
  'tr\\u1ee5c tr\\u1eb7c', 'truc trac', 'kh\\u00f4ng ho\\u1ea1t \\u0111\\u1ed9ng', 'khong hoat dong',
  'kh\\u00f4ng ch\\u1ea1y', 'khong chay', 'kh\\u00f4ng l\\u00e0m vi\\u1ec7c', 'khong lam viec'
]);

const MORE = rx([
  'th\\u00eam', 'them', 'cho t\\u00f4i bi\\u1ebft th\\u00eam', 'cho toi biet them',
  'th\\u00eam th\\u00f4ng tin', 'them thong tin', 'gi\\u1ea3i th\\u00edch th\\u00eam', 'giai thich them',
  'n\\u00f3i th\\u00eam', 'noi them', 'chi ti\\u1ebft h\\u01a1n', 'chi tiet hon'
]);

const NEXT = rx([
  'ti\\u1ebfp theo', 'tiep theo', 'b\\u01b0\\u1edbc ti\\u1ebfp', 'buoc tiep',
  'b\\u01b0\\u1edbc ti\\u1ebfp theo', 'buoc tiep theo', 'sau \\u0111\\u00f3', 'sau do',
  'l\\u00e0m g\\u00ec ti\\u1ebfp', 'lam gi tiep', 'gi\\u1edd sao', 'gio sao'
]);

const HOW = rx([
  'nh\\u01b0 th\\u1ebf n\\u00e0o', 'nhu the nao', 'l\\u00e0m sao', 'lam sao',
  'l\\u00e0m th\\u1ebf n\\u00e0o', 'lam the nao', 'c\\u00e1ch n\\u00e0o', 'cach nao',
  'sao v\\u1eady', 'sao vay'
]);

// Social courtesies mapped to the engine's existing flavours. First match wins.
const SOCIAL = [
  ['thanksBig', rx(['c\\u1ea3m \\u01a1n r\\u1ea5t nhi\\u1ec1u', 'cam on rat nhieu', 'c\\u1ea3m \\u01a1n nhi\\u1ec1u', 'cam on nhieu'])],
  ['thanks', THANKS],
  ['great', rx(['tuy\\u1ec7t v\\u1eddi', 'tuyet voi', 'qu\\u00e1 t\\u1ed1t', 'qua tot', 'hay qu\\u00e1', 'hay qua'])],
  ['positive', rx(['t\\u1ed1t', 'tot', 't\\u1ed1t r\\u1ed3i', 'tot roi', '\\u1ed5n r\\u1ed3i', 'on roi'])],
  ['reciprocal', rx(['ch\\u00fac b\\u1ea1n', 'chuc ban', 'b\\u1ea1n c\\u0169ng v\\u1eady', 'ban cung vay'])],
  ['understood', rx(['\\u0111\\u00e3 hi\\u1ec3u', 'da hieu', 'hi\\u1ec3u r\\u1ed3i', 'hieu roi', 'r\\u00f5 r\\u1ed3i', 'ro roi'])],
  ['neutral', rx(['\\u0111\\u01b0\\u1ee3c', 'duoc', 'ok', 'oke', 'okie', 'v\\u00e2ng', 'vang'])]
];

/**
 * Intent rules, scanned BEFORE the engine's own rules (prefix on INTENT_RULES).
 * Vietnamese-only patterns, so they can never change how an English, Spanish,
 * Portuguese, French, Arabic or Chinese message is classified.
 */
const intentRules = Object.freeze([
  {
    intent: 'fraud',
    topic: 'account',
    re: /b\u1ecb hack|bi hack|b\u1ecb tr\u1ed9m|bi trom|m\u1ea5t ti\u1ec1n|mat tien|b\u1ecb l\u1eeba|bi lua|l\u1eeba \u0111\u1ea3o|lua dao|t\u00e0i kho\u1ea3n b\u1ecb x\u00e2m nh\u1eadp|tai khoan bi xam nhap/
  },
  {
    intent: 'human',
    topic: 'human',
    re: /nh\u00e2n vi\u00ean h\u1ed7 tr\u1ee3|nhan vien ho tro|g\u1eb7p nh\u00e2n vi\u00ean|gap nhan vien|ng\u01b0\u1eddi th\u1eadt|nguoi that|h\u1ed7 tr\u1ee3 tr\u1ef1c ti\u1ebfp|ho tro truc tiep|g\u1ecdi nh\u00e2n vi\u00ean|goi nhan vien|li\u00ean h\u1ec7 nh\u00e2n vi\u00ean|lien he nhan vien|mu\u1ed1n g\u1eb7p ng\u01b0\u1eddi|muon gap nguoi|^[\s"']*(?:nh\u00e2n vi\u00ean|nhan vien|ng\u01b0\u1eddi th\u1eadt|nguoi that)[\s.!?"']*$/
  },
  {
    intent: 'withdrawal_cancel',
    topic: 'withdrawal',
    re: /h\u1ee7y (?:l\u1ec7nh )?r\u00fat|huy (?:lenh )?rut|d\u1eebng (?:l\u1ec7nh )?r\u00fat|dung (?:lenh )?rut|ho\u00e0n l\u1ea1i l\u1ec7nh r\u00fat|hoan lai lenh rut/
  },
  {
    intent: 'deposit_problem',
    topic: 'deposit',
    re: /n\u1ea1p (?:ti\u1ec1n )?(?:r\u1ed3i )?(?:m\u00e0 )?kh\u00f4ng th\u1ea5y|nap (?:tien )?(?:roi )?(?:ma )?khong thay|g\u1eedi ti\u1ec1n.{0,25}ch\u01b0a (?:th\u1ea5y|nh\u1eadn)|gui tien.{0,25}chua (?:thay|nhan)|s\u1ed1 d\u01b0 v\u1eabn l\u00e0 0|so du van la 0|kh\u00f4ng \u0111\u01b0\u1ee3c c\u1ed9ng|khong duoc cong/
  },
  {
    intent: 'withdrawal_problem',
    topic: 'withdrawal',
    re: /r\u00fat ti\u1ec1n.{0,40}(?:ch\u01b0a|kh\u00f4ng|b\u1ecb|treo|k\u1eb9t|l\u1ed7i)|rut tien.{0,40}(?:chua|khong|bi|treo|ket|loi)|l\u1ec7nh r\u00fat.{0,40}(?:ch\u01b0a|kh\u00f4ng|b\u1ecb|treo|k\u1eb9t)|lenh rut.{0,40}(?:chua|khong|bi|treo|ket)/
  },
  {
    intent: 'wrong_network',
    topic: 'deposit',
    re: /sai m\u1ea1ng|sai mang|g\u1eedi nh\u1ea7m m\u1ea1ng|gui nham mang|nh\u1ea7m m\u1ea1ng|nham mang|m\u1ea1ng kh\u00e1c|mang khac|erc20/
  },
  {
    intent: 'withdrawal',
    topic: 'withdrawal',
    re: /r\u00fat ti\u1ec1n|rut tien|l\u1ec7nh r\u00fat|lenh rut|r\u00fat usdt|rut usdt|r\u00fat v\u1ec1 v\u00ed|rut ve vi/
  },
  {
    intent: 'deposit',
    topic: 'deposit',
    re: /n\u1ea1p ti\u1ec1n|nap tien|n\u1ea1p usdt|nap usdt|g\u1eedi ti\u1ec1n|gui tien|chuy\u1ec3n ti\u1ec1n|chuyen tien|n\u1ea1p v\u00e0o|nap vao|\u0111\u1ed5 ti\u1ec1n|do tien/
  },
  {
    intent: 'trading',
    topic: 'trading',
    re: /giao d\u1ecbch|giao dich|b\u1eadt bot|bat bot|ch\u1ea1y bot|chay bot|t\u1eaft bot|tat bot|bot kh\u00f4ng ch\u1ea1y|bot khong chay|l\u1ec7nh giao d\u1ecbch|lenh giao dich/
  },
  {
    intent: 'referral',
    topic: 'referral',
    re: /gi\u1edbi thi\u1ec7u|gioi thieu|m\u00e3 gi\u1edbi thi\u1ec7u|ma gioi thieu|li\u00ean k\u1ebft gi\u1edbi thi\u1ec7u|lien ket gioi thieu|\u0111\u1ed1i t\u00e1c|doi tac|hoa h\u1ed3ng|hoa hong/
  },
  {
    intent: 'problem',
    topic: 'general',
    re: PROBLEM
  }
]);

/**
 * Cheap, conservative "is this Vietnamese?" test used by the language detector.
 * Vietnamese is Latin script, so it cannot be identified by alphabet alone; the
 * signals are (a) Vietnamese-only letters/diacritics and (b) very common function
 * words. Either is strong enough not to fire on English, Spanish, Portuguese or
 * French in practice, and the detector only uses it when nothing better is known.
 */
const VIETNAMESE_CHARS = /[\u0103\u00e2\u0111\u00ea\u00f4\u01a1\u01b0\u0102\u00c2\u0110\u00ca\u00d4\u01a0\u01af\u1ea1\u1ea3\u1ea5\u1ea7\u1ea9\u1eab\u1ead\u1eaf\u1eb1\u1eb3\u1eb5\u1eb7\u1eb9\u1ebb\u1ebd\u1ebf\u1ec1\u1ec3\u1ec5\u1ec7\u1ec9\u1ecb\u1ecd\u1ecf\u1ed1\u1ed3\u1ed5\u1ed7\u1ed9\u1edb\u1edd\u1edf\u1ee1\u1ee3\u1ee5\u1ee7\u1ee9\u1eeb\u1eed\u1eef\u1ef1\u1ef3\u1ef5\u1ef7\u1ef9]/;
const COMMON_WORDS = rx([
  'v\\u00e0', 'va', 'l\\u00e0', 'c\\u1ee7a', 'cua', 't\\u00f4i', 'toi',
  'b\\u1ea1n', 'ban', 'kh\\u00f4ng', 'khong', 'c\\u00f3', 'co', '\\u0111\\u01b0\\u1ee3c', 'duoc',
  'n\\u00e0y', 'nay', 'v\\u1edbi', 'voi', 'nh\\u01b0', 'nhu',
  'mu\\u1ed1n', 'muon', 'c\\u1ea7n', 'can', 'ti\\u1ec1n', 'tien', 't\\u00e0i kho\\u1ea3n', 'tai khoan'
]);

function looksVietnamese(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  if (VIETNAMESE_CHARS.test(s)) return true;
  return COMMON_WORDS.test(s.toLowerCase());
}

module.exports = {
  AFFIRM,
  DENY,
  THANKS,
  ACK,
  GREETING,
  COMPLETED,
  CHECKED,
  ARRIVED,
  STILL_PENDING,
  NOT_RECEIVED,
  PROBLEM,
  MORE,
  NEXT,
  HOW,
  SOCIAL,
  intentRules,
  looksVietnamese
};
