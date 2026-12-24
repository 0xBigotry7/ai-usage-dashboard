# Dependency security maintenance

Verified 2026-11-22 against the npm advisory database. This is a point-in-time
dependency audit, not a claim that all application security issues are absent.
The versions named here are those of each date; `package-lock.json` has the
current ones.

## Changes

Baseline: 28 affected packages (2 critical, 15 high, 11 moderate), including
13 production dependency findings. After updating and resolving the lockfile:
**0 findings in both the full and production-only dependency trees**.

- Next.js / eslint-config-next: 16.2.12 → 16.4.6.
- React / React DOM / react-server-dom-webpack: 19.2.8 → 19.3.1, aligned with
  vinext's peer requirements.
- vinext: 0.2.1 → 1.4.6; the old release pins vulnerable image-size and OG
  dependencies. This retains the same framework and Cloudflare build target.
- RSC plugin: 0.5.32 → 0.5.39; compatible Vite and Cloudflare build tools are
  resolved in the lockfile.
- Existing sharp override: 0.35.0 → 0.35.5.
- Scoped `satori → fflate` override: 0.7.5, the same-series security patch for
  its pinned 0.7.3. Remove this override when upstream adopts a patched version.
- Other compatible transitive fixes are recorded in `package-lock.json`.

Relevant upstream advisories:

- [React RSC remote code execution](https://github.com/react/react/security/advisories/GHSA-xqc2-xf4c-x3h3)
- [Next.js image optimization remote code execution](https://github.com/vercel/next.js/security/advisories/GHSA-2464-fhr4-w9xw)
- [image-size parser denial of service](https://github.com/advisories/GHSA-w3rx-r6r6-pgpr)
- [sharp image-library vulnerabilities](https://github.com/advisories/GHSA-wq5f-xc86-pv6w)
- [fflate malformed ZIP64 denial of service](https://github.com/advisories/GHSA-px8p-9vwx-vf98)

## 2026-12-16 maintenance

The audit gate began failing on every pull request when new advisories were
published against transitive dependencies. Baseline: 8 affected packages
(1 critical, 4 high, 2 moderate, 1 low), in both the full and the
production-only trees. After `npm audit fix`, which changed only
`package-lock.json`: **0 findings in both trees**. No direct dependency range
and no override changed.

- cross-spawn: 7.0.6 → 7.1.2 (critical: command and argument injection when
  spawning batch files on Windows).
- ws: 8.21.0 and a nested 8.22.0 → 8.23.1 (high: memory exhaustion through
  automatic pong responses). The fix arrives with the Cloudflare tooling:
  wrangler 4.164.0 → 4.171.0, miniflare 5.20261117.0-beta → 5.20261201.0-beta,
  @cloudflare/vite-plugin 1.70.1 → 1.72.2.
- semver: 6.3.1 → 6.3.2 and 7.8.0 → 7.8.6 (moderate: ReDoS in range parsing).
- terser: 5.47.1 → 5.51.4 (moderate: source content leak through input
  source maps).
- minimatch: 11.0.9 → 11.0.13 (low).

Advisories:

- [cross-spawn command injection](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)
- [ws memory exhaustion](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)
- [node-semver ReDoS](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)
- [terser source map leak](https://github.com/advisories/GHSA-6jpm-p5cq-9q44)
- [minimatch cache-key bypass](https://github.com/advisories/GHSA-3924-r96c-gp9w)

## Verification and boundaries

```bash
npm ci
npm run audit:security
npm audit --omit=dev
npm run check
npm run build:menubar
```

`audit:security` also runs in CI, once a day on `main`, and before a release,
and fails on high/critical findings. Audit availability depends on the
registry; failures must be investigated, not silenced with `--force`,
exclusions, or a lower threshold.

The audit covers this repository: the tools it is built with and what the
hosted dashboard bundles. `overrides` in `package.json` apply only here. The
npm package itself has no dependencies, so `npx ai-usage-hub` installs nothing
that could carry an advisory. Published versions up to 0.10.2 still depend on
vinext 0.2.1 and report advisories listed above; upgrading is the fix.

The runtime regression test starts the built **Cloudflare Workers** preview on
an ephemeral loopback port, verifies `/` and `/display` render, and confirms
unauthenticated usage/history/ingest and invalid login codes are rejected. It
does not start the collector or access real accounts. The Cloudflare-target
bundle is tested with Vite preview. The npm package is tested as packed:
`tests/cli-start.test.mjs` unpacks it and starts `ai-usage-hub` from it.

Client asset assertions use the manifest and actual JS contents because current
vinext emits hash-only filenames. No authorization assertion was removed.

No provider adapter, polling policy, credential file, installed application,
private deployment script, or running collector is changed by this update.
Generated build artifacts are local only and must not be committed. Updating
the source does not automatically install an app, publish npm, or deploy a
hosted instance; those are separate operations.
