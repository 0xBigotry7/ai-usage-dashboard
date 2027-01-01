# Contributing

Contributions are welcome, especially provider adapters, synthetic fixtures,
accessibility improvements, small-screen QA, and documentation.

Read [AGENTS.md](AGENTS.md) for the module map and [DESIGN.md](DESIGN.md) for visual conventions, accessibility and screenshot checks.

## Development

Use Node.js 22.19+ for the locked build tools, or a current 24.x or 26.x
release. The published CLI runs on Node.js 22.13+. The package tests use
`zip`, `unzip` and `tar` on macOS or Linux.

```bash
npm ci
npm run check
```

`npm run check` runs ESLint, TypeScript and `npm test`. The latter runs the
following stages in order.

1. `npm run test:unit` discovers source tests recursively, including
   `tests/` and `worker/resets/`. Name a new suite `*.test.mjs`.
2. `npm run build` builds the browser dashboard.
3. `npm run test:built` verifies the npm contents, checks the rendered HTML
   and Worker preview, then exercises the installed CLI in a temporary home.
   Use `*.built.test.mjs` for new tests that need build output.

Tests run with an empty home folder, so they never read your own sign-ins or
usage. Run single files the same way, not with `node --test`:
`node scripts/run-tests.mjs unit tests/release.test.mjs`.

Keep fixtures synthetic. Add every public runtime file in `bin/` or
`collector/` to `package.json`’s `files` list. Work from a clean public
checkout when testing a package. The macOS app embeds the entire collector
directory. See [package checks](docs/macos-release.md#package-checks).

### The macOS app

Use macOS 14 or newer. The app build needs a Swift toolchain and the macOS SDK.
For `swift test`, select an Xcode installation that includes XCTest.

```bash
swift test --package-path apps/macos-menu-bar
npm run menubar -- --demo
```

`--demo` opens the app on synthetic data, without a collector or an account. The
[macOS guide](apps/macos-menu-bar/README.md#offline-demo-and-documentation-screenshots)
lists flags for a given page, width, language, or appearance.

- A new string needs a translation in every table of `Translations.swift`.
  `LocalizationTests` fails when a table has an entry the others don't. If you
  don't speak a language, say so in the pull request and somebody can check it.
- The BurnBoard page is a web page with its own texts. Write each one as
  `t('English', '简体中文')` and add the other languages to
  `collector/league/atlas/words.mjs`. `npm test` fails while one is missing.
- After a visible change, run `node scripts/capture-menu-bar-preview.mjs` and
  commit the pictures it redraws.
- Try the change in light and dark mode, in a narrow window, and with Reduce
  Motion on.

### Comments

Say why, not what: a vendor's quirk, a limit that looks arbitrary, an order that
matters. Plain sentences; no restating the line below.

## Pull requests

- Keep changes focused and explain the behavior being changed.
- Add fixture-driven tests for provider response changes.
- Never commit real credentials, account IDs, hostnames, usage payloads, CLI
  logs, home-directory paths, or deployment resource IDs.
- Do not estimate a missing quota percentage.
- Label inferred reset times and token values as estimates.
- Update `docs/attribution.md` and `THIRD_PARTY_NOTICES.md` when adapting logic,
  design, data, or code from another project.
- When a user would notice the change, update `CHANGELOG.md` and the README, and
  the Chinese versions (`README.zh-CN.md`,
  `apps/macos-menu-bar/README.zh-CN.md`) with it.

Before submitting:

```bash
npm run check
git diff --check
```

## Adding a provider

1. Add one adapter under `collector/providers/`.
2. Register it in `collector/providers/index.mjs`.
3. Normalize into the shared provider/window/token schema.
4. Keep credentials outside the returned provider object.
5. Add synthetic normalization and sanitizer tests.
6. Document whether the endpoint is public and stable.
7. Verify desktop and compact views with missing windows and error states.

[Provider development](docs/provider-development.md) has the full contract.

Private or machine-specific collectors should not be committed. Use the custom
sanitized snapshot protocol instead.

## Code of conduct

Be respectful, keep technical disagreement specific, and do not publish another
person's account or usage data. The [Code of Conduct](CODE_OF_CONDUCT.md) has
the full text and how to report a problem. A security problem goes through the
[security policy](SECURITY.md), not a public issue.
