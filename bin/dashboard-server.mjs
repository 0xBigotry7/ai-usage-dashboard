/**
 * Serve the prebuilt web dashboard from this package's dist/ directory.
 *
 * The build renders both pages once, and on this computer the page reads the
 * collector itself, so nothing is left to compute per request: this hands out
 * files. The Worker in worker/index.ts is the hosted copy's server and is not
 * run here; it needs Cloudflare's runtime.
 *
 * A link from one page to the other first asks that server for the next page
 * as data. Here it gets the page itself, and the browser then loads it whole,
 * which is what the page's own code does with any answer that is not data.
 */
import { access, lstat, readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_COLLECTOR_PORT,
  SECURITY_HEADERS,
  SVG_CONTENT_SECURITY_POLICY,
  buildLocalContentSecurityPolicy,
  validatePort,
} from "./security-headers.mjs";

const defaultDist = fileURLToPath(new URL("../dist/", import.meta.url));

const PAGES = new Map([
  ["/", "index.html"],
  ["/display", "display.html"],
]);

const CONTENT_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

// The build puts a hash of the contents in every name under this folder, so a
// name never changes what it holds. Anything else is asked for again each
// time: an upgrade must not leave yesterday's page naming files that are gone.
const HASHED = "/_next/static/";

// Injects the active collector port right after <head> so the prerendered web
// client automatically talks to http://127.0.0.1:<collectorPort> even when
// USAGE_HUB_PORT moves the collector away from 4317 (e.g. OTel collision).
export function injectCollectorPortMeta(
  html,
  collectorPort = DEFAULT_COLLECTOR_PORT,
) {
  const port = validatePort(collectorPort);
  const tag = `<meta name="usage-hub-collector-port" content="${port}">`;
  const existing = /<meta\s+name="usage-hub-collector-port"\s+content="\d+"\s*\/?>/i;
  if (existing.test(html)) {
    return html.replace(existing, tag);
  }
  const headMatch = /<head\b[^>]*>/i.exec(html);
  if (!headMatch) return html;
  const insertAt = headMatch.index + headMatch[0].length;
  return `${html.slice(0, insertAt)}${tag}${html.slice(insertAt)}`;
}

const LOOPBACK_BIND_HOSTS = new Set([
  "127.0.0.1",
  "::1",
  "localhost",
  "::ffff:127.0.0.1",
]);

/**
 * Stops DNS rebinding against a loopback-bound dashboard server: a malicious
 * domain pointing to 127.0.0.1 still sends its own name as Host. Trailing
 * dots (e.g. "localhost.") are refused so Host always matches browser origins.
 */
export function isAllowedHostHeader(
  hostHeader,
  port,
  { loopbackOnly = true } = {},
) {
  if (
    typeof hostHeader !== "string" ||
    !hostHeader ||
    /[\s/\\@?#\p{Cc}]/u.test(hostHeader)
  ) {
    return false;
  }
  const normalized = hostHeader.toLowerCase();
  if (!loopbackOnly) {
    return /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/.test(normalized);
  }
  if (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  ) {
    return true;
  }
  return (
    port === 80 &&
    (normalized === "127.0.0.1" ||
      normalized === "localhost" ||
      normalized === "[::1]")
  );
}

function resolveTarget(pathname, { clientDir, pagesDir, realClientDir, realPagesDir }) {
  if (
    typeof pathname !== "string" ||
    !pathname.startsWith("/") ||
    /[\p{Cc}\\]/u.test(pathname) ||
    /%(?:00|2e|2f|5c)/i.test(pathname)
  ) {
    return null;
  }
  const page = PAGES.get(pathname);
  if (page) {
    return {
      file: path.join(pagesDir, page),
      realRoot: realPagesDir,
      isPage: true,
    };
  }
  // Nothing the page needs has a name that starts with a dot. Refusing those
  // keeps ".." from leaving the folder, written with either slash, and leaves
  // out the notes the build keeps for itself (.vite, .assetsignore).
  if (/(^|[\\/])\./.test(pathname)) return null;
  const candidate = path.resolve(clientDir, `.${pathname}`);
  if (!candidate.startsWith(`${clientDir}${path.sep}`)) return null;
  return {
    file: candidate,
    realRoot: realClientDir,
    isPage: false,
  };
}

async function readContainedFile(file, realRoot) {
  let info;
  try {
    info = await lstat(file);
  } catch {
    return null;
  }
  if (info.isSymbolicLink() || !info.isFile()) return null;
  let resolved;
  try {
    resolved = await realpath(file);
  } catch {
    return null;
  }
  if (!resolved.startsWith(`${realRoot}${path.sep}`)) return null;
  try {
    return await readFile(resolved);
  } catch {
    return null;
  }
}

async function answer(request, response, context) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    response.setHeader(name, value);
  }
  response.setHeader("Content-Security-Policy", context.csp);

  if (
    !isAllowedHostHeader(request.headers.host, context.port, {
      loopbackOnly: context.loopbackOnly,
    })
  ) {
    const status = context.loopbackOnly ? 403 : 400;
    response
      .writeHead(status, { "Content-Type": "text/plain; charset=utf-8" })
      .end(status === 403 ? "Forbidden\n" : "Bad request\n");
    return;
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }

  const rawUrl = request.url;
  if (
    typeof rawUrl !== "string" ||
    !rawUrl.startsWith("/") ||
    /[\p{Cc}]/u.test(rawUrl)
  ) {
    response
      .writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
      .end("Bad request\n");
    return;
  }

  // No name that is served needs decoding, so the address is used as sent.
  const queryIndex = rawUrl.indexOf("?");
  const pathname = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const query = queryIndex === -1 ? undefined : rawUrl.slice(queryIndex + 1);

  // The hosted app sends a page asked for with a closing slash to its address
  // without one, and a bookmark made there is expected to work here.
  if (
    pathname !== "//" &&
    pathname.endsWith("/") &&
    PAGES.has(pathname.slice(0, -1))
  ) {
    const page = pathname.slice(0, -1);
    const location = query === undefined ? page : `${page}?${query}`;
    if (/[^\x21-\x7e]/.test(location)) {
      response
        .writeHead(400, { "Content-Type": "text/plain; charset=utf-8" })
        .end("Bad request\n");
      return;
    }
    response.writeHead(308, { Location: location }).end();
    return;
  }

  const target = resolveTarget(pathname, context);
  const rawBody = target
    ? await readContainedFile(target.file, target.realRoot)
    : null;
  if (!rawBody) {
    response
      .writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
      .end("Not found\n");
    return;
  }

  const ext = path.extname(target.file);
  const body = target.isPage
    ? Buffer.from(
        injectCollectorPortMeta(rawBody.toString("utf8"), context.collectorPort),
        "utf8",
      )
    : rawBody;
  if (ext === ".svg") {
    response.setHeader("Content-Security-Policy", SVG_CONTENT_SECURITY_POLICY);
  }
  // Node leaves the body out of the answer to a HEAD request by itself.
  response
    .writeHead(200, {
      "Content-Type": CONTENT_TYPES[ext] || "application/octet-stream",
      "Content-Length": body.length,
      "Cache-Control": pathname.startsWith(HASHED)
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    })
    .end(body);
}

/**
 * Resolves once the port is held. Rejects when it cannot be, and before it is
 * asked for when a page is missing (ENOENT): a checkout that was never built
 * would otherwise answer every address with "Not found".
 */
export async function serveDashboard({
  host,
  port,
  distDir = defaultDist,
  collectorPort = DEFAULT_COLLECTOR_PORT,
}) {
  const validatedCollectorPort = validatePort(collectorPort);
  const csp = buildLocalContentSecurityPolicy(validatedCollectorPort);
  const clientDir = path.resolve(distDir, "client");
  const pagesDir = path.resolve(distDir, "server", "prerendered-routes");
  await Promise.all(
    [...PAGES.values()].map((page) => access(path.join(pagesDir, page))),
  );
  const [realClientDir, realPagesDir] = await Promise.all([
    realpath(clientDir).catch(() => clientDir),
    realpath(pagesDir),
  ]);
  const normalizedHost = String(host || "127.0.0.1")
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  const context = {
    clientDir,
    pagesDir,
    realClientDir,
    realPagesDir,
    port,
    collectorPort: validatedCollectorPort,
    csp,
    loopbackOnly: LOOPBACK_BIND_HOSTS.has(normalizedHost),
  };
  const server = createServer((request, response) => {
    answer(request, response, context).catch(() => {
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      }
      if (!response.writableEnded) response.end("Internal server error\n");
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      if (address && typeof address === "object") context.port = address.port;
      resolve(server);
    });
  });
}
