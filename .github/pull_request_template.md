# Summary

<!-- What behavior does this change, and why? Keep the change focused. -->

## Checklist

- [ ] No real credentials, account IDs, hostnames, usage payloads, CLI logs,
      home-directory paths, or deployment resource IDs anywhere in the diff —
      all fixtures are synthetic.
- [ ] Tests added or updated (fixture-driven tests for provider response
      changes).
- [ ] `npm run check` passes locally (lint, typecheck, unit tests, build,
      package verification, rendered-output checks).
- [ ] `git diff --check` is clean.
- [ ] If runtime files were added or removed under `bin/` or `collector/`:
      `package.json` `files` is updated (`npm run verify:package`).
- [ ] If UI strings were added to the macOS app or AI Usage League: all eight
      languages are updated in `Translations.swift` /
      `collector/league/atlas/words.mjs`.
- [ ] If logic, design, or code was adapted from another project:
      `docs/attribution.md` and `THIRD_PARTY_NOTICES.md` are updated with the
      source and license.
- [ ] If user-visible behavior changed: relevant docs (`README.md`, `docs/`,
      `CHANGELOG.md`) are updated, and the Chinese versions
      (`README.zh-CN.md`, `apps/macos-menu-bar/README.zh-CN.md`) with them.
- [ ] No estimated quota percentages are invented; inferred reset times and
      token values are labeled as estimates.
