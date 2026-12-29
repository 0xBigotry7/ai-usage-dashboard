# Working on BurnRings

## Start here

1. Read `CONTRIBUTING.md`, `docs/architecture.md`, `docs/security.md` and the relevant feature guide. For visible changes read `DESIGN.md`. Compare the current code with the docs before assuming a setting exists.
2. Check branch, commit and working tree. Keep private collectors, overrides, credentials, histories, screenshots with real identities and machine settings out of changes and build inputs. The Mac build copies the collector directory. Use a clean public checkout for packaging.
3. Keep behavior changes small. Record what previously failed, what runs locally, and what still needs an external account or service. Use synthetic homes and logs. Leave a running personal collector alone.

## Find the owner of a behavior

| Area | Start with | Check downstream |
| --- | --- | --- |
| CLI startup, doctor, status, install | `bin/cli.mjs`, `bin/cli-args.mjs`, `bin/menubar-install.mjs` | npm files list, packaged CLI, Mac application version |
| Provider setup | `bin/configure-lib.mjs`, `collector/private-env.mjs`, `collector/desktop-sources.json` | Write → restart → read → inventory → card. Recheck disabling and removing a field. |
| Collection | `collector/providers/index.mjs`, `collection-method.mjs` and `provider-refresh.mjs` under `collector/` | Cached readings, local logs, policy-controlled vendor calls, per-account isolation and backoff |
| Rings and resets | `collector/gauge.mjs`, `lib/quota-pace.ts`, Mac `QuotaPace.swift` and `ResetPeriod.swift` | Mac overview, menu, notch, widget, browser, public feed in `worker/resets/` |
| Settings and onboarding | `collector/network-policy.mjs`, Mac `NetworkConsent.swift`, `OnboardingView.swift`, `SettingsPage.swift`, `SourcesPage.swift` and `UsageMenuBarApp.swift` | Persisted collector settings, cold start, background timers, mode changes, outbound inspector |
| Web | `app/usage-dashboard.tsx`, `app/hooks/`, `app/components/`, `app/globals.css` | `/`, `/display`, CSP, hosted and loopback mode |
| BurnBoard | `collector/league/stats.mjs`, `route.mjs`, `ui.mjs`, `atlas/atlas.mjs`, `card.mjs` in that directory | Mac `LeaguePage.swift`, `LeagueExplorer.swift`, web frame, calendar, files, rankings and PNG |
| Sign-in and sync | Mac `CloudSyncClient.swift`, `collector/cloud-sync.mjs`, `collector/outbound-inspector.mjs`, `league/accounts.mjs`, `league/sync.mjs`, `league/sync.sql` | New database and upgrade, mixed-source batches, device management, opt-out, logout and pseudonym |
| Money and logs | `collector/cli-log-parsers.mjs`, `pricing.mjs`, `subscriptions.mjs`, `server.mjs`, `exporter.mjs` under `collector/` | Period, timezone, included providers, coverage and currency must match on all surfaces |
| Headless and fleet | `bin/agent-lib.mjs`, `collector/collector-lock.mjs`, `collector/fleet-merge.mjs` | Scope before access, local preview, concurrent desktop and agent, secondary devices |

Mac files above live in `apps/macos-menu-bar/Sources/UsageMenuBar/`. BurnBoard has a separate web runtime. A passing main dashboard build does not exercise that runtime.

## Contracts worth testing

- Prefer official local data and the provider’s own supported tools. Never add a required third-party monitor. Detect evidence without running a tool as a side effect. Check local quotas before configured CLI fallbacks. Online modes default to allowing queries. Test Local Only, explicit opt-outs, upgrades and isolated profiles without real logins. Do not infer a subscription tier from a folder or quota from tokens.
- Add a provider only with synthetic tests for a good reading, stale/partial windows, configuration and permission errors, account ambiguity and off mode. Validate CLI writer and collector loader together. Check aliases such as `opencode-local` and `opencode` across picker, history, export, sync and D1.
- Check that a rejected option fails closed. Use a fake transport to observe requested destinations before and after switching network modes. Compare each serialized body with its preview. Never use live accounts for fixtures, scrape a credential store, or submit to public boards in tests.
- Preserve explicit settings and user history on upgrades. A new `CREATE TABLE IF NOT EXISTS` definition alone cannot update an existing table. Exercise migration on a disposable database with old rows, then repeat the same sync twice.
- New strings belong in all seven Mac translation maps or the corresponding BurnBoard language tables. Collector messages visible on Mac count. Cover keyboard and screen reader names. Keep README, Chinese README, Mac guides and changelog synchronized.

## Verification

Use Node 22.19+ for the build. Packed CLI support begins at 22.13. On Mac use a full Xcode install for XCTest.

```sh
npm ci
npm run check
npm run audit:security
git diff --check
swift test --package-path apps/macos-menu-bar
swift build --package-path apps/macos-menu-bar
apps/macos-menu-bar/.build/debug/UsageMenuBar --demo --demo-page display
```

For a Mac smoke test use the documented `--demo-script` and `--demo-script-strict`, then check the resulting accessibility tree. The bundled demo skips live BurnBoard. Run the Atlas page in a separate browser or an isolated WKWebView with synthetic rows. The CLI, Swift and Worker tests cover different behavior.

Before calling a release available, verify the tag’s commit, the Release workflow’s publish job, GitHub’s latest asset and checksum, npm’s latest version, installation in a clean directory, and compatibility with existing installations. Leave production publishing, schema changes and public posts to an explicitly authorized release task.
