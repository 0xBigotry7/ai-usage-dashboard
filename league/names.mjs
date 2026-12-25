// Whether a nickname or the name of a circle holds a word that this service does
// not show. The words are the operator's and live in the database: a published
// list would be a guide around it.

// Letters of other alphabets that pass for Latin ones, and digits read as letters.
const twins = Object.fromEntries([...'аaеeоoрpсcуyхxіiѕsԁdһhјjкkмmтtвbнhαaεeοoρpτtυuνvκkιi'].flatMap((c, i, all) => (i % 2 ? [] : [[c, all[i + 1]]])));
const digits = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't' };
const plain = (text) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/./gu, (c) => twins[c] ?? c);
// "fuuuun" is "fun". Two of a letter are spelling, three are not.
const settle = (text) => text.replace(/(\p{L})\1{2,}/gu, '$1');
const latin = /^[a-z]+$/;

/** The name without separators, and the places where a word of it begins or ends. */
function joined(name, read) {
  const parts = name.replace(/(\p{Ll})(?=\p{Lu})/gu, '$1 ').split(/[^\p{L}\p{N}\p{M}]+/u).map(read).filter(Boolean);
  const edges = new Set([0]);
  let text = '';
  for (const part of parts) edges.add((text += part).length);
  return { text, edges };
}

/**
 * `words` holds { word, whole }. Chinese and other words count wherever they stand,
 * also with separators between their characters. A Latin word may cross separators
 * only from the start of one part to the end of another, so "f u n" holds "fun" and
 * "if unless" does not. With `whole` it has to be such a run of full parts itself.
 */
export function refuses(name, words) {
  const [asDigits, ...asWritten] = [
    (part) => settle(plain(part).replace(/\d/g, (n) => digits[n] ?? n)),
    (part) => settle(plain(part)),
    (part) => settle(plain(part).replace(/^\d+|\d+$/g, '')),
  ].map((read) => joined(name, read));
  return words.some(({ word, whole }) => {
    const sought = plain(word).replace(/[^\p{L}\p{N}]/gu, '');
    if (!sought) return false;
    // Two letters are too few to read digits into: "5B" is a size.
    return (sought.length > 2 ? [asDigits, ...asWritten] : asWritten).some(({ text, edges }) => {
      for (let at = text.indexOf(sought); at >= 0; at = text.indexOf(sought, at + 1)) {
        const end = at + sought.length;
        if (!latin.test(sought) && !whole) return true;
        if (edges.has(at) && edges.has(end)) return true;
        if (!whole && ![...edges].some((edge) => edge > at && edge < end)) return true;
      }
      return false;
    });
  });
}

const kept = new WeakMap();
/** The operator's words, read again after five minutes. */
export async function blockedWords(db, now) {
  const held = kept.get(db);
  if (held && now - held.read < 300000) return held.words;
  const words = (await db.prepare('SELECT word, whole FROM league_words').all()).results;
  kept.set(db, { words, read: now });
  return words;
}
