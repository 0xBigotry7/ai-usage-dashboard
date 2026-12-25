import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chosenLanguage, keepOrder, languageMenu, languages, pickLanguage, translator } from '../collector/league/atlas/language.mjs';
import { words } from '../collector/league/atlas/words.mjs';

const folder = new URL('../collector/league/atlas/', import.meta.url);
const text = /'(?:[^'\\]|\\.)*'/g;

/** The English side of every `t('…','…')` and `t(['…'],['…'])` call, and of every text the report page carries. */
async function englishTexts() {
  const found = new Set();
  const page = await readFile(new URL('../index.html', folder), 'utf8');
  const carried = [...page.matchAll(/\sdata-zh="([^"]*)"\s*>([^<]*)</g)];
  assert.equal(carried.length, page.match(/\sdata-zh=/g).length, 'index.html: data-zh is the last attribute of an element that holds text only');
  for (const [, chinese, english] of carried) {
    assert.ok(chinese.trim(), `index.html: no Chinese for “${english.trim()}”`);
    found.add(english.replace(/\s+/g, ' ').trim().replaceAll('&amp;', '&'));
  }
  for (const file of ['atlas.mjs', 'circles.mjs', '../card.mjs', '../ui.mjs', '../awards.mjs', '../challenge.mjs', '../titles.mjs', '../tokscale-view.mjs', '../world-view.mjs']) {
    const code = await readFile(new URL(file, folder), 'utf8');
    const calls = [...code.matchAll(/(?<![\w.])t\((?=['"`[\w])/g)];
    const read = [...code.matchAll(/(?<![\w.])t\((\[[^\]]*\]|'(?:[^'\\]|\\.)*'),/g)];
    assert.equal(read.length, calls.length, `${file}: a t() call without a written-out text`);
    for (const [, english] of read) {
      for (const [quoted] of english.matchAll(text)) found.add(quoted.slice(1, -1).replace(/\\(.)/g, '$1'));
    }
  }
  return found;
}

test('the League page has every text in every language', async () => {
  const english = await englishTexts();
  assert.ok(english.size > 350);
  assert.deepEqual(['en', 'zh-Hans', ...Object.keys(words)].sort(), Object.keys(languages).sort());
  for (const [language, table] of Object.entries(words)) {
    assert.deepEqual([...english].filter(key => !table[key]?.trim()), [], `${language}: missing`);
    assert.deepEqual(Object.keys(table).filter(key => !english.has(key)), [], `${language}: no longer used`);
    for (const [key, value] of Object.entries(table)) {
      assert.equal(/\s$/.test(value), /\s$/.test(key), `${language}: space after “${key}”`);
      // Korean, Japanese and Chinese may attach a word or a bracket to the number before it.
      if (/^\s/.test(value) || !['ko', 'ja', 'zh-Hant'].includes(language)) {
        assert.equal(/^\s/.test(value), /^\s/.test(key), `${language}: space before “${key}”`);
      }
    }
  }
});

test('the League page speaks the language it is given', () => {
  assert.equal(pickLanguage(['ko']), 'ko');
  assert.equal(pickLanguage(['zh-TW', 'en-US']), 'zh-Hant');
  assert.equal(pickLanguage(['zh-HK']), 'zh-Hant');
  assert.equal(pickLanguage(['zh-CN']), 'zh-Hans');
  assert.equal(pickLanguage(['zh-Hans-HK']), 'zh-Hans');
  assert.equal(pickLanguage(['de-DE', 'fr-CA']), 'fr');
  assert.equal(pickLanguage(['de-DE']), 'en');
  assert.equal(translator('en')('Today', '今日'), 'Today');
  assert.equal(translator('zh-Hans')('Today', '今日'), '今日');
  assert.equal(translator('ja')('Today', '今日'), words.ja.Today);
  assert.deepEqual(translator('es')(['Input', 'Output'], []), [words.es.Input, words.es.Output]);
});

test('dates, signed numbers and names keep their order in Arabic lines', () => {
  const kept = part => `\u2066${part}\u2069`;
  assert.equal(keepOrder('2026-12-01 → 2026-12-22 UTC'), kept('2026-12-01 → 2026-12-22 UTC'));
  assert.equal(keepOrder('الفارق +5.2M'), `الفارق ${kept('+5.2M')}`);
  assert.equal(keepOrder('تجريبي  #3 / 1,200'), `تجريبي  ${kept('#3 / 1,200')}`);
  assert.equal(keepOrder('4 / 6 · المدة'), `${kept('4 / 6')} · المدة`);
  assert.equal(keepOrder('الأيام (1–30)'), `الأيام (${kept('1–30')})`);
  assert.equal(keepOrder('@some-one'), kept('@some-one'));
  assert.equal(keepOrder('Fern · 6 من الأعضاء'), 'Fern · \u200f6 من الأعضاء');
  // A model name is one piece already.
  assert.equal(keepOrder('gpt-5.2-codex'), 'gpt-5.2-codex');
});

test('a language chosen on one League page is remembered and taken up by the other', (t) => {
  const store = new Map(), heard = [], spoken = [];
  Object.assign(globalThis, {
    document: { createElement: () => ({}) },
    localStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) },
    addEventListener: (type, listener) => heard.push(listener),
  });
  t.after(() => { for (const name of ['document', 'localStorage', 'addEventListener']) delete globalThis[name]; });
  const menu = { replaceChildren(...options) { this.options = options; } };
  assert.equal(chosenLanguage(), null);
  languageMenu(menu, 'en', true, (code) => spoken.push(code));
  assert.deepEqual(menu.options.map((option) => option.value), Object.keys(languages));
  menu.value = 'fr';
  menu.onchange();
  assert.deepEqual([chosenLanguage(), spoken], ['fr', ['fr']]);
  // The other page hears of the choice through the storage they share.
  for (const listener of heard) listener({ key: 'league-language', newValue: 'ja' });
  assert.deepEqual([menu.value, spoken], ['ja', ['fr', 'ja']]);
  for (const listener of heard) listener({ key: 'league-language', newValue: 'xx' });
  for (const listener of heard) listener({ key: 'league/last', newValue: 'ko' });
  assert.deepEqual(spoken, ['fr', 'ja']);
  // The Mac app names the language itself: nothing is kept, nothing is listened for.
  const fixedMenu = { replaceChildren() {} }, before = heard.length;
  languageMenu(fixedMenu, 'ko', false, () => {});
  fixedMenu.value = 'es';
  fixedMenu.onchange();
  assert.deepEqual([chosenLanguage(), heard.length], ['fr', before]);
});
