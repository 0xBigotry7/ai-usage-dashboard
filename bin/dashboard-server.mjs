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
import { readFile } from "node:fs/promises";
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
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  let pathname;
  let file;
  let body;
  try {
    pathname = decodeURIComponent(request.url.split("?", 1)[0]);
    file = fileFor(pathname);
    if (file) body = await readFile(file);
  } catch {
    // No such file, a folder, or an address that is not valid text.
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

/** Resolves once the port is held; rejects when it cannot be. */
export function serveDashboard({ host, port }) {
  const server = createServer((request, response) => {
    void answer(request, response);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
