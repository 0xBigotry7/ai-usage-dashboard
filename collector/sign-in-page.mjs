// The page a browser ends on after signing in. The app comes to the front by
// itself; this only says how it went, in the browser's own language. It loads
// nothing and holds no code, name or address.
const words = {
  en: ['You’re signed in', 'BurnRings is syncing this computer now. You can close this tab.',
    'Sync is still paused on this computer, as you left it. You can turn it on in BurnRings.',
    'Sign-in didn’t finish', 'Go back to BurnRings and try again.', 'Open BurnRings'],
  'zh-Hans': ['登录成功', 'BurnRings 已开始同步这台电脑，可以关闭此页面。',
    '这台电脑之前暂停了同步，现在仍是暂停状态，可在 BurnRings 中重新开启。',
    '登录未完成', '请回到 BurnRings 重试。', '打开 BurnRings'],
  'zh-Hant': ['登入成功', 'BurnRings 已開始同步這部電腦，可以關閉此頁面。',
    '這部電腦先前暫停了同步，目前仍為暫停，可在 BurnRings 中重新開啟。',
    '登入未完成', '請回到 BurnRings 再試一次。', '打開 BurnRings'],
  ja: ['サインインしました', 'BurnRings がこのコンピュータの同期を始めました。このタブは閉じてかまいません。',
    'このコンピュータの同期は一時停止したままです。BurnRings で再開できます。',
    'サインインが完了しませんでした', 'BurnRings に戻って、もう一度お試しください。', 'BurnRings を開く'],
  ko: ['로그인되었습니다', 'BurnRings가 이 컴퓨터의 동기화를 시작했습니다. 이 탭은 닫아도 됩니다.',
    '이 컴퓨터의 동기화는 일시 정지된 그대로입니다. BurnRings에서 다시 켤 수 있습니다.',
    '로그인을 마치지 못했습니다', 'BurnRings로 돌아가 다시 시도하세요.', 'BurnRings 열기'],
  ar: ['تم تسجيل الدخول', 'يزامن BurnRings هذا الكمبيوتر الآن. يمكنك إغلاق علامة التبويب هذه.',
    'لا تزال المزامنة متوقفة مؤقتًا على هذا الكمبيوتر كما تركتها. يمكنك تشغيلها من BurnRings.',
    'لم يكتمل تسجيل الدخول', 'ارجع إلى BurnRings وحاول مرة أخرى.', 'فتح BurnRings'],
  es: ['Has iniciado sesión', 'BurnRings ya está sincronizando este ordenador. Puedes cerrar esta pestaña.',
    'La sincronización sigue en pausa en este ordenador, como la dejaste. Puedes activarla en BurnRings.',
    'No se completó el inicio de sesión', 'Vuelve a BurnRings e inténtalo de nuevo.', 'Abrir BurnRings'],
  fr: ['Vous êtes connecté', 'BurnRings synchronise maintenant cet ordinateur. Vous pouvez fermer cet onglet.',
    'La synchronisation reste en pause sur cet ordinateur, comme vous l’aviez laissée. Vous pouvez la réactiver dans BurnRings.',
    'La connexion n’a pas abouti', 'Revenez à BurnRings et réessayez.', 'Ouvrir BurnRings'],
};

export function pageLanguage(accepted) {
  for (const part of String(accepted ?? '').slice(0, 256).split(',')) {
    const tag = part.split(';')[0].trim().toLowerCase();
    if (/^zh\b/.test(tag)) return /hant|-(?:tw|hk|mo)\b/.test(tag) ? 'zh-Hant' : 'zh-Hans';
    const base = tag.split('-')[0];
    if (Object.hasOwn(words, base)) return base;
  }
  return 'en';
}

// The app's mark, as in public/favicon.svg, with how it went in the corner.
function mark(badge) {
  const [tint, sign] = badge;
  return '<svg width="84" height="84" viewBox="0 0 140 140" fill="none" stroke-linecap="round" aria-hidden="true"><defs>' +
    '<linearGradient id="t" x1=".15" y1="0" x2=".85" y2="1"><stop stop-color="#1b2230"/><stop offset="1" stop-color="#06080d"/></linearGradient>' +
    '<linearGradient id="o" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#fef08a"/><stop offset=".44" stop-color="#f59e0b"/><stop offset="1" stop-color="#ea580c"/></linearGradient>' +
    '<linearGradient id="i" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#f0f9ff"/><stop offset=".45" stop-color="#7dd3fc"/><stop offset="1" stop-color="#0ea5e9"/></linearGradient></defs>' +
    '<rect width="128" height="128" rx="29" fill="url(#t)"/><g transform="rotate(-90 64 64)">' +
    '<circle cx="64" cy="64" r="40.5" stroke="#f59e0b" stroke-opacity=".19" stroke-width="14"/>' +
    '<circle cx="64" cy="64" r="40.5" stroke="url(#o)" stroke-width="14" stroke-dasharray="193 255"/>' +
    '<circle cx="64" cy="64" r="22.4" stroke="#38bdf8" stroke-opacity=".19" stroke-width="9"/>' +
    '<circle cx="64" cy="64" r="22.4" stroke="url(#i)" stroke-width="9" stroke-dasharray="84.5 141"/></g>' +
    `<circle cx="116" cy="116" r="24" fill="var(--page)"/><circle cx="116" cy="116" r="19" fill="${tint}"/>` +
    `<path d="${sign}" stroke="#fff" stroke-width="5" stroke-linejoin="round"/></svg>`;
}
const badges = {
  done: ['#1a9d5c', 'm107 117 6 6 12-13'],
  paused: ['#6b7280', 'M111 109v14M121 109v14'],
  failed: ['#c2410c', 'M116 107v10M116 124.5v.1'],
};

export function signInPage(res, { outcome, languages }) {
  const language = pageLanguage(languages);
  const [done, doneText, pausedText, failed, failedText, open] = words[language];
  const [title, text] = { done: [done, doneText], paused: [done, pausedText], failed: [failed, failedText] }[outcome];
  res.writeHead(outcome === 'failed' ? 400 : 200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(`<!doctype html><html lang="${language}"${language === 'ar' ? ' dir="rtl"' : ''}><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · BurnRings</title><style>` +
    ':root{color-scheme:light dark;--page:light-dark(#f6f7fa,#10131a)}body{margin:0;min-height:100vh;display:grid;place-items:center;' +
    'background:var(--page);color:light-dark(#1b1f29,#eef1f7);font:16px/1.6 system-ui}' +
    'main{max-width:26rem;padding:2rem 2rem 14vh;text-align:center}h1{font-size:1.5rem;line-height:1.3;margin:1.4rem 0 .4rem;text-wrap:balance}' +
    'p{margin:0 0 1.6rem;color:light-dark(#5a6273,#a4adbf);text-wrap:pretty}svg{display:block;margin:auto}' +
    'a{display:inline-block;padding:.5rem 1.15rem;border-radius:999px;background:light-dark(#1b1f29,#eef1f7);' +
    'color:light-dark(#fff,#10131a);font-weight:600;font-size:.95rem;text-decoration:none}a:focus-visible{outline:3px solid #f59e0b;outline-offset:3px}</style>' +
    `<main>${mark(badges[outcome])}<h1>${title}</h1><p>${text}</p><a href="aiusage-dashboard://settings/sync">${open}</a></main></html>`);
}
