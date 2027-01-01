# Security policy

## Supported versions

Security fixes are applied to `main` and shipped in the next published npm and
GitHub release (`npx burnrings@latest`). Earlier release lines are not
maintained separately; upgrade to the latest release for fixes.

## Local-first threat model

See [docs/security.md](docs/security.md) for the full architecture and
[docs/dependency-security.md](docs/dependency-security.md) for the dependency
audit gate.

- **Loopback-only collector.** By default the collector binds `127.0.0.1:4317`,
  rejects non-loopback `Host` headers, and enforces `Origin` / `Sec-Fetch-Site`
  checks on sensitive routes. There is no telemetry or analytics.
- **Same-machine trust boundary.** The loopback HTTP API has no password: any
  local process or user account on the same machine can read normalized usage,
  model token counts, and (via `/api/sources`) the local paths you set or that
  were found. Do not run the collector on a multi-user host shared with
  untrusted local users.
- **Credentials and logs.** Vendor CLIs (`codex`, `claude`, `grok`, `agy`,
  `opencode`, `kimi`) keep and renew their own sign-ins. Those of Codex and Kimi,
  and the Go key OpenCode saved, are read in place, sent only to their own vendor,
  and never renewed, rewritten or copied. The Go key is sent only if OpenCode
  can't report the plan itself. Claude's is not read unless you choose that.
  Optional API keys live in `0600` files you own (`~/.usage-hub/env` and
  `~/.usage-hub/desktop-connections.json`, plaintext on disk) and never enter
  the browser, SQLite, or cloud sync. Session logs are parsed for numeric
  counters and session lineage only — prompt and response text is never stored
  or exported.
- **Outbound network boundaries.** To read quotas, the collector contacts only
  the vendors of the tools it [finds signed in](docs/configuration.md#automatic-discovery)
  and of the sources you configure (or reads local files only in **Passive**
  mode). This is on from the first launch and can be turned off per source, for
  all of them, or with **Local Only**. The macOS app checks GitHub once a day
  for new releases unless **General › When a new version is out** is set to
  **Only on request**. **Reset news and
  forecasts** (`ai-resets.sailinglabs.ai`), **BurnBoard** public boards
  (`tokscale.ai`, `viberank.app`, `clawdboard.ai`) and community submissions
  (`league-api.sailinglabs.ai`), and Cloudflare cloud sync (strict numeric/display
  allowlist) are all off by default.

## Reporting

Report a vulnerability privately through
[GitHub's private vulnerability reporting](https://github.com/0xBigotry7/burnrings/security/advisories/new)
for this repository. Only the maintainers see the report.

If that form is not available to you, open a
[bug report](https://github.com/0xBigotry7/burnrings/issues/new/choose)
that says only that you have a security report to make, with no details, and a
maintainer will arrange a private channel.

Do not include real OAuth tokens, API keys, view codes, ingest tokens, raw CLI
logs, personal usage data, or a live vulnerable deployment in a public issue.

Useful reports include:

- the affected commit;
- the trust boundary that can be crossed;
- a minimal reproduction using synthetic values;
- the expected impact;
- a suggested mitigation, if known.

General provider endpoint breakage without a security impact can be filed as a
normal compatibility issue.
