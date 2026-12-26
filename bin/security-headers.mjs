// Sent with the dashboard page wherever it is served: by the Worker when it is
// hosted and by `ai-usage-hub` on this computer. The page is never meant to be
// framed, and nothing on it needs a device permission.
export const SECURITY_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
});

export const DEFAULT_COLLECTOR_PORT = 4317;

/**
 * Strictly validates a TCP port number in 1..65535 (or returns `fallback` when
 * omitted/empty). Rejects non-decimal forms like "0x10", "1e3", "Infinity",
 * floats, and out-of-range ports.
 *
 * @param {number | string | null | undefined} value
 * @param {number} [fallback]
 * @returns {number}
 */
export function validatePort(value, fallback = DEFAULT_COLLECTOR_PORT) {
  if (value === undefined || value === null || value === "") return fallback;
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 65_535) {
    return numeric;
  }
  throw new RangeError(
    `Port must be a whole number from 1 to 65535, not "${value}".`,
  );
}

/**
 * Content-Security-Policy for the local dashboard (`ai-usage-hub` and local
 * dev/preview): permits only same-origin assets plus the local collector on
 * `collectorPort` (and the League iframe served by that collector).
 *
 * @param {number | string} [collectorPort]
 * @returns {string}
 */
export function buildLocalContentSecurityPolicy(
  collectorPort = DEFAULT_COLLECTOR_PORT,
) {
  const port = validatePort(collectorPort);
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    `connect-src 'self' http://127.0.0.1:${port} http://localhost:${port}`,
    `frame-src 'self' http://127.0.0.1:${port} http://localhost:${port}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

// Content-Security-Policy for hosted Cloudflare Worker deployments.
// Next/vinext injects inline bootstrap/RSC scripts and React uses inline styles.
export const HOSTED_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

// Static SVGs never need scripts or network access if navigated to directly.
export const SVG_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "frame-ancestors 'none'",
  "sandbox",
].join("; ");

export const HSTS_HEADER_VALUE = "max-age=31536000; includeSubDomains";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Applies security headers, Content-Security-Policy, and HTTPS-only HSTS to a
 * Worker Response's Headers object.
 *
 * @param {Headers} headers
 * @param {{ requestUrl?: string, collectorPort?: number | string }} [options]
 */
export function applyWorkerSecurityHeaders(
  headers,
  { requestUrl, collectorPort = DEFAULT_COLLECTOR_PORT } = {},
) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  let parsedUrl = null;
  if (requestUrl) {
    try {
      parsedUrl = new URL(requestUrl);
    } catch {
      parsedUrl = null;
    }
  }
  const contentType = headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("image/svg+xml")) {
    headers.set("Content-Security-Policy", SVG_CONTENT_SECURITY_POLICY);
  } else if (!headers.has("Content-Security-Policy")) {
    const isLocalHttp =
      parsedUrl !== null &&
      parsedUrl.protocol === "http:" &&
      LOOPBACK_HOSTS.has(parsedUrl.hostname.toLowerCase());
    let policy = HOSTED_CONTENT_SECURITY_POLICY;
    if (isLocalHttp) {
      let port = DEFAULT_COLLECTOR_PORT;
      try {
        port = validatePort(collectorPort, DEFAULT_COLLECTOR_PORT);
      } catch {
        port = DEFAULT_COLLECTOR_PORT;
      }
      policy = buildLocalContentSecurityPolicy(port);
    }
    headers.set("Content-Security-Policy", policy);
  }
  if (parsedUrl?.protocol === "https:") {
    headers.set("Strict-Transport-Security", HSTS_HEADER_VALUE);
  }
}
