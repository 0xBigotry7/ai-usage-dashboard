// The mail with a sign-in code, in English and Chinese. The code stands in the
// first line, where a notification shows it. It is not in the subject: mail
// services keep subjects in their delivery logs.
export const SUBJECT = 'Your BurnRings verification code / 验证码';

export function codeMail(code, expiresInSeconds) {
  const minutes = Math.round(expiresInSeconds / 60);
  return {
    text:
      `Your BurnRings Cloud Sync verification code is: ${code}\n\n` +
      `This 6-digit code expires in ${minutes} minutes and can only be used once.\n` +
      `您的 BurnRings 云同步 6 位验证码为：${code}（${minutes} 分钟内有效，单次使用）。\n\n` +
      `If you did not request this code, you can safely ignore this email.\n` +
      `如非本人操作，请忽略此邮件。\n`,
    // The colors stand on the elements, because some mail apps drop the style
    // block. Those that read it get the dark ones, where the system is dark.
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>BurnRings</title>
<style>
:root{color-scheme:light dark}
@media (prefers-color-scheme:dark){
.page{background:#0d1424!important}.title{color:#f6f8fa!important}
.code{background:#1b2740!important;color:#afffe1!important}.words{color:#bcc9df!important}
}
</style></head>
<body class="page" style="margin:0;padding:0;background:#ffffff">
<div style="max-width:480px;margin:0 auto;padding:32px 24px;font:16px/1.5 system-ui,-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif">
<h1 class="title" style="margin:0 0 20px;font-size:20px;line-height:1.3;color:#0f172a">BurnRings · Cloud Sync</h1>
<div class="code" style="padding:18px 12px;border-radius:12px;background:#f1f5f9;color:#0f172a;text-align:center;font:700 32px/1.2 ui-monospace,Menlo,Consolas,monospace;letter-spacing:6px;text-indent:6px">${code}</div>
<p class="words" style="margin:20px 0 0;color:#475569">Enter this 6-digit verification code to link your device. It is valid for ${minutes} minutes and can only be used once. If you did not request it, you can safely ignore this email.</p>
<p class="words" lang="zh-Hans" style="margin:12px 0 0;color:#475569">您的云同步 6 位验证码，${minutes} 分钟内有效，单次使用。如非本人操作，请忽略此邮件。</p>
</div></body></html>
`,
  };
}
