const themes = [
  ['#101724', '#b5ffdb', '#8b79ff', '#478ffe', '#f8faf4'],
  ['#251412', '#ffe8a0', '#f44e57', '#ff9348', '#fff3e3'],
  ['#091b30', '#d2faff', '#69a0ff', '#3ad8ef', '#f3fcff'],
];
export function compact(n) {
  for (const [size, suffix] of [
    [1e12, 'T'],
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ])
    if (n >= size) return Math.floor((n / size) * 100) / 100 + suffix;
  return String(n);
}
export function milestone(n) {
  return (
    [
      [1e12, 'TRILLION CLUB'],
      [1e9, 'BILLION CLUB'],
      [1e8, '100 MILLION CLUB'],
      [1e7, '10 MILLION CLUB'],
      [1e6, 'MILLION CLUB'],
      [1, 'FIRST LIGHT'],
    ].find(([limit]) => n >= limit)?.[1] || 'PRIVATE EDITION'
  );
}
export function draw(canvas, r, theme, sample, rank, focus, fee) {
  const c = canvas.getContext('2d');
  const [base, a, b, d, white] = themes[theme];
  const mono = 'ui-monospace, Menlo, monospace';
  const sans = '"Helvetica Neue", Arial, sans-serif';
  function text(
    s,
    x,
    y,
    size,
    color = white,
    weight = 500,
    align = 'left',
    family = sans,
    width = 1040,
  ) {
    c.font = weight + ' ' + size + 'px ' + family;
    c.fillStyle = color;
    c.textAlign = align;
    c.fillText(s, x, y, width);
  }
  c.fillStyle = base;
  c.fillRect(0, 0, 1200, 1500);
  const halo = c.createRadialGradient(630, 485, 30, 630, 485, 695);
  halo.addColorStop(0, b + '4f');
  halo.addColorStop(0.65, d + '16');
  halo.addColorStop(1, d + '00');
  c.fillStyle = halo;
  c.fillRect(0, 0, 1200, 1500);
  c.fillStyle = white + '33';
  for (let x = 78; x < 1160; x += 39)
    for (let y = 177; y < 826; y += 39) c.fillRect(x, y, 2, 2);
  c.save();
  c.translate(602, 490);
  const blend = c.createLinearGradient(-310, -290, 300, 290);
  [a, d, b, a, d].forEach((color, i) => blend.addColorStop(i / 4, color));
  c.globalCompositeOperation = 'lighter';
  const ratio = r.known ? r.cache / r.known : 0;
  const petals = 5 + Math.floor(ratio * 5);
  const tilt = (r.total % 181) / 180;
  const tau = Math.PI * 2;
  for (let i = 0; i < 136; i++) {
    const f = i / 135;
    c.strokeStyle = blend;
    c.lineWidth = i % 8 ? 1.35 : 2.3;
    c.globalAlpha = 0.25 + 0.38 * Math.pow(Math.cos(f * Math.PI * 2), 2);
    c.beginPath();
    for (let j = 0; j <= 480; j++) {
      const t = (j * tau) / 480;
      const angle = t + f * 0.97 + tilt;
      const radius =
        242 +
        66 * Math.sin(petals * t + f * 2.8) +
        47 * Math.cos(3 * t + f * 6.28);
      const x = radius * Math.cos(angle) + 44 * Math.sin(f * tau + t * 2);
      const y =
        radius * Math.sin(angle) * 0.93 + 28 * Math.cos(t * 3 + f * tau);
      if (j === 0) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.stroke();
  }
  c.restore();
  c.save();
  c.translate(600, 490);
  c.fillStyle = white;
  for (let i = 0; i < 12; i++) {
    c.rotate(tau / 12);
    c.fillRect(-5, 9, 10, 36);
  }
  c.restore();
  text('✳', 72, 108, 66, a);
  text('AI Usage League', 147, 104, 43, white, 600);
  text(
    sample ? 'SAMPLE  /  DEMO' : r.period + '  UTC',
    1125,
    100,
    32,
    a,
    600,
    'right',
    mono,
  );
  text(
    sample ? 'SAMPLE DATA' : r.total && r.awards ?
      'LV ' + r.awards.level + ' / ' + r.awards.name.toUpperCase() + '   ·   ' +
      r.awards.badges.filter(b => b[3]).length + ' BADGES' + (r.partial ? '   ·   PARTIAL LOGS' : '') : milestone(r.total),
    600,
    898,
    33,
    a,
    600,
    'center',
    mono,
  );
  text(
    r.total ? compact(r.total) : '—',
    600,
    1099,
    207,
    white,
    650,
    'center',
    sans,
    1070,
  );
  text(
    'RAW TOKENS   /   INCLUDING CACHE',
    600,
    1169,
    32,
    white + 'bc',
    500,
    'center',
    mono,
  );
  c.fillStyle = white + '38';
  c.fillRect(76, 1231, 1048, 2);
  const full = r.known === r.total && r.total > 0;
  let fields = [
    ['CACHE READS', full ? compact(r.cache) : '—'],
    ['EXCL. READS', full ? compact(r.total - r.cache) : '—'],
    ['ACTIVE DAYS', r.total ? r.days : '—'],
  ];
  if (focus === 'value') {
    fields = [
      [
        'API EST.',
        '$' + r.value.toLocaleString('en-US', { maximumFractionDigits: 2 }),
      ],
      [
        'VALUE / FEE',
        fee > 0 && r.period.length === 7
          ? (r.value / fee).toFixed(2) + '×'
          : '—',
      ],
      ['ACTIVE DAYS', r.days],
    ];
  }
  const daily = r.period.length > 7;
  if (focus === 'benchmark') {
    fields = daily
      ? [
          ['API EST.', '$' + r.value.toFixed(2)],
          ['MEDIAN', '$29'],
          ['P90', '$215'],
        ]
      : [
          ['VS. MEDIAN', (r.total / 51e6).toFixed(2) + '×'],
          ['MEDIAN', '51M'],
          ['P90', '380M'],
        ];
  }
  fields.forEach(([label, val], i) => {
    const x = 76 + i * 367;
    text(label, x, 1301, 28, white + 'ba', 500, 'left', mono);
    text(String(val), x, 1371, 54, white, 600, 'left', sans, 320);
  });
  const note =
    focus === 'benchmark'
      ? daily
        ? 'VIBERANK · 2026 · DAILY API EQUIVALENT'
        : 'JELLYFISH · Q1 2026 · MONTHLY CODING TOKENS'
      : focus === 'value'
        ? 'STANDARD LIST PRICES · ESTIMATE ONLY'
        : null;
  text(
    note ||
      rank ||
      (sample
        ? 'ILLUSTRATION ONLY   /   NO RANK'
        : r.total
          ? r.total.toLocaleString('en-US') + ' TOKENS   ·   SELF-REPORTED'
          : 'LOCAL FIRST   /   NO SCORE YET'),
    600,
    1453,
    27,
    a,
    500,
    'center',
    mono,
  );
  canvas.setAttribute(
    'aria-label',
    (sample ? 'Sample · ' : '') +
      r.period +
      ' · ' +
      r.total.toLocaleString('en-US') +
      ' raw tokens including cache. ' +
      (rank || ''),
  );
}
