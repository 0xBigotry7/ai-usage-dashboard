/**
 * Access to the hosted dashboard. Two separate secrets: INGEST_TOKEN lets a
 * collector write, VIEW_TOKEN lets a person read. Neither works as the other,
 * and with either one unset its side stays closed.
 */
const SESSION_COOKIE = "ai_usage_dashboard_session";
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

type RuntimeSecrets = {
  INGEST_TOKEN?: string;
  VIEW_TOKEN?: string;
};

function runtimeSecrets(): RuntimeSecrets {
  const env = process.env as RuntimeSecrets;
  return {
    INGEST_TOKEN: env.INGEST_TOKEN?.trim() || undefined,
    VIEW_TOKEN: env.VIEW_TOKEN?.trim() || undefined,
  };
}

function parseCookie(header: string | null, name: string) {
  if (!header) return null;
  for (const item of header.split(";")) {
    const separator = item.indexOf("=");
    if (separator < 0) continue;
    const key = item.slice(0, separator).trim();
    if (key !== name) continue;
    try {
      return decodeURIComponent(item.slice(separator + 1).trim());
    } catch {
      // A malformed cookie means "not signed in", not a server error.
      return null;
    }
  }
  return null;
}

async function digest(value: string) {
  const bytes = new TextEncoder().encode(value);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

// Compares hashes, always over their full length, so the time it takes says
// nothing about how much of a guess was right.
async function secureEqual(left: string, right: string) {
  const [leftHash, rightHash] = await Promise.all([
    digest(`ai-usage-dashboard:${left}`),
    digest(`ai-usage-dashboard:${right}`),
  ]);
  let difference = 0;
  for (let index = 0; index < leftHash.length; index += 1) {
    difference |= leftHash[index] ^ rightHash[index];
  }
  return difference === 0;
}

// Derived from VIEW_TOKEN alone, so there is no session list to keep. The
// 30-day limit is therefore the browser's to enforce, and changing VIEW_TOKEN
// is how to sign out a lost device, along with all the others.
async function sessionValue(viewToken: string) {
  const hash = await digest(`ai-usage-dashboard-session:${viewToken}`);
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function isViewerAuthorized(request: Request) {
  const viewToken = runtimeSecrets().VIEW_TOKEN;
  if (!viewToken) return false;
  const cookie = parseCookie(request.headers.get("cookie"), SESSION_COOKIE);
  if (!cookie) return false;
  return secureEqual(cookie, await sessionValue(viewToken));
}

/** False on a copy with no VIEW_TOKEN: nobody can sign in to it. */
export function isViewCodeConfigured() {
  return Boolean(runtimeSecrets().VIEW_TOKEN);
}

export async function validateViewCode(code: string) {
  const viewToken = runtimeSecrets().VIEW_TOKEN;
  if (!viewToken || !code) return false;
  return secureEqual(code, viewToken);
}

export async function isIngestAuthorized(request: Request) {
  const ingestToken = runtimeSecrets().INGEST_TOKEN;
  if (!ingestToken) return false;
  const authorization = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  const token = match ? match[1].trim() : "";
  if (!token) return false;
  return secureEqual(token, ingestToken);
}

/**
 * Defense-in-depth CSRF check for cookie-authenticated mutations. Requests from
 * another site carry a mismatched Origin or Sec-Fetch-Site: cross-site; same-
 * origin browser fetches and non-browser clients pass.
 */
export function isSameOriginRequest(request: Request) {
  const secFetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
  if (secFetchSite === "cross-site") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export type BoundedTextResult =
  | { ok: true; text: string }
  | { ok: false; error: "payload_too_large" | "invalid_body" };

/**
 * Reads a UTF-8 request body while enforcing a hard byte cap on the stream so
 * chunked uploads without Content-Length cannot exhaust Worker memory.
 */
export async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<BoundedTextResult> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const trimmed = declared.trim();
    if (/^\d+$/.test(trimmed) && Number(trimmed) > maxBytes) {
      return { ok: false, error: "payload_too_large" };
    }
  }
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, error: "payload_too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, error: "invalid_body" };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

export async function viewerCookie() {
  const viewToken = runtimeSecrets().VIEW_TOKEN;
  if (!viewToken) throw new Error("VIEW_TOKEN is not configured");
  const value = await sessionValue(viewToken);
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
}

export function expiredViewerCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}
