import vinext from "vinext";
import { defineConfig, type Plugin } from "vite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const sitesPluginUrl = new URL("./build/sites-vite-plugin.ts", import.meta.url);

const SITE_CREATOR_PLACEHOLDER_DATABASE_ID =
  "00000000-0000-4000-8000-000000000000";

function readHostingConfig() {
  try {
    return JSON.parse(
      readFileSync(resolve(".openai", "hosting.json"), "utf8"),
    ) as { d1?: string | null; r2?: string | null };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { d1: "DB", r2: null };
    }
    throw error;
  }
}

const { d1, r2 } = readHostingConfig();
const d1DatabaseName =
  process.env.USAGE_HUB_D1_DATABASE_NAME || "ai-usage-dashboard";
const d1DatabaseId =
  process.env.USAGE_HUB_D1_DATABASE_ID ||
  SITE_CREATOR_PLACEHOLDER_DATABASE_ID;
const r2BucketName =
  process.env.USAGE_HUB_R2_BUCKET_NAME || "ai-usage-dashboard";

// macOS Seatbelt blocks FSEvents, so Codex previews need polling for HMR.
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === "seatbelt";

const localBindingConfig = {
  main: "./worker/index.ts",
  compatibility_flags: ["nodejs_compat"],
  d1_databases: d1
    ? [
        {
          binding: d1,
          database_name: d1DatabaseName,
          database_id: d1DatabaseId,
          // Where `wrangler d1 migrations apply` finds the schema.
          migrations_dir: "drizzle",
        },
      ]
    : [],
  r2_buckets: r2
    ? [
        {
          binding: r2,
          bucket_name: r2BucketName,
        },
      ]
    : [],
};

export default defineConfig(async () => {
  // Keep Wrangler and Miniflare state project-local. These are non-secret tool
  // settings; application environment belongs in ignored `.env*` files.
  process.env.WRANGLER_WRITE_LOGS ??= "false";
  process.env.WRANGLER_LOG_PATH ??= ".wrangler/logs";
  process.env.MINIFLARE_REGISTRY_PATH ??= ".wrangler/registry";
  // Miniflare would ask workers.cloudflare.com where this computer is, to fill
  // in `request.cf`, which nothing here reads. A local run contacts nobody.
  process.env.CLOUDFLARE_CF_FETCH_ENABLED ??= "false";

  // Wrangler snapshots its log path while the Cloudflare plugin is imported.
  const [{ cloudflare }, { sites }] = await Promise.all([
    import("@cloudflare/vite-plugin"),
    import(sitesPluginUrl.href) as Promise<{ sites: () => Plugin }>,
  ]);

  return {
    // The collector only answers pages on port 3000, or on PORT when it is set.
    // On any other port the dashboard loads but never gets a reading, so a busy
    // port is an error instead of a quiet move to the next one.
    server: {
      port: Number(process.env.PORT) || 3000,
      strictPort: true,
      ...(isCodexSeatbeltSandbox && {
        watch: { useFsEvents: false, usePolling: true },
      }),
    },
    plugins: [
      // `ai-usage-hub` serves the two pages as files, without this app's
      // server: render them once here. The Worker still renders per request.
      vinext({ prerender: true }),
      sites(),
      cloudflare({
        viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        config: localBindingConfig,
      }),
    ],
  };
});
