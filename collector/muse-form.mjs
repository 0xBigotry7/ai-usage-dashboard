import { MuseInputError, readMuseUsage, saveMuseUsage } from "./providers/muse.mjs";

const TOO_LARGE = "The update is too large.";

function localInputDate(value) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString().slice(0, 16);
}

// What a field may hold. A typed value is shown again only when it fits, so
// nothing but digits, dots, dashes and colons is ever written into the page.
// Decimal figures only: Number() would also take "0x10" and "1e9".
const DECIMAL = /^(?:\d+\.?\d*|\.\d+)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;

function fitting(value, pattern) {
  return pattern.test(value) ? value : "";
}

function inputDay(time) {
  return localInputDate(time).slice(0, 10);
}

// Reads the posted form. It has five short fields, so a long body is refused
// while it is still coming in.
async function typedFields(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk.toString();
    if (body.length > 4_096) throw new MuseInputError(TOO_LARGE);
  }
  const data = new URLSearchParams(body);
  const typed = (name) => data.get(name)?.trim() ?? "";
  return {
    weeklyRemaining: typed("weeklyRemaining"),
    resetDate: typed("resetDate"),
    resetTime: typed("resetTime"),
    bonusTokens: typed("bonusTokens"),
    bonusApproximate: data.has("bonusApproximate"),
  };
}

function museInput({ weeklyRemaining, resetDate, resetTime, bonusTokens, bonusApproximate }) {
  if (resetTime && !TIME.test(resetTime)) {
    throw new MuseInputError("The weekly reset time must be hours and minutes, such as 09:30.");
  }
  return {
    weeklyRemaining: DECIMAL.test(weeklyRemaining) ? Number(weeklyRemaining) : NaN,
    bonusTokens: DECIMAL.test(bonusTokens) ? Number(bonusTokens) : NaN,
    resetDate,
    resetsAt: resetTime && resetDate ? `${resetDate}T${resetTime}` : null,
    bonusApproximate,
  };
}

export async function serveMuseForm(request, response, path, saved, refresh) {
  let error = "";
  let status = 200;
  let typed = null;
  if (request.method === "POST") {
    try {
      typed = await typedFields(request);
      await saveMuseUsage(path, museInput(typed));
    } catch (failure) {
      const refused = failure instanceof MuseInputError;
      status = refused ? 400 : 500;
      error = refused ? failure.message : "Could not save the snapshot. Check the collector and try again.";
      // The form can only say that it failed; the reason belongs in the log.
      if (!refused) console.warn(`Could not save the Muse snapshot: ${failure?.message || failure}`);
    }
    if (!error) {
      await refresh().catch(() => {}); // The snapshot stays saved if collection is delayed.
      response.writeHead(303, { Location: "/muse?saved=1", "Cache-Control": "no-store" });
      response.end();
      return;
    }
  }

  const current = await readMuseUsage(path);
  // Only fixed messages, the validated values from disk, and typed values that
  // fit their field are rendered.
  const notice = error || (saved ? "Saved. The dashboard will display this snapshot." : "");
  const localReset = localInputDate(current?.resetsAt);
  // A refused entry comes back as it was typed, to be corrected, not retyped.
  const shown = typed
    ? {
        weeklyRemaining: fitting(typed.weeklyRemaining, DECIMAL),
        resetDate: fitting(typed.resetDate, DATE),
        resetTime: fitting(typed.resetTime, TIME),
        bonusTokens: fitting(typed.bonusTokens, DECIMAL),
        bonusApproximate: typed.bonusApproximate,
      }
    : {
        weeklyRemaining: current?.weeklyRemaining ?? "",
        resetDate: current?.resetDate ?? localReset.slice(0, 10),
        resetTime: localReset.slice(11),
        bonusTokens: current?.bonusTokens ?? "",
        bonusApproximate: current?.bonusApproximate,
      };
  const updated = current
    ? `Last updated ${new Date(current.updatedAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}`
    : "No snapshot saved";
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin",
  });
  response.end(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Update Muse usage</title>
<style>
  :root{color-scheme:dark;--page:#161b22;--card:#212935;--text:#f0f2f6;--soft:#b4bfcc;--line:#66758a;--accent:#abc2ff;--on-accent:#142142;--notice:#e5ca91}
  @media(prefers-color-scheme:light){:root{color-scheme:light;--page:#eef1f5;--card:#fff;--text:#18202b;--soft:#4c5869;--line:#98a4b3;--accent:#2c50c4;--on-accent:#fff;--notice:#8a5300}}
  :root{background:var(--page);color:var(--text);font:16px system-ui}
  body{margin:0;padding:24px}main{max-width:490px;margin:30px auto;padding:28px;border-radius:18px;background:var(--card)}
  h1{font-size:25px;margin:0 0 8px}p{color:var(--soft);line-height:1.5}
  label{display:grid;gap:6px;margin:18px 0}input,button{font:inherit;border-radius:8px;padding:10px 12px}
  input{box-sizing:border-box;width:100%;border:1px solid var(--line);background:var(--page);color:inherit}
  label.check{display:flex;align-items:center}input[type=checkbox]{width:auto}
  button{border:0;background:var(--accent);color:var(--on-accent);font-weight:650;cursor:pointer}
  a{color:var(--accent)}.actions{display:flex;flex-wrap:wrap;align-items:center;gap:14px 18px}.actions>*{white-space:nowrap}.notice{color:var(--notice)}
</style>
<main><h1>Update Muse usage</h1>
<p>Copy the figures from the <a href="hatch://">installed Muse app</a> under Settings → Usage.</p>
${notice ? `<p class="notice" role="${error ? "alert" : "status"}">${notice}</p>` : ""}
<form method="post" action="/muse">
<label>Free weekly remaining (%)<input required name="weeklyRemaining" type="number" min="0" max="100" step="any" value="${shown.weeklyRemaining}"></label>
<label>Weekly reset date<input required name="resetDate" type="date" min="${inputDay(Date.now())}" max="${inputDay(Date.now() + 8 * 86_400_000)}" value="${shown.resetDate}"></label>
<label>Weekly reset time (${timezone}, if shown)<input name="resetTime" type="time" value="${shown.resetTime}"></label>
<label>Referral token balance<input required name="bonusTokens" type="number" min="0" max="9007199254740991" step="1" value="${shown.bonusTokens}"></label>
<label class="check"><input type="checkbox" name="bonusApproximate" ${shown.bonusApproximate ? "checked" : ""}>Balance shown rounded by Muse</label>
<p>Enter 1000000000 for 1 billion tokens.</p>
<div class="actions"><button type="submit">Save snapshot</button><a href="http://localhost:${Number(process.env.PORT) || 3000}/">Back to Dashboard</a></div>
</form><p>${updated}</p></main></html>`);
}
