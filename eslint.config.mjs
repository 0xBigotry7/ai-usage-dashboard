import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import globals from "globals";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // The collector, the CLI, the scripts and the tests are plain JavaScript
  // that TypeScript never reads, so a name that does not exist or a call that
  // is misspelled is caught here or not at all.
  {
    files: ["**/*.mjs"],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.node },
    // A backslash that changes nothing in a pattern is not a fault.
    rules: { "no-useless-escape": "off" },
  },
  // These run in the League page, not in Node.
  {
    files: ["collector/league/atlas/**/*.mjs", "collector/league/ui.mjs"],
    languageOptions: { globals: globals.browser },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
