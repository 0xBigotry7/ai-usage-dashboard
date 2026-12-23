import { words } from './words.mjs';

// The languages of the Mac app, each under its own name.
export const languages = {
  en: 'English',
  'zh-Hans': '简体中文',
  'zh-Hant': '繁體中文',
  ja: '日本語',
  ko: '한국어',
  ar: 'العربية',
  es: 'Español',
  fr: 'Français',
};

/** The first language in the list that this page has, or English. */
export function pickLanguage(tags) {
  for (const tag of tags) {
    const code = tag.toLowerCase().split('-')[0];
    // "zh-HK" is Traditional, "zh-Hans-HK" is not.
    if (code === 'zh') return new Intl.Locale(tag).maximize().script === 'Hant' ? 'zh-Hant' : 'zh-Hans';
    if (Object.hasOwn(languages, code)) return code;
  }
  return 'en';
}

/** Returns `t(english, chinese)` for one language. Both can be lists of texts. */
export function translator(language) {
  if (language === 'en') return english => english;
  if (language === 'zh-Hans') return (_, chinese) => chinese;
  const table = words[language];
  const one = text => table[text] ?? text;
  return english => Array.isArray(english) ? english.map(one) : one(english);
}

// Arabic runs from right to left. Inside such a line, dates, date ranges, pairs
// such as "#3 / 12" or "1–30", signed numbers and account names would come out in the
// wrong order.
// Marking them as separate pieces keeps each one readable.
const pieces = /\d{4}-\d\d(?:-\d\d)?(?: \d\d:\d\d)?(?:\s*[→—]\s*\d{4}-\d\d(?:-\d\d)?)?(?:\s+UTC)?|#?\d[\d.,]*(?: [→/] |–)\d[\d.,]*|(?<![\w.])[+−$#≈-]+\d[\d.,]*[KMBT]?[%×]?|\d[\d.,]*[%×]|@[\w.-]+/g;
// A number after a dot belongs to the words that follow it, "Fern · 6 members".
// Without the mark it would join the Latin name before the dot.
export const keepOrder = text =>
  text.replace(pieces, '\u2066$&\u2069').replace(/·\s+(?=\d)/g, '$&\u200f');

/** The text as it has to be written in the page's present direction. */
export const written = text =>
  typeof text === 'string' && document.documentElement.dir === 'rtl' ? keepOrder(text) : text;

/** Writes on a canvas, which does not follow the direction of the page. */
export function writeOn(context, text, x, y, width) {
  const arabic = /[\u0600-\u06ff]/.test(text);
  context.direction = arabic ? 'rtl' : 'ltr';
  // A monospaced font pulls the joined Arabic letters apart.
  if (arabic) context.font = context.font.replace('monospace', 'system-ui');
  context.fillText(arabic ? keepOrder(text) : text, x, y, width);
}
