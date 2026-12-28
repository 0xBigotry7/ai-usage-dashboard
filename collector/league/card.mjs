import { writeOn } from './atlas/language.mjs';

// The share card. The sky is the usage: one curtain of light per model, its rays
// drawn from the days, and the form of the aurora set by the tier. The more tokens,
// the closer it comes: a quiet arc on the horizon, a band winding toward you, a
// storm that curls above, and at the top a sky whose rays all meet overhead.
// Everything follows from the numbers, so the same usage always gives the same card.
const TAU = Math.PI * 2;
const DAY = 86400000;
const FONT = '-apple-system, "SF Pro Display", "PingFang SC", "Segoe UI", "Microsoft YaHei", Roboto, "Noto Sans CJK SC", sans-serif';
const INK = '#f4f6fb', SOFT = '#a9b3c9', DIM = '#7f89a0', LINE = '#ffffff1f';

const clamp = (v) => Math.min(1, Math.max(0, v));
const ramp = (v, from, to) => clamp((v - from) / (to - from));

// `ink` marks the models in the list. `sky` holds a curtain's color at its hem, in
// its body and at its top. Models take both in order.
export const tiers = [
  {
    from: 1, name: 'Ice', ink: ['#7fdcff', '#8ea2ff', '#c4f3ff'], night: ['#0a1428', '#081022', '#060a15'],
    sky: [['#d8fbff', '#49c4ff', '#2b5dff'], ['#c9d8ff', '#6f86ff', '#5a3dff'], ['#ffffff', '#8fe9ff', '#3aa0ff'], ['#bcd0ff', '#5b7cff', '#3a3cff']],
    pitch: 0.36, height: 470, focal: 900, tall: [0.3, 1.7], strands: [1, 2], light: [0.16, 4], purity: 0.62, soft: 0,
  },
  {
    from: 1e8, name: 'Aurora', ink: ['#3dffa8', '#9d7bff', '#35d6ff'], night: ['#06182a', '#070f22', '#060a15'],
    sky: [['#dcffe6', '#25f59a', '#1b7cff'], ['#b8ffe9', '#5a7dff', '#b03cff'], ['#d6fbff', '#1fd8e8', '#3b5bff'], ['#f4ffcf', '#9dff4f', '#1fcf8a']],
    pitch: 0.62, height: 375, focal: 700, tall: [0.7, 1.5], strands: [1, 2], light: [0.17, 3], purity: 0.62, soft: 0,
  },
  {
    from: 1e9, name: 'Solar', ink: ['#f0a262', '#e0596b', '#c06fae'], night: ['#1a0d18', '#110a17', '#090710'],
    sky: [['#fff0c4', '#e08a3c', '#b01c36'], ['#ffdcc4', '#d5404c', '#7a1a58'], ['#ffdbe4', '#b8508f', '#4d2a86'], ['#f8ffd2', '#c9b04a', '#b8402c']],
    pitch: 0.66, height: 400, focal: 700, tall: [0.8, 2.4], strands: [1, 2], light: [0.2, 2.6], purity: 0.45, soft: 0.12,
  },
  {
    from: 1e10, name: 'Titan', ink: ['#d872c6', '#58d6a4', '#e3b46c'], night: ['#140d2a', '#0c091f', '#070612'],
    sky: [['#ffe4f4', '#c44aae', '#4d2ba0'], ['#e6ffee', '#2fcf8e', '#7d2f9e'], ['#fff0d2', '#d49a4c', '#a02c62'], ['#e2ecff', '#4a80dc', '#5a34b0']],
    pitch: 0.98, height: 478, focal: 540, tall: [2.6, 6], strands: [2, 3], light: [0.36, 1.5], purity: 0.25, soft: 0.2,
  },
  {
    from: 5e10, name: 'Pulsar', ink: ['#56c8ff', '#a87dff', '#6effec'], night: ['#071430', '#0a0c24', '#050611'],
    sky: [['#e0fbff', '#2cd4ff', '#3b3dff'], ['#f0e4ff', '#8f5aff', '#2238b8'], ['#dcfff8', '#2df0d4', '#1d6bff'], ['#ffffff', '#7bb2ff', '#6228d8']],
    pitch: 0.84, height: 445, focal: 600, tall: [1.8, 4.4], strands: [2, 3], light: [0.28, 1.8], purity: 0.38, soft: 0.14,
  },
  {
    from: 1e11, name: 'Supernova', ink: ['#ffd166', '#ff6b7a', '#ff9e44'], night: ['#221015', '#150914', '#09050d'],
    sky: [['#fffbe0', '#ffb838', '#c8203a'], ['#ffe6ee', '#ff4f79', '#6e1678'], ['#fff2cc', '#ff7b29', '#8a1848'], ['#e8f8ff', '#6cc8ff', '#a82868']],
    pitch: 0.9, height: 460, focal: 580, tall: [2.2, 5.2], strands: [2, 3], light: [0.3, 1.7], purity: 0.3, soft: 0.18,
  },
  {
    from: 5e11, name: 'Quasar', ink: ['#c77dff', '#3ef4d8', '#ff85d0'], night: ['#13092b', '#081124', '#050510'],
    sky: [['#f6e8ff', '#b54cff', '#2b189e'], ['#dcfffb', '#1ce8c8', '#4228c8'], ['#ffe4f6', '#f24cb2', '#4c1a9c'], ['#eef4ff', '#6ea4ff', '#8a2be2']],
    pitch: 0.96, height: 472, focal: 550, tall: [2.8, 6.2], strands: [2, 3], light: [0.34, 1.55], purity: 0.28, soft: 0.22,
  },
  {
    from: 1e12, name: 'Singularity', ink: ['#ffe5a0', '#b892ff', '#ffffff'], night: ['#0d0a1a', '#080612', '#030308'],
    sky: [['#ffffff', '#ffd06b', '#8e2de2'], ['#fff6dc', '#f59f3d', '#3a1c71'], ['#f0e6ff', '#9d6bff', '#141e61'], ['#e8fbff', '#7ce8ff', '#7a28cb']],
    pitch: 1.04, height: 486, focal: 520, tall: [3.2, 6.8], strands: [2, 3], light: [0.36, 1.45], purity: 0.24, soft: 0.24,
  },
];
export const tierOf = (total) => tiers.findLast((tier) => total >= tier.from) ?? tiers[0];

/** Beyond 1T (Singularity), returns the floored ×N.N multiplier so power users never hit a ceiling. */
export const singularityMultiplier = (total) => (total > 1e12 ? Math.floor((total / 1e12) * 10) / 10 : null);

/** Formats a tier name, appending ×N.N beyond 1T. */
export function formatTierLabel(name, total) {
  const mult = singularityMultiplier(total);
  return mult === null ? name : `${name} ×${mult.toFixed(1)}`;
}

/** How far a total has come inside its tier, 0 to 1. Every tenfold counts the same. */
export function strengthOf(total) {
  const tier = tierOf(total);
  const from = Math.log10(Math.max(1e5, tier.from));
  const to = Math.log10(tiers[tiers.indexOf(tier) + 1]?.from ?? 1e14);
  return clamp((Math.log10(Math.max(1, total)) - from) / (to - from));
}

// Where the hem of a model's curtain runs, seen from above: x to the right, z away
// from you, s from one end of the curtain to the other.
const paths = {
  Ice: (k, seed, strength) => (s) => {
    const x = (s - 0.5) * (3.5 + 10 * strength);
    return [x, 4.3 + k * 1.1 + 0.1 * x * x * (0.5 + 0.5 * Math.sin(seed)) + 0.55 * Math.sin(x * 0.9 + seed + k * 1.9) + 0.16 * Math.sin(x * 2.7 + seed * 2 + k)];
  },
  Aurora: (k, seed) => (s) => {
    const swing = 0.675 + 1.725 * Math.sin(s * 3.1);
    return [
      swing * Math.sin(s * (8.5 + (seed % 3)) + seed + k * 0.75) + (k - 1) * 0.55 + 0.12 * Math.sin(s * 37 + k),
      8.5 - 7.7 * s ** 0.8 + 0.55 * Math.cos(s * 13 + seed + k),
    ];
  },
  Solar: (k, seed) => (s) => {
    const angle = s * TAU * 1.3 + 2.2 + (seed % 1.6) + k * 0.5, radius = 0.35 + 2 * s;
    return [
      radius * Math.cos(angle) * 1.05 + 0.1 * Math.sin(angle * 4 + k),
      3 + k * 0.35 + radius * Math.sin(angle) * 0.95 + 0.08 * Math.sin(angle * 7 + seed),
    ];
  },
  Titan: (k, seed) => (s) => {
    const x = (s - 0.5) * (5.4 - k * 0.5);
    return [
      x + 0.5 * Math.cos(x * 2.3 + seed + k),
      0.95 + k * 0.27 - 0.15 * x * x + 0.36 * Math.sin(x * (1.7 + 0.25 * k) + seed + k * 1.7) + 0.13 * Math.sin(x * 4.3 + seed * 2 + k),
    ];
  },
  Pulsar: (k, seed) => (s) => {
    const side = k % 2 ? 1 : -1;
    const t = (s - 0.5) * 2;
    const pulse = 0.42 * Math.sin(s * TAU * 3 + seed + k * 1.3);
    return [
      side * (0.45 + 2.4 * Math.abs(t)) * Math.sign(t || 1) + pulse,
      1.6 + k * 0.32 + 1.45 * t * t + 0.35 * Math.cos(s * TAU * 2 + seed * 1.5 + k),
    ];
  },
  Supernova: (k, seed) => (s) => {
    const angle = s * TAU * 1.6 + seed + k * 0.85;
    const shell = 0.65 + 1.85 * s + 0.32 * Math.sin(angle * 3 + seed + k);
    return [
      shell * Math.cos(angle) * 1.12,
      2.35 + k * 0.26 + shell * Math.sin(angle) * 0.72 + 0.14 * Math.cos(angle * 5 + seed),
    ];
  },
  Quasar: (k, seed) => (s) => {
    const phase = s * TAU * 2.4 + seed + k * Math.PI * 0.5;
    const taper = 0.35 + 1.95 * (1 - 0.55 * s);
    return [
      taper * Math.sin(phase) + (k - 1.5) * 0.28 + 0.14 * Math.sin(phase * 3),
      5.4 - 4.7 * s ** 0.92 + 0.48 * Math.cos(phase) + k * 0.18,
    ];
  },
  Singularity: (k, seed) => (s) => {
    const angle = s * TAU * 2.1 + seed + k * (TAU / 4);
    const orbit = 0.55 + 2.15 * Math.sqrt(s) + 0.18 * Math.sin(angle * 4 - seed);
    return [
      orbit * Math.cos(angle) * 1.18,
      1.85 + k * 0.2 + orbit * Math.sin(angle) * 0.62 - 0.12 * orbit * orbit * 0.18,
    ];
  },
};

function blend(context, box, colors) {
  const gradient = context.createLinearGradient(...box);
  colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
  return gradient;
}
function layer(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

/** Smooth noise from 0 to 1 that repeats after `period`. */
function noise(seed) {
  const at = (i) => { const v = Math.sin(i * 127.1 + seed * 311.7) * 43758.5453; return v - Math.floor(v); };
  return (x, period) => {
    const i = Math.floor(x), f = x - i, ease = f * f * (3 - 2 * f);
    return at(i % period) * (1 - ease) + at((i + 1) % period) * ease;
  };
}

// The days as a smooth line from 0 to 1. A long period becomes 36 equal parts: a
// year of single days is only noise.
export function rhythm(days, start, span) {
  const parts = Math.min(span, 36), sums = Array(parts).fill(0);
  for (const [date, tokens] of days) {
    const day = (Date.parse(date) - Date.parse(start)) / DAY;
    sums[Math.min(parts - 1, Math.max(0, Math.floor((day / span) * parts)))] += tokens;
  }
  const peak = Math.max(1, ...sums), level = sums.map((v) => Math.sqrt(v / peak));
  return (s) => {
    const x = s * parts;
    let sum = 0, weight = 0;
    for (let i = Math.floor(x) - 4; i <= Math.floor(x) + 4; i++) {
      const near = Math.exp(-((x - i - 0.5) ** 2) / 1.7);
      sum += near * level[((i % parts) + parts) % parts];
      weight += near;
    }
    return sum / weight;
  };
}

// The light along one ray, from the hem up, in linear light: a bright edge, then a
// slow fade into the color of the top.
function rayOf(colors, soft) {
  const [hem, body, top] = colors.map((hex) => [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255) ** 2.2));
  const ray = new Float32Array(257 * 3);
  for (let i = 0; i <= 256; i++) {
    const v = i / 256, low = clamp(v / 0.09), high = ramp(v, 0.16, 0.66);
    const edge = clamp(v / (0.018 + 0.16 * soft)) ** (1 + soft);
    const glow = edge * (0.9 * (1 - 0.85 * soft) * Math.exp(-v * 16) + (0.62 + 0.3 * soft) * Math.exp(-v * 3.1)) * (1 - v) ** 0.8;
    for (let n = 0; n < 3; n++) {
      const base = hem[n] * 0.5 * (1 - low) + body[n] * (0.5 + 0.5 * low);
      ray[i * 3 + n] = glow * (base * (1 - high) + top[n] * high * 1.25);
    }
  }
  return ray;
}

// Light is added up as numbers and exposed once at the end, as a camera would.
// Drawn straight onto the canvas, crossing curtains would burn out to white.
function drawSky(context, data, view, width, quiet) {
  const tier = tierOf(data.total), strength = strengthOf(data.total), seed = data.total % 997;
  const { height, zoom } = view, sum = new Float32Array(width * height * 3);
  const sin = Math.sin(tier.pitch), cos = Math.cos(tier.pitch), focal = tier.focal * zoom, horizon = tier.height * zoom + view.top;
  // Close enough together that the rays of a far, stretched curtain leave no gaps.
  const steps = 11000;
  const project = (x, y, z) => {
    const far = Math.max(0.12, y * sin + z * cos);
    return [view.middle + (focal * x) / far, horizon - (focal * (y * cos - z * sin)) / far, 1 / far];
  };
  const between = ([from, to]) => from + (to - from) * strength;
  const beat = rhythm(data.days, data.start, data.span), strands = Math.round(between(tier.strands));

  data.models.slice(0, 4).forEach((model, k) => {
    const ray = rayOf(tier.sky[k], tier.soft), share = Math.sqrt(model.tokens / data.total);
    for (let strand = 0; strand < strands; strand++) {
      const path = paths[tier.name](k, (seed / 997) * TAU + strand * 0.22, strength), wave = noise(seed + k * 17 + strand * 5);
      let [lastX, lastZ] = path(0);
      for (let i = 1; i <= steps; i++) {
        const s = i / steps, [x, z] = path(s), length = Math.hypot(x - lastX, z - lastZ);
        lastX = x; lastZ = z;
        const fine = 0.5 * wave(s * 90, 90) + 0.3 * wave(s * 240 + 7, 240) + 0.2 * wave(s * 640 + 3, 640);
        const patch = wave(s * 11 + 5, 11), veil = patch * (1 - tier.soft) + tier.soft * 1.25 * patch * patch * (0.5 + wave(s * 5 + 2, 5));
        const end = clamp(Math.min(s / 0.16, (1 - s) / 0.12)), fade = end * end * (3 - 2 * end);
        const tall = between(tier.tall) * (0.55 + 0.45 * share) * (0.3 + 0.45 * beat(s) + 0.55 * fine) * (0.55 + 0.8 * veil) * (0.4 + 0.6 * fade);
        // In the two strongest skies every ray starts at its own height.
        const foot = 1 + 0.5 * tier.soft * wave(s * 130 + 9, 130) * wave(s * 37 + 1, 37);
        const [ax, ay, near] = project(x, foot, z), [bx, by] = project(x, foot + tall, z);
        const pixels = Math.min(1400, Math.ceil(Math.hypot(bx - ax, by - ay)));
        if (pixels < 2 || Math.max(ax, bx) < -300 || Math.min(ax, bx) > width + 300) continue;
        const gain = (strand ? 0.45 : 1) * fade * length * focal * Math.min(near, 2.2) * (0.1 + 1.9 * fine * fine) * (0.25 + 1.1 * veil) * (0.5 + 0.5 * share);
        const wind = 0.16 * (veil - 0.5);
        for (let p = 0; p < pixels; p++) {
          const v = p / pixels, bend = wind * v * v;
          const px = ax + (bx - ax) * v + (by - ay) * bend, py = ay + (by - ay) * v - (bx - ax) * bend;
          const left = Math.floor(px), top = Math.floor(py);
          if (left < 0 || left >= width - 1 || top < 0 || top >= height - 1) continue;
          const fx = px - left, fy = py - top, at = (top * width + left) * 3, below = at + width * 3, from = Math.floor(v * 256) * 3;
          for (let n = 0; n < 3; n++) {
            const light = gain * ray[from + n];
            sum[at + n] += light * (1 - fx) * (1 - fy);
            sum[at + 3 + n] += light * fx * (1 - fy);
            sum[below + n] += light * (1 - fx) * fy;
            sum[below + 3 + n] += light * fx * fy;
          }
        }
      }
    }
  });

  const sky = layer(width, height), pen = sky.getContext('2d'), image = pen.createImageData(width, height);
  const exposure = tier.light[0] * tier.light[1] ** strength;
  for (let i = 0, pixel = 0; i < sum.length; i += 3, pixel++) {
    const top = Math.max(sum[i], sum[i + 1], sum[i + 2]);
    if (!top) continue;
    // Taking out part of what all three share keeps crossing colors from turning white.
    const pale = tier.purity * Math.min(sum[i], sum[i + 1], sum[i + 2]);
    const lit = (1 - Math.exp(-top * exposure)) * quiet(pixel % width, Math.floor(pixel / width)), white = Math.max(0, lit - 0.86) * 2;
    for (let n = 0; n < 3; n++) {
      const color = ((sum[i + n] - pale) / (top - pale)) * lit;
      image.data[pixel * 4 + n] = 255 * (color + (lit - color) * white) ** (1 / 2.2);
    }
    image.data[pixel * 4 + 3] = 255;
  }
  pen.putImageData(image, 0, 0);

  // The glow is the same light, shrunk and stretched back. Safari has no canvas blur.
  context.save();
  context.globalCompositeOperation = 'lighter';
  context.imageSmoothingQuality = 'high';
  context.drawImage(sky, 0, 0);
  let small = sky;
  for (const [step, gain] of [[2, 0.08], [4, 0.1], [8, 0.13], [16, 0.17], [32, 0.2], [64, 0.2]]) {
    const next = layer(width / step, height / step), shrink = next.getContext('2d');
    shrink.imageSmoothingQuality = 'high';
    shrink.drawImage(small, 0, 0, next.width, next.height);
    small = next;
    context.globalAlpha = Math.min(1, gain * (0.35 + 0.08 * tiers.indexOf(tier) + 0.4 * strength));
    context.drawImage(small, 0, 0, width, height);
  }
  context.restore();
}

function drawStars(context, seed, width, height) {
  const wave = noise(seed);
  context.save();
  context.fillStyle = '#ffffff';
  for (let i = 0; i < 130; i++) {
    const size = wave(i * 3, 9999), y = wave(i * 3 + 2, 9999) * height;
    context.globalAlpha = (0.12 + 0.5 * size * size) * (1 - (y / height) * 0.8);
    context.beginPath();
    context.arc(wave(i * 3 + 1, 9999) * width, y, 0.7 + 1.1 * size, 0, TAU);
    context.fill();
  }
  context.restore();
}

const RARITY_COLORS = {
  common: ['#b6fffa', '#7199ff', '#efe6ff', '#7964da', '#83f5f1'],
  rare: ['#a8fff0', '#3df5b0', '#70d6ff', '#2563eb', '#6effec'],
  epic: ['#ffe0f7', '#d872c6', '#a855f7', '#6d28d9', '#f472b6'],
  mythic: ['#fff8dc', '#ffd166', '#ff8c42', '#e040fb', '#ffe5a0'],
};
const BADGE_GEOMETRY = {
  ignition: { sides: 5, twist: 0.87, center: 'star' },
  surge: { sides: 4, twist: 0.92, center: 'bolt' },
  giga_day: { sides: 6, twist: 0.84, center: 'bolt' },
  ten_b_day: { sides: 8, twist: 0.68, center: 'sun' },
  overdrive: { sides: 12, twist: 0.52, center: 'sun' },
  weekend_burner: { sides: 6, twist: 0.75, center: 'ring' },
  week_100m: { sides: 4, twist: 0.8, center: 'diamond' },
  week_1b: { sides: 6, twist: 0.72, center: 'diamond' },
  week_10b: { sides: 8, twist: 0.62, center: 'ring' },
  week_100b: { sides: 10, twist: 0.54, center: 'sun' },
  perfect_week: { sides: 7, twist: 0.78, center: 'star' },
  double_up_week: { sides: 5, twist: 0.95, center: 'bolt' },
  streak_100m_7d: { sides: 7, twist: 0.82, center: 'star' },
  streak_1b_3d: { sides: 5, twist: 0.9, center: 'bolt' },
  streak_1b_5d: { sides: 9, twist: 0.66, center: 'bolt' },
  streak_10b_3d: { sides: 11, twist: 0.56, center: 'sun' },
  momentum: { sides: 6, twist: 0.87, center: 'star' },
  fortnight: { sides: 8, twist: 0.74, center: 'ring' },
  iron_month: { sides: 10, twist: 0.6, center: 'ring' },
  century_flame: { sides: 12, twist: 0.48, center: 'sun' },
  comeback: { sides: 5, twist: 0.7, center: 'diamond' },
  titan: { sides: 10, twist: 0.55, center: 'star' },
  pulsar: { sides: 8, twist: 0.64, center: 'ring' },
  supernova: { sides: 12, twist: 0.5, center: 'sun' },
  quasar: { sides: 9, twist: 0.58, center: 'bolt' },
  singularity: { sides: 14, twist: 0.44, center: 'horizon' },
  polyglot: { sides: 3, twist: 0.87, center: 'diamond' },
  collector: { sides: 6, twist: 0.8, center: 'diamond' },
  orbit: { sides: 8, twist: 0.87, center: 'ring' },
  fleet_admiral: { sides: 10, twist: 0.72, center: 'ring' },
  cache_wizard: { sides: 6, twist: 0.92, center: 'star' },
  cache_god: { sides: 12, twist: 0.54, center: 'horizon' },
  value_1k: { sides: 4, twist: 0.76, center: 'diamond' },
  value_10k: { sides: 8, twist: 0.58, center: 'horizon' },
  deep_thinker: { sides: 7, twist: 0.7, center: 'ring' },
  output_forge: { sides: 5, twist: 0.84, center: 'bolt' },
  dual_wield: { sides: 4, twist: 0.94, center: 'bolt' },
};

// The achievement badges of the League page, drawn to stay clear at a small size.
function drawBadge(context, badgeOrIndex, x, y, size, earned) {
  const isObject = badgeOrIndex && typeof badgeOrIndex === 'object';
  const index = isObject ? 0 : badgeOrIndex;
  const legacySides = [5, 3, 8, 4, 6, 10][index % 6];
  const spec = isObject ? (BADGE_GEOMETRY[badgeOrIndex.id] ?? { sides: legacySides, twist: 0.82, center: 'star' })
    : { sides: legacySides, twist: index === 5 ? 0.55 : 0.87, center: 'star' };
  const rarity = isObject ? (badgeOrIndex.rarity ?? 'common') : 'common';
  const palette = earned ? (RARITY_COLORS[rarity] ?? RARITY_COLORS.common) : ['#4a5268', '#363d50', '#59627a', '#30364a', '#4a5268'];

  context.save();
  context.translate(x, y);
  context.scale(size / 300, size / 300);
  const color = blend(context, [-105, -123, 111, 114], palette);
  context.strokeStyle = context.fillStyle = color;
  for (let j = 0; j < 48; j++) {
    const u = j / 47;
    context.beginPath();
    for (let k = 0; k <= 240; k++) {
      const a = (k / 120) * Math.PI, angle = a + u * spec.twist;
      const radius = 87 + 23 * Math.cos(spec.sides * a + u * 2.4) + 16 * Math.sin(u * 6.28 + a * 2);
      context.lineTo(radius * Math.cos(angle), radius * Math.sin(angle));
    }
    context.lineWidth = j % 12 ? 1.5 : 3.2;
    context.globalAlpha = (0.32 + 0.56 * Math.cos(u * 7) ** 2) * (earned ? 1 : 0.6);
    context.stroke();
  }
  context.globalAlpha = earned ? 0.9 : 0.45;
  context.lineWidth = 2;
  context.beginPath();
  context.arc(0, 0, 134, 0, TAU);
  context.stroke();
  if (earned && (rarity === 'epic' || rarity === 'mythic')) {
    context.save();
    context.setLineDash([3, 7]);
    context.lineWidth = 3;
    context.beginPath();
    context.arc(0, 0, 142, 0, TAU);
    context.stroke();
    context.restore();
  }
  if (spec.center === 'diamond') {
    context.beginPath();
    for (let k = 0; k < 4; k++) {
      const a = (k * Math.PI) / 2, r = k % 2 ? 22 : 34;
      context.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    context.closePath();
    context.fill();
  } else if (spec.center === 'ring') {
    context.lineWidth = 5;
    context.beginPath();
    context.arc(0, 0, 22, 0, TAU);
    context.stroke();
    context.beginPath();
    context.arc(0, 0, 8, 0, TAU);
    context.fill();
  } else if (spec.center === 'bolt') {
    context.beginPath();
    for (const [bx, by] of [[4, -34], [-18, 4], [-2, 4], [-8, 34], [18, -4], [2, -4]]) context.lineTo(bx, by);
    context.closePath();
    context.fill();
  } else if (spec.center === 'sun') {
    context.beginPath();
    for (let k = 0; k < 16; k++) {
      const a = (k * Math.PI) / 8, r = k % 2 ? 15 : 34;
      context.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    context.closePath();
    context.fill();
  } else if (spec.center === 'horizon') {
    context.lineWidth = 4.5;
    context.beginPath();
    context.arc(0, 0, 26, 0, TAU);
    context.stroke();
    context.lineWidth = 2.5;
    context.beginPath();
    context.ellipse(0, 0, 44, 13, -0.32, 0, TAU);
    context.stroke();
    context.beginPath();
    context.arc(0, 0, 10, 0, TAU);
    context.fill();
  } else {
    context.beginPath();
    for (let k = 0; k < 8; k++) context.lineTo(Math.cos((k * Math.PI) / 4) * (k % 2 ? 7 : 31), Math.sin((k * Math.PI) / 4) * (k % 2 ? 7 : 31));
    context.fill();
  }
  context.restore();
}

const eastern = { 'zh-Hans': ['万亿', '亿', '万'], 'zh-Hant': ['兆', '億', '萬'], ja: ['兆', '億', '万'], ko: ['조', '억', '만'] };
/** A token count as [number, unit]. Cut, never rounded up: 99.99M is not yet 100M. */
export function amountOf(tokens, language = 'en') {
  const names = eastern[language];
  const units = names ? [[1e12, names[0]], [1e8, names[1]], [1e4, names[2]]] : [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
  const [size, unit] = units.find(([least]) => tokens >= least) ?? [1, ''];
  const digits = size === 1 || tokens >= size * 100 ? 0 : tokens >= size * 10 ? 1 : 2;
  return [(Math.floor(tokens / (size / 10 ** digits)) / 10 ** digits).toLocaleString('en-US'), unit];
}

/** A model id the way its maker writes it. An id of another form stays as it is. */
export function modelName(id) {
  const capital = (word) => word[0].toUpperCase() + word.slice(1);
  return id.replace(/-\d{8}$/, '')
    .replace(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/, (_, family, major, minor) => `Claude ${capital(family)} ${major}${minor ? '.' + minor : ''}`)
    .replace(/^gpt-([\d.]+)(?:-([a-z]+))?$/, (_, version, kind) => `GPT-${version}${kind ? ' ' + capital(kind) : ''}`)
    .replace(/^kimi-k/, 'Kimi K')
    .replace(/^gemini-([\d.]+)-([a-z]+)$/, (_, version, kind) => `Gemini ${version} ${capital(kind)}`);
}

// Light keeps back from the words: the title at the top and the number below.
// `lift` is how far the number moved up to make room for the title.
const above = (words) => (lift) => (x, y) => (0.16 + 0.84 * ramp(y, 60, 190)) * (1 - ramp(y + lift, words - 135, words + 35)) ** 1.5;
const beside = () => (x, y) => (0.16 + 0.84 * ramp(y, 60, 170)) * (0.03 + 0.97 * ramp(x, 690, 1080) ** 1.5) * (1 - ramp(y, 800, 900));
export const formats = {
  portrait: {
    width: 1080, height: 1440, margin: 72, column: 936, centered: true, stars: 700,
    sky: { height: 1000, middle: 540, top: 0, zoom: 1, quiet: above(735) },
    slack: 0, title: [98, 31], number: [842, 142], caption: 899, models: { y: 968, step: 56, size: 31, bar: 428, length: 250 },
    badges: { y: 1204, size: 138, label: 1312, font: 26 }, foot: [1348, 1393, 27],
  },
  square: {
    width: 1080, height: 1080, margin: 64, column: 952, centered: true, stars: 480,
    sky: { height: 760, middle: 540, top: -28, zoom: 0.8, quiet: above(520) },
    slack: 0, title: [88, 29], number: [606, 124], caption: 654, models: { y: 712, step: 48, size: 28, bar: 440, length: 250 },
    badges: { y: 893, size: 106, label: 975, font: 23 }, foot: [1000, 1040, 24],
  },
  wide: {
    width: 1600, height: 900, margin: 72, column: 700, centered: false, stars: 860,
    sky: { height: 900, middle: 1190, top: 40, zoom: 1.08, quiet: beside },
    slack: 0, title: [94, 30], number: [318, 150], caption: 374, models: { y: 458, step: 54, size: 29, bar: 322, length: 150 },
    // The lowest of the three, so a title also makes the number smaller.
    titled: { slack: 38, number: [352, 118], caption: 398, models: { y: 488, step: 53, size: 29, bar: 322, length: 150 } },
    badges: { y: 678, size: 104, label: 760, font: 22 }, foot: [806, 850, 25],
  },
};

/** The fixed texts of the card in one language, # for a number. `t` comes from translator(). */
export const cardWords = (t) => ({
  caption: t('tokens, cache reads included', 'token，含缓存读取'),
  sample: t('Sample data, not a real total', '示例数据，不是真实用量'),
  badges: t(['Ignition', 'Polyglot', 'Orbit', 'Surge', 'Momentum', 'Titan'], ['点火', '多面手', '多轨并行', '爆发', '持续燃烧', '百亿泰坦']),
  tiers: t(['Ice', 'Aurora', 'Solar', 'Titan', 'Pulsar', 'Supernova', 'Quasar', 'Singularity'],
    ['寒冰', '极光', '日冕', '百亿泰坦', '脉冲星', '超新星', '类星体', '奇点']),
  other: t('Other models', '其他模型'),
  days: t('Active days #', '活跃 # 天'),
  run: t('Longest run #', '最长连续 # 天'),
  partial: t('Partial logs', '日志不完整'),
  verdict: t('Verdict', '鉴定结果'),
  seal: t('Seriously assessed', '已严肃鉴定'),
});

// A poster can circulate independently of the report. Keep the currency
// explicit and avoid exposing a fee (even indirectly through a multiplier).
const usd = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
const amountUsd = amount => amount > 0 && amount < 0.01 ? '< USD 0.01' : 'USD ' + usd.format(amount);
export function valueNote(report, t) {
  if (!report?.total || report.partial || report.priced !== report.total ||
      !Number.isFinite(report.value)) return null;
  const api = (report.value > 0 && report.value < 0.01 ? 'API ' : 'API ≈ ') + amountUsd(report.value);
  const net = report.netCacheSavingsUsd;
  if (!Number.isFinite(net) || !net) return api;
  const label = net > 0 ? t('Net cache savings', '缓存净节省') : t('Net cache cost', '缓存净成本');
  return api + ' · ' + label + ' ' + amountUsd(Math.abs(net));
}

/**
 * Draws one card. `data`: total, start and span (days) of the period, days as
 * [date, tokens], models as { name, tokens } from most to least, badges as six
 * booleans, activeDays and run (days in a row) as numbers, period and title as texts,
 * optionally verdict (the title: label, name, line and seal, see titles.mjs) and
 * compare (one line about others), and optionally note, which replaces the days in the last line, sample and partial.
 */
export function drawCard(canvas, data, { format = 'portrait', language = 'en', words }) {
  const plain = formats[format], shape = data.verdict || data.compare ? { ...plain, ...plain.titled } : plain, tier = tierOf(data.total), { width, height, margin, models, badges } = shape;
  const right = margin + shape.column, middle = width / 2;
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  const font = (size, weight) => { context.font = `${weight} ${size}px ${FONT}`; };
  // Writes text, smaller when it would not fit the room it has.
  const write = (text, x, y, size, { color = INK, weight = 500, align = 'left', room = shape.column } = {}) => {
    font(size, weight);
    font(size * Math.min(1, room / Math.max(1, context.measureText(text).width)), weight);
    context.fillStyle = color;
    context.textAlign = align;
    writeOn(context, text, x, y);
  };
  // One line, or two of about the same length when it would become too small. The
  // break falls between words, and in Chinese and Japanese preferably after a mark.
  const wrap = (text, size) => {
    font(size, 500);
    const long = (part) => context.measureText(part).width;
    if (long(text) <= shape.column * 1.06) return [text];
    let best, at = 0;
    for (const { segment } of new Intl.Segmenter(language, { granularity: 'word' }).segment(text)) {
      at += segment.length;
      const first = text.slice(0, at).trimEnd(), rest = text.slice(at).trimStart();
      if (!rest || /^[\p{P}%]/u.test(rest) || long(first) > shape.column) continue;
      const cost = Math.abs(long(first) - long(rest)) - (/[,.;:،，。；：、]$/.test(first) ? shape.column * 0.5 : 0)
        // Keeps "December 9" and "2 号" together, and the second line at its size.
        + (/\d$/.test(first) || /[^,.;:،，。；：、]\s*$/.test(first) && /^\d/.test(rest) ? shape.column : 0) + (long(rest) > shape.column ? shape.column * 2 : 0);
      if (!best || cost < best.cost) best = { cost, parts: [first, rest] };
    }
    return best?.parts ?? [text];
  };
  // The name of the title with a small stamp beside it.
  const drawTitle = ({ label, name, seal }, y, size) => {
    const stamp = size * 0.58, gap = size * 0.45, rtl = /[\u0600-\u06ff]/.test(name);
    font(size * 0.8, 500);
    const labelWidth = context.measureText(label).width + gap;
    font(size, 650);
    const nameWidth = context.measureText(name).width;
    font(stamp, 600);
    const sealWidth = seal ? context.measureText(seal).width + stamp * 1.1 : 0;
    const whole = labelWidth + nameWidth + (seal ? gap + sealWidth : 0), start = shape.centered ? (width - whole) / 2 : margin;
    // From the reader's side: the label, the name, the stamp.
    const place = (from, length) => (rtl ? start + whole - from - length : start + from);
    write(label, place(0, labelWidth - gap), y, size * 0.8, { color: SOFT });
    write(name, place(labelWidth, nameWidth), y, size, { weight: 650, color: tier.ink[0] });
    if (!seal) return;
    const x = place(labelWidth + nameWidth + gap, sealWidth);
    context.save();
    context.globalAlpha = 0.75;
    context.strokeStyle = tier.ink[0];
    context.lineWidth = 1.5;
    context.beginPath();
    context.roundRect(x, y - size * 0.8, sealWidth, size, 6);
    context.stroke();
    write(seal, x + stamp * 0.55, y - size * 0.8 + size / 2 + stamp * 0.35, stamp, { color: tier.ink[0], weight: 600 });
    context.restore();
  };
  const bar = (x, y, length, color) => {
    context.fillStyle = color;
    context.beginPath();
    context.roundRect(x, y, length, 8, 4);
    context.fill();
  };

  context.fillStyle = blend(context, [0, 0, middle, height], tier.night);
  context.fillRect(0, 0, width, height);
  drawStars(context, data.total % 997, width, shape.stars);

  // The lines between the number and the models. They push the number up, so a card
  // without them keeps its place.
  const small = models.size - 3, lines = [], { verdict, compare } = data;
  if (compare) lines.push({ text: compare, size: small, step: small * 1.45, color: SOFT });
  if (verdict) {
    lines.push({ verdict, size: models.size + 3, step: models.size * (compare ? 2.1 : 1.9) });
    for (const text of wrap(verdict.line, small)) lines.push({ text, size: small, step: small * 1.5, color: SOFT });
  }
  const lift = lines.length ? lines.reduce((sum, { step }) => sum + step, 0) - shape.slack : 0;
  drawSky(context, data, shape.sky, width, shape.sky.quiet(lift));

  const [titleY, titleSize] = shape.title;
  context.save();
  context.translate(margin + 15, titleY - 11);
  context.fillStyle = tier.ink[0];
  for (let i = 0; i < 8; i++) { context.rotate(TAU / 8); context.fillRect(-1.6, 3, 3.2, 13); }
  context.restore();
  write(data.title, margin + 44, titleY, titleSize, { weight: 600, room: width * 0.42 });
  write(data.period, width - margin, titleY, titleSize - 2, { color: SOFT, align: 'right', room: width * 0.4 });

  const [numberY, numberSize] = shape.number, [number, unit] = amountOf(data.total, language), unitSize = numberSize * 0.437;
  font(numberSize, 600);
  const numberWidth = context.measureText(number).width;
  font(unitSize, 500);
  const unitWidth = unit ? context.measureText(unit).width + 14 : 0;
  const left = shape.centered ? (width - numberWidth - unitWidth) / 2 : margin - numberSize * 0.03;
  write(number, left, numberY - lift, numberSize, { weight: 600 });
  if (unit) write(unit, left + numberWidth + 14, numberY - lift, unitSize);
  write(data.sample ? words.sample : words.caption, shape.centered ? middle : margin, shape.caption - lift, models.size - 2,
    { color: data.sample ? tier.ink[0] : SOFT, align: shape.centered ? 'center' : 'left' });
  let lineAt = shape.caption - lift;
  for (const { verdict: title, text, size, step, color } of lines) {
    lineAt += step;
    if (title) drawTitle(title, lineAt, size);
    else write(text, shape.centered ? middle : margin, lineAt, size, { color, align: shape.centered ? 'center' : 'left' });
  }

  data.models.slice(0, 3).forEach((model, i) => {
    const y = models.y + i * models.step, x = margin + models.bar, share = model.tokens / data.total, [count, countUnit] = amountOf(model.tokens, language);
    context.fillStyle = tier.ink[i];
    context.beginPath();
    context.arc(margin + 9, y - models.size * 0.33, 9, 0, TAU);
    context.fill();
    write(model.name === 'other' ? words.other : modelName(model.name), margin + 36, y, models.size, { room: models.bar - 56 });
    bar(x, y - models.size * 0.45, models.length, LINE);
    bar(x, y - models.size * 0.45, Math.max(8, models.length * share), tier.ink[i]);
    write(count + (eastern[language] ? ' ' : '') + countUnit, right - models.size * 2.95, y, models.size, { weight: 600, align: 'right' });
    write(Math.floor(model.tokens * 100 / data.total) + '%', right, y, models.size - 2, { color: SOFT, align: 'right' });
  });

  const cell = shape.column / 6;
  const showcase = Array.isArray(data.badges) && data.badges.length && typeof data.badges[0] === 'object'
    ? data.badges.slice(0, 6)
    : words.badges.map((name, i) => ({ index: i, name, earned: Boolean(data.badges?.[i]) }));
  showcase.forEach((badge, i) => {
    const x = margin + cell * (i + 0.5);
    const won = Boolean(badge.earned);
    drawBadge(context, badge.id ? badge : (badge.index ?? i), x, badges.y, badges.size, won);
    write(badge.name, x, badges.label, badges.font, { color: won ? INK : DIM, align: 'center', room: cell - 10 });
  });

  const [lineY, footY, footSize] = shape.foot, level = formatTierLabel(words.tiers[tiers.indexOf(tier)], data.total);
  context.fillStyle = LINE;
  context.fillRect(margin, lineY, shape.column, 2);
  write(level, right, footY, footSize, { color: tier.ink[0], align: 'right' });
  const days = [words.days.replace('#', data.activeDays), words.run.replace('#', data.run)];
  const foot = [...(data.note ? [data.note] : days), data.partial && words.partial].filter(Boolean).join(' · ');
  write(foot, margin, footY, data.note ? footSize + 4 : footSize, {
    color: data.note ? INK : SOFT,
    weight: data.note ? 600 : 500,
    room: shape.column - context.measureText(level).width - 40,
  });

  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', [data.title, data.period, data.total.toLocaleString('en-US') + ' ' + words.caption, data.sample && words.sample, compare, verdict && `${verdict.label}: ${verdict.name}. ${verdict.line}`, level, foot].filter(Boolean).join(' · '));
}
