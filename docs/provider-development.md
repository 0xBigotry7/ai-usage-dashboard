# Provider development

## Adapter contract

A local adapter exports an async collection function:

```js
export async function collectExampleUsage(env = process.env) {
  return {
    id: "example-ai",
    name: "Example AI",
    shortName: "EA",
    accent: "#8bb8ff",
    state: "ready",
    plan: "Pro",
    source: "Example API",
    sourceKind: "api_key",
    updatedAt: new Date().toISOString(),
    windows: [],
    balance: null,
    message: null,
    tokenUsage: null,
    tokenEstimates: []
  };
}
```

Register it in `collector/providers/index.mjs`. Add the exact public file
path to the `files` array in `package.json`. Keep machine-specific adapters
outside `collector/` since it also ships inside the Mac app. See
[package checks](macos-release.md#package-checks).

## Required behavior

- Use a stable lowercase ID matching `^[a-z0-9][a-z0-9_-]{0,31}$`.
- Never return credentials, account IDs, paths, prompts, or raw provider
  responses. `host` is for this computer only: `outboundSnapshot()` leaves it out.
- Preserve missing data as `null` or an absent window.
- Use `providerError()` for consistent authentication and connection states.
- Validate credential-free HTTPS overrides before fetching.
- Add timeouts to network calls.

## Windows

Each window contains:

```ts
{
  id: string;
  label: string;
  durationSeconds: number;
  usedPercent: number | null;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  resetsAt: string | null;
  // Optional, when one plan holds more than one allowance:
  group?: string;      // name of the allowance this limit belongs to
  groupBrand?: string; // brand whose color it takes
  groupRank?: number;  // order; the lowest is the plan's main allowance
}
```

`collector/gauge.mjs` turns windows into rings for the macOS cards. Give each
limit that can stop work on its own its real `durationSeconds`; the longest one
becomes the outer ring and the headline. Put a split by app or by model in
`usageDetails` instead, since it isn't a limit.

A prepaid source sets `billing: "prepaid"` and a `balance`, and leaves the
percentage out. The collector then works out the spend from the balances it
kept.

Do not reconstruct a percentage when the provider does not supply enough
information. Reset-time inference belongs to the shared UI and only runs after
an observed history drop.

## Token estimates

Use `quota_percentage` when multiplying a real weekly percentage by a
configured capacity. Use `session_logs` only for local numeric token counters.
Use `api_usage` for exact tokens returned by a documented usage endpoint; set
`estimated: false` and include `requestCount` when available. Keep methods
separate in `tokenEstimates[]`; do not add overlapping scopes.

Every new token method should declare a stable `periodId` and `scope`. Current
values are `today`, `weekly_cycle`, `rolling_7d`, and `weekly_quota`, with
`local_device`, `account`, or `calibrated_quota` scope. When the provider
supplies a breakdown, maintain `totalTokens = inputTokens + outputTokens`;
cached input and reasoning output are subsets, not additional totals.

```js
{
  basis: "api_usage",
  periodId: "rolling_7d",
  scope: "account",
  estimated: false,
  totalTokens: 123456,
  inputTokens: 120000,
  outputTokens: 3456,
  periodSeconds: 604800,
  requestCount: 42,
  models: [
    {
      id: "example-model",
      label: "example-model",
      estimatedTokens: 123456,
      requestCount: 42,
      countedInTotal: true
    }
  ],
  assumption: "Exact usage returned by the provider API."
}
```

## Asking a command-line tool

Prefer the vendor's own tool over handling its token: the tool owns the sign-in
and renews it. `antigravity.mjs` and `grok.mjs` are short examples.

- Start it with `clientEnvironment()` from `collector/shared.mjs`, which passes
  `HOME`, `PATH`, locale, and proxy settings but none of the keys in the private
  env file.
- Set a time limit and an output limit.
- Use a command that reports usage. Never send a prompt to learn a quota.
- When the tool isn't signed in, return `auth_error` with a message that says
  what the user should do.

## Registry and configuration

Add the adapter to `providerAdapters` in `collector/providers/index.mjs`.
Default adapters may use `defaultEnabled: true`. Optional adapters should
provide a credential-presence predicate:

```js
{
  id: "example-ai",
  name: "Example AI",
  configured: (env) => Boolean(env.EXAMPLE_API_KEY?.trim()),
  collect: collectExampleUsage
}
```

Do not render every unsupported provider as an error card. An optional adapter
should disappear cleanly until configured.

Check each place that knows a source by name.

- `collector/desktop-sources.json`: the source's entry on the macOS app's
  **Sources** page. Each field is a variable from the environment reference with
  a `kind` (`executable`, `directory`, `file`, `snapshot`, `secret`, `text`,
  `toggle`). Its `name` is shown as written, unless `Translations.swift` has an
  entry for it. Its `help` and every `label` are translated: write them in
  English here, and add an entry for each language to `Translations.swift`.
  `swift test` fails while one is missing.
- `public/brands/`: an SVG mark and the brand's color in `palette.json`. The mark
  is looked up by source id in `BRAND_ASSETS` (`app/provider-logo.tsx`) and
  `BrandAssets.names` (`UsageMenuBarApp.swift`). Without one the card shows the
  `shortName`, and without a color the one the adapter sends.
- `PROVIDER_ORDER` in `lib/remote-usage.ts`: the order on the hosted dashboard.

For CLI setup, keep `bin/configure-lib.mjs` and the explicit allowlist in
`collector/private-env.mjs` in sync. Test a cold restart under a synthetic HOME.
For log sources, update BurnBoard selection, desktop setup, the sync contract,
the fresh Worker schema and the upgrade migration together.

## Testing checklist

- successful normalization;
- missing windows;
- authentication error;
- malformed or partial provider response;
- sanitizer rejects extra secret-like fields;
- desktop and compact rendering;
- the card in the macOS app (`npm run menubar`);
- `npm run check`.

All fixtures must be synthetic.
