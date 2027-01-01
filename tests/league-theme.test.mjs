import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  isLightTheme,
  resolveTheme,
  setAtlasTheme,
  themePalette,
  makers,
  makerOf,
  seriesColors,
  byMaker,
} from '../collector/league/atlas/atlas.mjs';

const rootDir = new URL('../', import.meta.url);
const readRepoFile = (rel) => readFile(new URL(rel, rootDir), 'utf8');

function extractBlock(css, anchorRegex) {
  const match = anchorRegex.exec(css);
  assert.ok(match, `Missing CSS block matching ${anchorRegex}`);
  const start = match.index + match[0].length;
  let depth = 1;
  let i = start;
  while (i < css.length && depth > 0) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') depth--;
    i++;
  }
  assert.equal(depth, 0, `Unclosed CSS block for ${anchorRegex}`);
  return css.slice(start, i - 1);
}

function parseCustomProps(block) {
  const props = new Map();
  for (const [, name, value] of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    props.set(name, value.replace(/\s+/g, ' ').trim());
  }
  return props;
}

test('atlas.css defines synchronized Daylight Frosted Glass tokens with zero dark-only rule leaks', async () => {
  const css = await readRepoFile('collector/league/atlas/atlas.css');

  // Both OS-driven prefers-color-scheme:light and explicit data-theme="light" exist and stay in sync.
  const mediaBlock = extractBlock(
    css,
    /@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)\s*\{\s*:root:not\(\[data-theme="dark"\]\)\s*\{/,
  );
  const explicitBlock = extractBlock(css, /html\[data-theme="light"\]\s*\{/);
  const mediaProps = parseCustomProps(mediaBlock);
  const explicitProps = parseCustomProps(explicitBlock);

  assert.ok(mediaProps.size >= 60, `Expected comprehensive light token set, got ${mediaProps.size}`);
  assert.deepEqual([...mediaProps.entries()], [...explicitProps.entries()]);
  assert.match(mediaBlock, /color-scheme\s*:\s*light/);
  assert.match(explicitBlock, /color-scheme\s*:\s*light/);

  // Key Daylight Liquid-Glass palette checks (WCAG contrast & frosted glass tokens).
  assert.equal(explicitProps.get('--base'), '#F4F6FA');
  assert.equal(explicitProps.get('--ink'), '#0F172A');
  assert.equal(explicitProps.get('--low'), '#526076');
  assert.equal(explicitProps.get('--mint'), '#0F766E');
  assert.equal(explicitProps.get('--sky'), '#2563EB');
  assert.equal(explicitProps.get('--danger'), '#DC2626');
  assert.match(explicitProps.get('--glass-blur'), /blur\(/);
  assert.equal(explicitProps.get('--cell-0'), '#E5EBF3');
  assert.equal(explicitProps.get('--cell-blue-5'), '#0D9488');
  assert.equal(explicitProps.get('--cell-hover'), '#0F172A');
  assert.equal(explicitProps.get('--compact-low-ink'), '#0F172A');
  assert.equal(explicitProps.get('--compact-high-ink'), '#FFFFFF');

  // Native macOS transparency & accessibility fallbacks.
  assert.match(css, /:root\.native,\s*:root\.native body,\s*body\.native\s*\{\s*background\s*:\s*transparent\s*\}/);
  assert.match(css, /@media\s*\(\s*prefers-reduced-transparency\s*:\s*reduce\s*\)/);
  assert.match(css, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);

  // Strip the theme token blocks and verify component rules never hardcode dark-only colors.
  const bodyMarker = css.indexOf('body{margin:0;');
  assert.ok(bodyMarker > 0, 'Expected component rules starting at body{margin:0;');
  const componentRules = css.slice(bodyMarker);
  for (const forbidden of [
    /#090b10/i,
    /#101828/i,
    /#161a24/i,
    /#202636/i,
    /#040711cb/i,
    /#11141c/i,
    /#e4ecff/i,
    /#bac8e2/i,
    /#fafbff/i,
    /#263149/i,
    /#171c28/i,
    /#23283a/i,
  ]) {
    assert.doesNotMatch(
      componentRules,
      forbidden,
      `Found hardcoded dark-only color ${forbidden} in atlas.css component rules`,
    );
  }
});

test('standalone League style.css defines synchronized Light Mode tokens with zero dark-only rule leaks', async () => {
  const css = await readRepoFile('collector/league/style.css');
  const mediaBlock = extractBlock(
    css,
    /@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)\s*\{\s*:root:not\(\[data-theme='dark'\]\)\s*\{/,
  );
  const explicitBlock = extractBlock(css, /html\[data-theme='light'\]\s*\{/);
  const mediaProps = parseCustomProps(mediaBlock);
  const explicitProps = parseCustomProps(explicitBlock);

  assert.ok(mediaProps.size >= 30, `Expected full standalone light token set, got ${mediaProps.size}`);
  assert.deepEqual([...mediaProps.entries()], [...explicitProps.entries()]);
  assert.match(explicitBlock, /color-scheme\s*:\s*light/);
  assert.equal(explicitProps.get('--bg'), '#f4f6fa');
  assert.equal(explicitProps.get('--ink'), '#0f172a');
  assert.equal(explicitProps.get('--mint'), '#0f766e');

  const rulesStart = css.indexOf('\nbody {');
  assert.ok(rulesStart > 0);
  const componentRules = css.slice(rulesStart);
  for (const forbidden of [/#101214/i, /#181b1e/i, /#202326/i, /#090d17/i, /#373b3f/i, /#030608bd/i]) {
    assert.doesNotMatch(componentRules, forbidden, `Found hardcoded dark color ${forbidden} in style.css rules`);
  }
});

test('League HTML pages advertise light dark color-scheme and remain strictly CSP-safe (no inline scripts/styles)', async () => {
  for (const rel of ['collector/league/atlas/index.html', 'collector/league/index.html']) {
    const html = await readRepoFile(rel);
    assert.match(html, /<meta\s+name="color-scheme"\s+content="light dark"\s*\/?>/i, `${rel}: color-scheme meta`);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `${rel}: must not contain inline <script>`);
    assert.doesNotMatch(html, /<style\b/i, `${rel}: must not contain inline <style>`);
  }
  const standaloneHtml = await readRepoFile('collector/league/index.html');
  assert.match(standaloneHtml, /id="themeToggle"/);
  const atlasHtml = await readRepoFile('collector/league/atlas/index.html');
  assert.match(atlasHtml, /id="theme"/);
});

test('atlas.mjs theme helpers switch cleanly between light, dark, and system and calibrate canvas palettes', (t) => {
  const store = new Map();
  const dataset = {};
  let systemLight = false;
  const toggleEl = {
    textContent: '',
    attrs: {},
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
  };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  globalThis.document = {
    documentElement: { dataset },
    getElementById(id) {
      return id === 'theme' ? toggleEl : null;
    },
  };
  globalThis.window = {
    matchMedia: (query) => ({
      matches: query.includes('light') ? systemLight : !systemLight,
    }),
  };
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    },
  });
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevStorageDesc === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, 'localStorage', prevStorageDesc);
  });

  // System dark by default
  assert.equal(resolveTheme(), 'dark');
  assert.equal(isLightTheme(), false);

  // Switch to explicit light with persistence
  assert.equal(setAtlasTheme('light', { persist: true, redraw: false }), 'light');
  assert.equal(dataset.theme, 'light');
  assert.equal(store.get('league-theme'), 'light');
  assert.equal(isLightTheme(), true);
  assert.equal(toggleEl.textContent, '☾');
  assert.equal(toggleEl.attrs['aria-pressed'], 'true');

  // Switch to explicit dark
  assert.equal(setAtlasTheme('dark', { persist: true, redraw: false }), 'dark');
  assert.equal(dataset.theme, 'dark');
  assert.equal(store.get('league-theme'), 'dark');
  assert.equal(isLightTheme(), false);
  assert.equal(toggleEl.textContent, '☀');

  // Reset to system and follow OS light mode
  systemLight = true;
  assert.equal(setAtlasTheme('system', { persist: true, redraw: false }), 'light');
  assert.equal(dataset.theme, undefined);
  assert.equal(store.has('league-theme'), false);
  assert.equal(isLightTheme(), true);

  // Canvas palettes calibrate distinctly for light vs dark visibility
  const light = themePalette('light');
  const dark = themePalette('dark');
  assert.equal(light.terrainLight, true);
  assert.equal(dark.terrainLight, false);
  assert.equal(light.terrainPick, '#0F172A');
  assert.equal(dark.terrainPick, '#fff');
  assert.notEqual(light.trendCursor, dark.trendCursor);
  assert.notEqual(light.mix[4], '#e2e8f0');
  assert.deepEqual(dark.mix, ['#3b82f6', '#10b981', '#a78bfa', '#f59e0b', '#e2e8f0']);
  assert.notEqual(light.duelGrid, dark.duelGrid);
});

test('atlas.mjs and ui.mjs wire live theme bridge and remove hardcoded dark swatch inline styles', async () => {
  const [atlasJs, uiJs] = await Promise.all([
    readRepoFile('collector/league/atlas/atlas.mjs'),
    readRepoFile('collector/league/ui.mjs'),
  ]);
  assert.match(atlasJs, /window\.atlasSetTheme\s*=/);
  assert.match(atlasJs, /params\.get\(['"]theme['"]\)/);
  assert.doesNotMatch(atlasJs, /swatch\.style\.background\s*=/);
  assert.match(uiJs, /atlasSetTheme/);
  assert.match(uiJs, /searchParams\.set\(['"]theme['"]/);
  assert.match(uiJs, /theme:\s*currentTheme\(\)/);
});

test('LeagueExplorer.swift bridges macOS colorScheme, transparent WKWebView, and strict URL allowlist', async () => {
  const swift = await readRepoFile('apps/macos-menu-bar/Sources/UsageMenuBar/LeagueExplorer.swift');
  assert.match(swift, /@Environment\(\\\.colorScheme\)\s+private var colorScheme/);
  assert.match(swift, /setValue\(false,\s*forKey:\s*"drawsBackground"\)/);
  assert.match(swift, /underPageBackgroundColor\s*=\s*\.clear/);
  assert.match(swift, /atDocumentStart/);
  assert.match(swift, /allowedThemes:\s*Set<String>\s*=\s*\["light",\s*"dark"\]/);
  assert.match(swift, /static func isAllowedURL\(_ url: URL\?\) -> Bool/);
  assert.match(swift, /Self\.isAllowedURL\(navigationAction\.request\.url\)/);
  assert.match(swift, /Self\.isAllowedURL\(view\.url\)/);
  assert.match(swift, /"theme":\s*activeTheme/);
  assert.match(swift, /window\.atlasSetTheme/);
});

test('usage charts colour every model as its maker does', async () => {
  const brands = JSON.parse(await readRepoFile('public/brands/palette.json'));
  for (const [maker, colors] of Object.entries(makers)) assert.deepEqual(colors, brands[maker], maker);
  const of = (name) => makerOf(name);
  assert.equal(of('claude-opus-5-5'), 'claude');
  assert.equal(of('gpt-6.3-astra'), 'codex');
  assert.equal(of('gemini-4-neon'), 'gemini');
  assert.equal(of('glm-5.3'), 'zai');
  for (const name of ['doubao-seed-2.0-code', 'seed-2-0-pro', 'dola-seed-2-1-turbo']) assert.equal(of(name), 'volcengine', name);
  assert.equal(of('other'), null);
  assert.equal(makerOf('antigravity', 'source'), 'gemini');
  assert.equal(makerOf('claude-fable', 'source'), 'claude');

  const names = ['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5', 'gpt-6.1-sol', 'gpt-5.6-sol', 'other'];
  for (const theme of ['dark', 'light']) {
    const colors = seriesColors(names, 'model', theme);
    assert.equal(colors[0], '#D97757');
    assert.equal(colors[3], '#7095FE');
    assert.equal(new Set(colors).size, names.length, 'shades of one maker differ');
  }
  // White on dark and black on light have only one way to go.
  assert.equal(new Set(seriesColors(['grok-5', 'grok-4', 'grok-3'], 'model', 'dark')).size, 3);
  assert.equal(new Set(seriesColors(['grok-5', 'grok-4', 'grok-3'], 'model', 'light')).size, 3);

  const totals = new Map([['gpt-a', 9], ['claude-a', 8], ['claude-b', 5], ['other', 2]]);
  assert.deepEqual(byMaker([...totals.keys()], totals), ['claude-a', 'claude-b', 'gpt-a', 'other']);
});
