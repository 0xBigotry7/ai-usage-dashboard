// The page a browser ends on after signing in. The app comes to the front by
// itself; this only says that it worked, in the browser's own language. It
// loads nothing and holds no code, name or address.
const words = {
  en: ['You’re signed in', 'BurnRings is syncing this computer now. You can close this tab.',
    'Sign-in didn’t finish', 'Go back to BurnRings and try again.', 'Open BurnRings'],
  'zh-Hans': ['登录成功', 'BurnRings 已开始同步这台电脑，可以关闭此页面。',
    '登录未完成', '请回到 BurnRings 重试。', '打开 BurnRings'],
  'zh-Hant': ['登入成功', 'BurnRings 已開始同步這部電腦，可以關閉此頁面。',
    '登入未完成', '請回到 BurnRings 再試一次。', '打開 BurnRings'],
  ja: ['サインインしました', 'BurnRings がこのコンピュータの同期を始めました。このタブは閉じてかまいません。',
    'サインインが完了しませんでした', 'BurnRings に戻って、もう一度お試しください。', 'BurnRings を開く'],
  ko: ['로그인되었습니다', 'BurnRings가 이 컴퓨터의 동기화를 시작했습니다. 이 탭은 닫아도 됩니다.',
    '로그인을 마치지 못했습니다', 'BurnRings로 돌아가 다시 시도하세요.', 'BurnRings 열기'],
  ar: ['تم تسجيل الدخول', 'يزامن BurnRings هذا الكمبيوتر الآن. يمكنك إغلاق علامة التبويب هذه.',
    'لم يكتمل تسجيل الدخول', 'ارجع إلى BurnRings وحاول مرة أخرى.', 'فتح BurnRings'],
  es: ['Has iniciado sesión', 'BurnRings ya está sincronizando este ordenador. Puedes cerrar esta pestaña.',
    'No se completó el inicio de sesión', 'Vuelve a BurnRings e inténtalo de nuevo.', 'Abrir BurnRings'],
  fr: ['Vous êtes connecté', 'BurnRings synchronise maintenant cet ordinateur. Vous pouvez fermer cet onglet.',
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

export function signInPage(res, { ok, languages }) {
  const language = pageLanguage(languages);
  const [done, doneText, failed, failedText, open] = words[language];
  const [title, text] = ok ? [done, doneText] : [failed, failedText];
  res.writeHead(ok ? 200 : 400, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(`<!doctype html><html lang="${language}"${language === 'ar' ? ' dir="rtl"' : ''}><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · BurnRings</title><style>` +
    ':root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;' +
    'background:light-dark(#f6f7fa,#10131a);color:light-dark(#1b1f29,#eef1f7);font:16px/1.6 system-ui}' +
    'main{max-width:26rem;padding:2rem;text-align:center}h1{font-size:1.5rem;line-height:1.3;margin:1rem 0 .4rem}' +
    'p{margin:0 0 1.4rem;color:light-dark(#5a6273,#a4adbf)}a{color:light-dark(#a8500a,#f7b04a)}svg{display:block;margin:auto}</style>' +
    `<main><svg width="56" height="56" viewBox="0 0 56 56" fill="none" stroke-width="5" stroke-linecap="round" aria-hidden="true">` +
    `<circle cx="28" cy="28" r="24" stroke="${ok ? '#e8711c' : '#8a92a3'}"/>` +
    (ok ? '<path d="m18 29 7 7 14-15" stroke="#e8711c"/>' : '<path d="M28 17v14M28 39v.1" stroke="#8a92a3"/>') +
    `</svg><h1>${title}</h1><p>${text}</p><a href="aiusage-dashboard://settings/sync">${open}</a></main></html>`);
}
