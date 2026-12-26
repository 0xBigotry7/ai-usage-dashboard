import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

// The dashboard is split across a top-level component plus extracted
// components, hooks, and lib helpers; assert against the combined sources.
async function readDashboardSources() {
  const files = [
    new URL("../app/usage-dashboard.tsx", import.meta.url),
    new URL("../lib/copy-summary.ts", import.meta.url),
    new URL("../lib/format.ts", import.meta.url),
    new URL("../lib/provider-selectors.ts", import.meta.url),
    new URL("../lib/quota-pace.ts", import.meta.url),
    new URL("../lib/usage-load.ts", import.meta.url),
    new URL("../lib/usage-types.ts", import.meta.url),
  ];
  for (const dir of [
    new URL("../app/components/", import.meta.url),
    new URL("../app/hooks/", import.meta.url),
  ]) {
    for (const entry of await readdir(dir)) {
      files.push(new URL(entry, dir));
    }
  }
  const sources = await Promise.all(
    files.map((file) => readFile(file, "utf8")),
  );
  return sources.join("\n");
}

test("build contains the dashboard, dedicated display, brands, and protected routes", async () => {
  const [page, displayPage, dashboard, providerLogo, layout, routes, clientAssets, brandAssets, publicAssets] =
    await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/display/page.tsx", import.meta.url), "utf8"),
    readDashboardSources(),
    readFile(new URL("../app/provider-logo.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    Promise.all([
      readFile(new URL("../app/api/usage/route.ts", import.meta.url), "utf8"),
      readFile(new URL("../app/api/history/route.ts", import.meta.url), "utf8"),
      readFile(new URL("../app/api/ingest/route.ts", import.meta.url), "utf8"),
      readFile(new URL("../app/api/session/route.ts", import.meta.url), "utf8"),
    ]),
    // vinext moved client build output from assets/ to _next/ — accept either.
    readdir(new URL("../dist/client/assets/", import.meta.url)).catch(() =>
      readdir(new URL("../dist/client/_next/", import.meta.url), {
        recursive: true,
      }),
    ),
    readdir(new URL("../public/brands/", import.meta.url)),
    readdir(new URL("../public/", import.meta.url)),
  ]);

  assert.match(page, /<UsageDashboard \/>/);
  assert.match(displayPage, /<UsageDashboard displayMode \/>/);
  assert.match(layout, /AI Usage Dashboard/);
  assert.match(layout, /openGraph/);
  assert.ok(publicAssets.includes("og.png"));
  assert.match(dashboard, /AI Usage Dashboard/);
  // The page names no source of its own: which ones exist is the collector's to say.
  assert.doesNotMatch(dashboard, /OpenAI Codex|Kimi Code/);
  assert.match(dashboard, /Token usage · layered views/);
  assert.match(dashboard, /Tokens recorded today/);
  assert.match(dashboard, /Recorded this subscription cycle/);
  assert.match(dashboard, /Tokens recorded past 7 days/);
  assert.match(dashboard, /Quota conversion/);
  assert.match(dashboard, /At this pace:/);
  assert.match(dashboard, /npx ai-usage-hub configure/);
  assert.match(dashboard, /usage-hub-collector-port/);
  assert.match(dashboard, /Input \+ output = total/);
  assert.match(dashboard, /cached input and reasoning output are subsets, not added twice/);
  assert.match(dashboard, /counted over another period on the card/);
  assert.match(dashboard, /History truncated; showing only the most recent data/);
  assert.match(dashboard, /Dashboard display settings/);
  assert.match(dashboard, /Warn when used reaches/);
  assert.match(dashboard, /Copy a sanitized usage summary/);
  assert.match(dashboard, /Credentials never leave this machine/);
  assert.match(dashboard, /PRIVATE DISPLAY/);
  assert.match(dashboard, /DedicatedDisplay/);
  assert.match(dashboard, /Collecting history/);
  assert.match(dashboard, /Data stale/);
  assert.doesNotMatch(dashboard, /setCompact|dashboard--compact/);
  assert.doesNotMatch(dashboard, /missing-window/);
  assert.match(providerLogo, /BRAND_ASSETS/);
  const marks = [...providerLogo.matchAll(/"\/brands\/([\w-]+\.svg)"/g)].map((match) => match[1]);
  assert.ok(marks.length > 0);
  for (const file of marks) assert.ok(brandAssets.includes(file), `${file} is missing from public/brands`);
  assert.ok(routes.every((route) => /is(Viewer|Ingest)Authorized/.test(route)));
  // Current vinext uses hash-only filenames. Verify the source-to-chunk
  // mapping and actual bundle content, not a cosmetic filename convention.
  const manifest = JSON.parse(await readFile(
    new URL("../dist/client/.vite/manifest.json", import.meta.url), "utf8",
  ));
  const dashboardChunk = Object.values(manifest).find((entry) => entry.name === "usage-dashboard");
  assert.ok(dashboardChunk, "dashboard has a client manifest entry");
  assert.match(dashboardChunk.file, /^(?:_next|assets)\/[\w/.-]+\.js$/);
  const builtDashboard = await readFile(new URL(`../dist/client/${dashboardChunk.file}`, import.meta.url), "utf8");
  assert.match(builtDashboard, /Tokens recorded today/);
  assert.ok(clientAssets.some((file) => String(file).endsWith(".js")));
  assert.doesNotMatch(dashboard, /codex-preview|react-loading-skeleton/);
});
