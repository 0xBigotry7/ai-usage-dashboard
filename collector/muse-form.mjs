import { MuseInputError, readMuseUsage, saveMuseUsage } from "./providers/muse.mjs";

const TOO_LARGE = "The update is too large.";
const MAX_ISO_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function localInputDate(value) {
  if (!value) return "";
  const date = new Date(value);
  const time = date.getTime();
  if (!Number.isFinite(time)) return "";
  const shifted = time - date.getTimezoneOffset() * 60_000;
  if (!Number.isFinite(shifted) || shifted < 0 || shifted > MAX_ISO_MS) return "";
  const local = new Date(shifted);
  if (!Number.isFinite(local.getTime())) return "";
  return local.toISOString().slice(0, 16);
}

// What a field may hold. A typed value is shown again only when it fits, so
// nothing but digits, dots, dashes and colons is ever written into the page.
// Decimal figures only: Number() would also take "0x10" and "1e9".
const DECIMAL = /^(?:\d+\.?\d*|\.\d+)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function fitting(value, pattern) {
  return pattern.test(value) ? value : "";
}

function inputDay(time) {
  return localInputDate(time).slice(0, 10);
}

// Reads the posted form. It has five short fields, so a long body is refused
// while it is still coming in.
async function typedFields(request) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const byteLength = Buffer.isBuffer(chunk)
      ? chunk.byteLength
      : Buffer.byteLength(String(chunk), "utf8");
    totalBytes += byteLength;
    if (totalBytes > 4_096) throw new MuseInputError(TOO_LARGE);
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
  }
  const body = Buffer.concat(chunks).toString("utf8");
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
      response.writeHead(303, {
        Location: "/muse?saved=1",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
      });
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
  const updatedDate = current?.updatedAt ? new Date(current.updatedAt) : null;
  const updated =
    updatedDate && Number.isFinite(updatedDate.getTime())
      ? `Last updated ${updatedDate.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}`
      : "No snapshot saved";
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "local time";
  const rawPort = process.env.PORT?.trim() || "";
  const parsedPort = /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  const dashboardPort =
    Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535
      ? parsedPort
      : 3000;
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  response.end(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Update Muse usage</title>
<style>
  :root{color-scheme:dark;--page:#0b0d10;--card:#15181d;--input:#0f1217;--text:#f4f1e8;--soft:#8f96a0;--line:rgba(255,255,255,0.12);--line-focus:#7bf1a8;--accent:#7bf1a8;--on-accent:#0b0d10;--notice:#f4ca71;--danger:#f58f83}
  :root{background:var(--page);color:var(--text);font:15px/1.5 Inter,ui-sans-serif,-apple-system,BlinkMacSystemFont,"SF Pro Display",system-ui,sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
  body{margin:0;padding:24px;background:var(--page)}
  main{max-width:490px;margin:32px auto;padding:28px;border-radius:16px;background:var(--card);border:1px solid var(--line)}
  h1{font-size:22px;font-weight:650;letter-spacing:-0.01em;margin:0 0 8px}
  p{color:var(--soft);margin:8px 0 0}
  label{display:grid;gap:6px;margin:16px 0;font-size:14px;color:var(--text)}
  input,button{font:inherit;border-radius:10px;padding:10px 12px}
  input{box-sizing:border-box;width:100%;border:1px solid var(--line);background:var(--input);color:var(--text);outline:none;transition:border-color 120ms ease}
  input:focus{border-color:var(--line-focus)}
  label.check{display:flex;align-items:center;gap:8px}input[type=checkbox]{width:auto;accent-color:var(--accent)}
  button{border:0;background:var(--accent);color:var(--on-accent);font-weight:650;cursor:pointer}
  button:hover{filter:brightness(1.06)}
  a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
  .actions{display:flex;flex-wrap:wrap;align-items:center;gap:14px 18px;margin-top:20px}.actions>*{white-space:nowrap}
  .notice{color:var(--notice);margin:12px 0 4px}.notice--error{color:var(--danger)}
</style>
<main><h1>Update Muse usage</h1>
<p>Copy the figures from the <a href="hatch://">installed Muse app</a> under Settings → Usage.</p>
${notice ? `<p class="notice${error ? " notice--error" : ""}" role="${error ? "alert" : "status"}">${escapeHtml(notice)}</p>` : ""}
<form method="post" action="/muse">
<label>Free weekly remaining (%)<input required name="weeklyRemaining" type="number" min="0" max="100" step="any" value="${escapeHtml(shown.weeklyRemaining)}"></label>
<label>Weekly reset date<input required name="resetDate" type="date" min="${escapeHtml(inputDay(Date.now()))}" max="${escapeHtml(inputDay(Date.now() + 8 * 86_400_000))}" value="${escapeHtml(shown.resetDate)}"></label>
<label>Weekly reset time (${escapeHtml(timezone)}, if shown)<input name="resetTime" type="time" value="${escapeHtml(shown.resetTime)}"></label>
<label>Referral token balance<input required name="bonusTokens" type="number" min="0" max="9007199254740991" step="1" value="${escapeHtml(shown.bonusTokens)}"></label>
<label class="check"><input type="checkbox" name="bonusApproximate" ${shown.bonusApproximate ? "checked" : ""}>Balance shown rounded by Muse</label>
<p>Enter 1000000000 for 1 billion tokens.</p>
<div class="actions"><button type="submit">Save snapshot</button><a href="http://localhost:${dashboardPort}/">Back to Dashboard</a></div>
</form><p>${escapeHtml(updated)}</p></main></html>`);
}
