// Static notice. No analytics, third-party assets or data access.
export function notice() {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI Usage League · Privacy</title>
<style>
body{color:#f6f8fa;background:#101724;font:16px/1.62 system-ui;margin:7vh auto;padding:0 24px;max-width:660px}
h1{font-size:clamp(30px,6vw,48px);letter-spacing:-.04em;line-height:1.1}
h2{font-size:20px;margin:1.3em 0 .3em}p{color:#c8d2df;margin:.4em 0}
b,a{color:#afffe1}small{letter-spacing:.1em;color:#afffe1}
</style>
<main><small>✳ AI USAGE LEAGUE</small><h1>Community standings</h1>
<p>Self-reported, cache-inclusive coding tokens. This community does not represent all AI users. One random client credential can submit one score per UTC day or month. Resubmission replaces that score.</p>
<h2>Local by default</h2><p>Open League in AI Usage Dashboard. Local mode makes no community requests. Read only downloads a distribution for the chosen period and group. Scores stay on your device. Results require at least 20 entries. Each published interval contains at least five entries.</p>
<h2>What participation sends</h2><p>After each confirmation the service receives a UTC period, tokens rounded down to thousands, optional budget group and random credential. It stores a digest of that credential with the score. No model names, account details, logs or prompts are required. The network processes IP addresses for delivery and rate limiting. Scores are pseudonymous and may be linkable.</p>
<h2>Leaving the board</h2><p>Use <b>Withdraw</b> in the same client before clearing local data. Switching off stops future requests but retains existing entries. Daily cleanup removes live records after roughly 62–93 days. Provider backups may persist longer.</p>
<p><a href="https://github.com/0xBigotry7/ai-usage-dashboard/issues">Report a problem</a> · Never post credentials, logs or personal data.</p></main></html>`,
    {headers:{'Content-Type':'text/html; charset=utf-8','Referrer-Policy':'no-referrer',
      'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"}});
}
