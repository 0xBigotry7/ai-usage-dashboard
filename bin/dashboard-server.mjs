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
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SECURITY_HEADERS } from "./security-headers.mjs";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const clientRoot = path.join(dist, "client");
const pagesRoot = path.join(dist, "server", "prerendered-routes");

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

// What the page on this computer may load and whom it may ask: its own files,
// the collector, and the League page the collector serves, which it frames.
// The framework starts the page from scripts written into it, so those cannot
// be refused. The hosted copy asks other addresses and is the Worker's to say.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' http://127.0.0.1:4317",
  "frame-src http://127.0.0.1:4317 http://localhost:4317",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function fileFor(pathname) {
  const page = PAGES.get(pathname);
  if (page) return path.join(pagesRoot, page);
  // Nothing the page needs has a name that starts with a dot. Refusing those
  // keeps ".." from leaving the folder, written with either slash, and leaves
  // out the notes the build keeps for itself (.vite, .assetsignore).
  if (/(^|[\\/])\./.test(pathname)) return null;
  return path.join(clientRoot, pathname);
}

async function answer(request, response) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    response.setHeader(name, value);
  }
  response.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  // No name that is served needs decoding, so the address is used as sent.
  const [pathname, query] = request.url.split("?", 2);
  // The hosted app sends a page asked for with a closing slash to its address
  // without one, and a bookmark made there is expected to work here.
  if (pathname.endsWith("/") && PAGES.has(pathname.slice(0, -1))) {
    const page = pathname.slice(0, -1);
    response
      .writeHead(308, { Location: query === undefined ? page : `${page}?${query}` })
      .end();
    return;
  }
  const file = fileFor(pathname);
  let body;
  try {
    if (file) body = await readFile(file);
  } catch {
    // No such file, or a folder.
  }
  if (!body) {
    response
      .writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
      .end("Not found\n");
    return;
  }
  // Node leaves the body out of the answer to a HEAD request by itself.
  response
    .writeHead(200, {
      "Content-Type":
        CONTENT_TYPES[path.extname(file)] || "application/octet-stream",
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
export async function serveDashboard({ host, port }) {
  await Promise.all(
    [...PAGES.values()].map((page) => access(path.join(pagesRoot, page))),
  );
  const server = createServer((request, response) => {
    void answer(request, response);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
