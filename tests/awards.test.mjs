import assert from 'node:assert/strict';
import test from 'node:test';
import { awards, CATEGORY_FILTERS, matchesFilter, pickShowcase, showAwards } from '../collector/league/awards.mjs';
import { cardWords, formatTierLabel, singularityMultiplier, strengthOf, tierOf, tiers } from '../collector/league/card.mjs';
import { submission } from '../collector/league/stats.mjs';
import { translator } from '../collector/league/atlas/language.mjs';

const DAY = 86400000;
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const badge = (result, id) => result.achievements.find((a) => a.id === id);

function row(date, total, extra = {}) {
  return {
    date,
    source: extra.source ?? 'codex',
    model: extra.model ?? 'gpt-5.4',
    total,
    cache: extra.cache ?? null,
    output: extra.output ?? null,
    write: extra.write ?? 0,
    ...(extra.reasoning !== undefined ? { reasoning: extra.reasoning } : {}),
  };
}

test('Cosmic Tier Ladder spans 8 tiers up to 1T Singularity with beyond-1T multiplier', () => {
  assert.equal(tiers.length, 8);
  assert.deepEqual(tiers.map((t) => t.name), [
    'Ice', 'Aurora', 'Solar', 'Titan', 'Pulsar', 'Supernova', 'Quasar', 'Singularity',
  ]);
  const boundaries = [
    [0, 'Ice', 0],
    [1, 'Ice', 1],
    [1e8 - 1, 'Ice', 1],
    [1e8, 'Aurora', 2],
    [1e9, 'Solar', 3],
    [1e10, 'Titan', 4],
    [5e10, 'Pulsar', 5],
    [1e11, 'Supernova', 6],
    [5e11, 'Quasar', 7],
    [1e12, 'Singularity', 8],
    [3.45e12, 'Singularity', 8],
  ];
  for (const [tokens, name, level] of boundaries) {
    assert.equal(tierOf(tokens).name, name, `${tokens}`);
    assert.equal(awards([row('2026-04-01', tokens)], '2026-04').level, level, `level ${tokens}`);
    const s = strengthOf(tokens);
    assert.ok(Number.isFinite(s) && s >= 0 && s <= 1, `strengthOf(${tokens}) = ${s}`);
  }
  assert.equal(singularityMultiplier(1e12), null);
  assert.equal(singularityMultiplier(1.09e12), 1.0);
  assert.equal(singularityMultiplier(2.39e12), 2.3);
  assert.equal(formatTierLabel('Singularity', 1e12), 'Singularity');
  assert.equal(formatTierLabel('Singularity', 2.39e12), 'Singularity ×2.3');
  assert.equal(formatTierLabel('奇点', 1.5e12), '奇点 ×1.5');
  assert.ok(strengthOf(1e12) < strengthOf(1e13));
  assert.equal(cardWords(translator('en')).tiers.length, 8);
  assert.equal(cardWords(translator('zh-Hans')).tiers[7], '奇点');
});

test('Daily achievements (6) track spikes and same-weekend Sat+Sun burner across boundaries', () => {
  // 2026-01-31 is Saturday, 2026-02-01 is Sunday.
  const rows = [
    row('2026-01-31', 1.2e8),
    row('2026-02-01', 1.5e8),
    row('2026-02-05', 1.1e9),
    row('2026-02-10', 1.2e10),
    row('2026-02-12', 5.5e10),
  ];
  const feb = awards(rows, '2026-02');
  assert.equal(badge(feb, 'ignition').earned, true);
  assert.equal(badge(feb, 'ignition').earnedDate, '2026-02-01');
  assert.equal(badge(feb, 'surge').earned, true);
  assert.equal(badge(feb, 'giga_day').earned, true);
  assert.equal(badge(feb, 'giga_day').earnedDate, '2026-02-05');
  assert.equal(badge(feb, 'ten_b_day').earned, true);
  assert.equal(badge(feb, 'ten_b_day').earnedDate, '2026-02-10');
  assert.equal(badge(feb, 'overdrive').earned, true);
  assert.equal(badge(feb, 'overdrive').earnedDate, '2026-02-12');
  assert.equal(badge(feb, 'weekend_burner').earned, true);
  assert.equal(badge(feb, 'weekend_burner').earnedDate, '2026-02-01');

  // Sat & Sun from DIFFERENT weekends do NOT earn weekend_burner.
  const splitWeekend = awards([
    row('2026-02-07', 2e8), // Saturday
    row('2026-02-15', 2e8), // Next week's Sunday
  ], '2026-02');
  assert.equal(badge(splitWeekend, 'weekend_burner').earned, false);
  assert.equal(badge(splitWeekend, 'weekend_burner').progress, 0.5);
});

test('Weekly achievements (6) use ISO Mon-Sun weeks, perfect week, and adjacent double-up', () => {
  // Week 1: Mon 2026-03-02 .. Sun 2026-03-08 (all 7 days, total 300M)
  const week1 = Array.from({ length: 7 }, (_, i) => row(addDays('2026-03-02', i), i === 6 ? 6e7 : 4e7));
  // Week 2: Mon 2026-03-09 .. Tue 2026-03-10 (total 700M -> >= 2x 300M AND >= 500M)
  const week2 = [row('2026-03-09', 4e8), row('2026-03-10', 3e8)];
  // Week 4 (non-adjacent!): Mon 2026-03-23 (120B total)
  const week4 = [row('2026-03-23', 1.2e11)];

  const res = awards([...week1, ...week2, ...week4], '2026-03');
  assert.equal(badge(res, 'week_100m').earned, true);
  assert.equal(badge(res, 'week_1b').earned, true);
  assert.equal(badge(res, 'week_10b').earned, true);
  assert.equal(badge(res, 'week_100b').earned, true);
  assert.equal(badge(res, 'perfect_week').earned, true);
  assert.equal(badge(res, 'perfect_week').earnedDate, '2026-03-08');
  assert.equal(badge(res, 'double_up_week').earned, true);
  assert.equal(badge(res, 'double_up_week').earnedDate, '2026-03-10');

  // Double-Up requires >= 500M AND immediately preceding week.
  const tooSmall = awards([row('2026-03-02', 1e8), row('2026-03-09', 3e8)], '2026-03');
  assert.equal(badge(tooSmall, 'double_up_week').earned, false);
  const skippedWeek = awards([row('2026-03-02', 2e8), row('2026-03-16', 1e9)], '2026-03');
  assert.equal(badge(skippedWeek, 'double_up_week').earned, false);

  // 7 consecutive days spanning Thu..Wed do NOT form a Mon-Sun perfect_week.
  const crossWeek = Array.from({ length: 7 }, (_, i) => row(addDays('2026-01-01', i), 1e6));
  const crossRes = awards(crossWeek, '2026-01');
  assert.equal(badge(crossRes, 'momentum').earned, true);
  assert.equal(badge(crossRes, 'perfect_week').earned, false);
});

test('Threshold streaks (4) require consecutive days each meeting the daily token floor', () => {
  const rows7x100m = Array.from({ length: 7 }, (_, i) => row(addDays('2026-01-28', i), 1.1e8));
  const res1 = awards(rows7x100m, '2026-02'); // spans Jan->Feb boundary!
  assert.equal(badge(res1, 'streak_100m_7d').earned, true);
  assert.equal(badge(res1, 'streak_100m_7d').earnedDate, '2026-02-03');

  // One day below 100M breaks the threshold streak even if active every day.
  const dipped = rows7x100m.map((r, i) => (i === 3 ? { ...r, total: 9.9e7 } : r));
  const dippedRes = awards(dipped, '2026-02');
  assert.equal(badge(dippedRes, 'streak_100m_7d').earned, false);
  assert.equal(badge(dippedRes, 'streak_100m_7d').current, 3);
  assert.equal(badge(dippedRes, 'momentum').earned, true);

  // 1B x 3d, 1B x 5d, 10B x 3d
  const power = [
    row('2026-04-01', 1.2e9),
    row('2026-04-02', 1.5e9),
    row('2026-04-03', 1.1e10),
    row('2026-04-04', 1.2e10),
    row('2026-04-05', 1.0e10),
  ];
  const powerRes = awards(power, '2026-04');
  assert.equal(badge(powerRes, 'streak_1b_3d').earned, true);
  assert.equal(badge(powerRes, 'streak_1b_3d').earnedDate, '2026-04-03');
  assert.equal(badge(powerRes, 'streak_1b_5d').earned, true);
  assert.equal(badge(powerRes, 'streak_1b_5d').earnedDate, '2026-04-05');
  assert.equal(badge(powerRes, 'streak_10b_3d').earned, true);
  assert.equal(badge(powerRes, 'streak_10b_3d').earnedDate, '2026-04-05');
});

test('Consistency & Rhythm (5) and Milestones (5) evaluate full history including lifetimeTotal', () => {
  const hundredDays = Array.from({ length: 100 }, (_, i) => row(addDays('2026-01-01', i), 1e10));
  // 100 days x 10B = 1T lifetime! View only the final day:
  const lastDay = addDays('2026-01-01', 99);
  const res = awards(hundredDays, lastDay);
  assert.equal(res.periodTotal, 1e10);
  assert.equal(res.level, 4); // Period level is Titan
  assert.equal(res.lifetimeTotal, 1e12);
  assert.equal(res.lifetimeLevel, 8); // Lifetime level is Singularity
  assert.equal(badge(res, 'momentum').earned, true);
  assert.equal(badge(res, 'fortnight').earned, true);
  assert.equal(badge(res, 'iron_month').earned, true);
  assert.equal(badge(res, 'century_flame').earned, true);
  assert.equal(badge(res, 'century_flame').earnedDate, lastDay);
  for (const id of ['titan', 'pulsar', 'supernova', 'quasar', 'singularity']) {
    assert.equal(badge(res, id).earned, true, id);
  }

  // Comeback: 2 inactive days does NOT unlock; 3 inactive days followed by >=1B unlocks.
  const gap2 = awards([row('2026-04-01', 5e7), row('2026-04-04', 1.2e9)], '2026-04');
  assert.equal(badge(gap2, 'comeback').earned, false);
  const gap3 = awards([row('2026-04-01', 5e7), row('2026-04-05', 1.2e9)], '2026-04');
  assert.equal(badge(gap3, 'comeback').earned, true);
  assert.equal(badge(gap3, 'comeback').earnedDate, '2026-04-05');
});

test('Efficiency, ROI & Craft (11) compute models, tools, cache hit, savings, value, reasoning, output and dual-wield', () => {
  const models = ['claude-opus-4-6', 'claude-sonnet-4-6', 'gpt-5.4', 'gpt-5.2', 'gemini-3.1-pro', 'kimi-k3.1-pro'];
  const tools = ['codex', 'claude', 'kimi', 'antigravity', 'opencode'];
  const rows = [
    // Heavy priced Claude Opus row with ~98% cache hit on prompt tokens and large API value + savings + output + reasoning
    row('2026-04-01', 5e8, {
      source: 'claude',
      model: 'claude-opus-4-6',
      cache: 4.35e8, // prompt = 5e8 - 5.5e7 = 4.45e8 -> hit = 97.75%, net savings > $1,900
      output: 5.5e7, // >= 50M output -> output_forge, value > $1,600
      write: 0,
      reasoning: 1.2e7, // >= 10M reasoning -> deep_thinker
    }),
    // Second tool >= 30% share -> dual_wield, plus high API value to cross $10K Whale
    row('2026-04-02', 4.5e8, {
      source: 'codex',
      model: 'gpt-5.4-pro', // $30/M input, $180/M output, $3/M cacheRead
      cache: 3.9e8,
      output: 5e7, // 50M * $180/M = $9,000 + $1,170 cacheRead + $300 input > $10,000!
      write: 0,
    }),
    // Additional named models & tools for collector (6) & fleet_admiral (5)
    ...models.slice(2).map((m, i) => row('2026-04-03', 1e6, { source: tools[i + 1] ?? 'opencode', model: m })),
    row('2026-04-03', 1e6, { source: 'opencode', model: 'claude-sonnet-4-6' }),
  ];
  const res = awards(rows, '2026-04');
  for (const id of [
    'polyglot', 'collector', 'orbit', 'fleet_admiral',
    'cache_wizard', 'cache_god', 'value_1k', 'value_10k',
    'deep_thinker', 'output_forge', 'dual_wield',
  ]) {
    assert.equal(badge(res, id).earned, true, `expected ${id} earned`);
  }

  // Unpriced fallback for cache_god: >=97% cache hit & >=1B cached tokens
  const unpriced = awards([
    row('2026-04-01', 1.2e9, { source: 'antigravity', model: 'other', cache: 1.16e9, output: 1e7, write: 0 }),
  ], '2026-04');
  assert.equal(badge(unpriced, 'cache_wizard').earned, true);
  assert.equal(badge(unpriced, 'cache_god').earned, true);
  assert.equal(badge(unpriced, 'value_1k').earned, false);
});

test('Showcase picks top 6 rarest unlocked badges with foundational fallback and stays local-only', () => {
  const empty = awards([], '2026-04');
  assert.equal(empty.unlockedCount, 0);
  assert.equal(empty.totalCount, 37);
  assert.deepEqual(empty.showcase.map((b) => b.id), ['ignition', 'polyglot', 'orbit', 'surge', 'momentum', 'titan']);

  // Unlock a mythic badge (overdrive) + daily/weekly badges -> mythic appears first in showcase.
  const big = awards([row('2026-04-01', 6e10)], '2026-04');
  const showcase = pickShowcase(big.achievements);
  assert.equal(showcase.length, 6);
  assert.equal(showcase[0].rarity, 'mythic');
  assert.ok(showcase.some((b) => b.id === 'overdrive'));

  // Category filter helper covers every badge cleanly.
  assert.equal(CATEGORY_FILTERS.length, 7);
  assert.equal(big.achievements.filter((b) => matchesFilter(b, 'streaks')).length, 9);
  assert.equal(big.achievements.filter((b) => matchesFilter(b, 'unlocked')).length, big.unlockedCount);

  // Privacy: submission() strips awards completely.
  const payload = submission({ period: '2026-04', total: 6e10, partial: false, awards: big }, 'Private');
  assert.deepEqual(Object.keys(payload).sort(), ['period', 'thousands', 'tier']);
});

test('showAwards renders tier header, counter, filter pills and progress bars cleanly', () => {
  const makeEl = (tag) => ({
    tag,
    className: '',
    dataset: {},
    style: {},
    attrs: {},
    children: [],
    textContent: '',
    setAttribute(k, v) { this.attrs[k] = v; },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = [...nodes]; },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        if (!n || typeof n !== 'object') return;
        if (n.tag === sel) out.push(n);
        for (const c of n.children ?? []) walk(c);
      };
      walk(this);
      return out;
    },
  });
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: makeEl };
  try {
    const host = makeEl('div');
    const res = awards([row('2026-04-01', 2.4e12)], '2026-04');
    showAwards(host, res, res.periodTotal, translator('en'));
    assert.equal(host.dataset.level, '8');
    const head = host.children[0];
    assert.match(head.children[0].children[0].textContent, /LV 8\s+\/\s+SINGULARITY ×2\.4/);
    assert.equal(head.children[0].children[1].textContent, `${res.unlockedCount} / 37`);
    const buttons = host.children[1].querySelectorAll('button');
    assert.equal(buttons.length, 7);
    // Click "Unlocked" filter pill and verify grid updates.
    buttons[1].onclick();
    assert.equal(host.dataset.filter, 'unlocked');
    assert.equal(host.children[2].children.length, res.unlockedCount);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});
