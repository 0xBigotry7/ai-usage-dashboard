/**
 * Source-checkout entry point for `npm run configure:kimi`.
 * The shared flow lives in bin/configure-lib.mjs so the published CLI
 * (`burnrings configure kimi`) runs exactly the same logic.
 */
import { runConfigureProvider } from "../bin/configure-lib.mjs";

process.exit(await runConfigureProvider("kimi"));
