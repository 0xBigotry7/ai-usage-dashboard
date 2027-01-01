// Static notice. No analytics, third-party assets or data access. no-transform,
// because Cloudflare otherwise puts its own statistics script into a page.
export function notice() {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BurnBoard · Privacy</title>
<style>
body{color:#f6f8fa;background:#101724;font:16px/1.62 system-ui;margin:7vh auto;padding:0 24px;max-width:660px}
h1{font-size:clamp(30px,6vw,48px);letter-spacing:-.04em;line-height:1.1}
h2{font-size:20px;margin:1.3em 0 .3em}p{color:#c8d2df;margin:.4em 0}
b,a{color:#afffe1}small{letter-spacing:.1em;color:#afffe1}
</style>
<main><small>✳ BURNBOARD</small><h1>Community standings</h1>
<p>Self-reported, cache-inclusive coding tokens. This community does not represent all AI users. One random client credential can submit one score per UTC day or month. Resubmission replaces that score.</p>
<h2>Local by default</h2><p>Open BurnBoard in BurnRings. Local mode makes no community requests. Read only downloads a distribution for the chosen period and group. Scores stay on your device. Results require at least 20 entries. Each published interval contains at least five entries.</p>
<h2>What participation sends</h2><p>After each confirmation the service receives a UTC period, tokens rounded down to thousands, optional budget group and random credential. It stores a digest of that credential with the score. No model names, account details, logs or prompts are required. The network processes IP addresses for delivery and rate limiting. Scores are pseudonymous and may be linkable.</p>
<h2>Open League and circles</h2><p>These separate boards never import anonymous submissions. Joining sends your chosen alias and a random board key. The service stores its digest. Circle owners can see member aliases and remove members. Invitations expire in up to 30 days and can be revoked. Servers see IP addresses. Membership persists until you leave, are removed, or the owner dissolves the circle.</p>
<p>Creating or joining a private circle with live totals enabled shares the current UTC day and month automatically. Existing circles require you to turn this on. With exact totals enabled, members see the token count recorded by your client, including zero. Missing logs can leave this count incomplete. Older clients send whole thousands only, starting at 1,000 tokens. These updates send no daily history, model or tool breakdown. Live totals are visible only in their current period. Other members can still observe changes as you work. Live totals never replace a manual submission.</p>
<p>Manual submissions require confirmation for each score and can include model and agent totals. Public aliases and rounded totals are visible at 20 entries. Circle members can see aliases and scores when two members report for the same period. Until then, you can only see your own score. If either score was submitted under the three-entry rule, members need three scores unless the older scores are replaced under the new rule. Separately opting in to daily sharing shows the same audience up to 31 recorded UTC dates and rounded daily totals under your alias. This may reveal work patterns. Resubmit without daily sharing to remove those details. At three entries, listed circles show their name and combined total publicly. Each contribution rounds down to whole thousands before addition. A model or tool total appears once three members of a circle, or five on Open League, have reported it. Small groups may still reveal individual usage. Withdraw a period, or leave to delete all your circle results. Results expire after 90 days. Keep the client key until withdrawal.</p>
<h2>Optional Cloud Sync</h2><p>Signing in links your devices to one account. The service stores a handle, sign-in identifier, optional avatar URL, device labels, session digests and daily token counters per tool and model, with pseudonymous session hashes. A model is named only if its name has the form of a public one. Any other counts as “other”. Sync can also store hourly snapshots of quota percentages, prepaid balances and reset times, going back up to 31 days at each upload. Versions up to 1.4.1 send them only after you turn that on. Later versions send them after a new sign-in unless you turn it off. The service deletes these snapshots after about a month. The service can read these records. Use a non-identifying handle and device label. GitHub and Google accounts receive random aliases.</p>
<p>Signing in by email sends your address and the code to a mail service. For burnrings.com that is Cloudflare, or another mail service if Cloudflare cannot send. Cloudflare keeps the address and the subject in its delivery log for about a month. That subject does not contain the code. The sync service itself stores no address, only a digest of it.</p>
<p>Publishing synced totals is a separate choice. Automatic publication sends your merged results to Open League under the account alias. A device stays signed in until about 90 days after it last contacted the service. Signing out on it, removing it on another device, or deleting the cloud account ends that at once. Removing a device keeps its synced history too. Signing out keeps synced history. To remove the account and its associated synced data, use Delete cloud account while connected.</p>
<h2>Leaving the board</h2><p>Use <b>Withdraw</b> in the same client before clearing local data. Switching off stops future requests but retains existing entries. Daily cleanup removes live records after roughly 62–93 days. Provider backups may persist longer.</p>
<p><a href="https://github.com/0xBigotry7/burnrings/issues">Report a problem</a> · Never post credentials, logs or personal data.</p></main></html>`,
    {headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-transform','Referrer-Policy':'no-referrer',
      'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"}});
}

// The invitation lives after # so the browser never sends it with the page request.
export function invitationPage(){
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Join a circle · BurnBoard</title>
<style>
*{box-sizing:border-box}body{margin:0;color:#eef4ff;font:16px/1.6 system-ui;background:radial-gradient(ellipse at 75% 10%,#243361,#0b111f 55%);min-height:100vh}
main{max-width:640px;margin:auto;padding:8vh 24px}small,b,a{color:#a4eedb}small{font:14px monospace;letter-spacing:2px}h1{font-size:clamp(32px,7vw,60px);line-height:1.1;letter-spacing:-.04em}p{color:#b8c7df}
button,code{display:inline-block;padding:10px 16px;background:#172746;border-radius:10px;color:white}
button{background:#a4eedb;color:#102036;border:none;font:600 16px system-ui;cursor:pointer}
button:disabled{opacity:.45;cursor:not-allowed}
textarea{width:100%;background:transparent;color:#e6efff;border:1px solid #495878;border-radius:10px;padding:12px;margin-bottom:12px}
svg{display:block;margin-bottom:20px}
</style>
<main><svg viewBox="-90 -90 180 180" width="145" height="145" fill="none" stroke="#abbbff">
${Array.from({length:44},(_,i)=>'<ellipse rx="82" ry="40" transform="rotate('+i*180/44+')" opacity=".62"/>').join('')}</svg>
<small>BURNBOARD / CIRCLES</small>
<h1>Join a private circle</h1><p>Install BurnRings, turn on BurnBoard in the web dashboard’s Manage panel or under Settings › General in the Mac app, then open BurnBoard → Circles → Join by invitation. Paste this code and review the circle before joining.</p>
<p><code>npx burnrings</code> · <a href="https://github.com/0xBigotry7/burnrings#quick-start" rel="noreferrer">Installation guide</a></p>
<noscript><p>This page shows the code with JavaScript. Without it, the code is the part of the link after #.</p></noscript>
<p role="alert" hidden>Missing or invalid invitation. Request a fresh link.</p>
<textarea rows="3" readonly aria-label="Invitation code"></textarea><button disabled>Copy invitation code</button>
<p lang="zh-Hans">打开「BurnBoard → 我的圈子 → 通过邀请加入」，粘贴邀请码并预览。启用自动更新后，加入即在圈内分享 UTC 当天和当月的本机用量。精确计分显示实际读到的 Token 数，包括零。旧版从 1,000 Token 起按千位向下取整。</p>
<p>Keep this code private. Joining shares a nickname. Live totals share your current UTC day and month with members. Exact totals include zero. Older clients send whole thousands from 1,000 tokens. <a href="/">Privacy</a></p></main>
<script>
const code=location.hash.slice(1),box=document.querySelector('textarea'),button=document.querySelector('button');
if(/^[a-f0-9]{32}[.][a-f0-9]{64}$/.test(code)){
 box.value=code;button.disabled=false;button.onclick=async()=>{try{await navigator.clipboard.writeText(code);button.textContent='Copied'}catch{box.select()}};
}else document.querySelector('[role=alert]').hidden=false;
</script></html>`,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store, no-transform','Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}});
}
