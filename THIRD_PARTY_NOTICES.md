# Third-party notices

BurnRings includes and references open-source software. The lockfile
is the authoritative record for installed package versions and transitive
dependencies; each dependency remains subject to its own license.

## Simple Icons

The marks of Linux, Debian, Ubuntu, Fedora, Arch Linux, Linux Mint, NixOS and
Raspberry Pi (`public/brands/os-*.svg`) are from
[Simple Icons](https://github.com/simple-icons/simple-icons), released under
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/). The Windows mark
was drawn for BurnRings. They only identify the system of a synced computer.
The logos and trademarks belong to their respective owners.

## Lobe Icons

Provider SVG artwork under `public/brands/` was sourced from
[`@lobehub/icons-static-svg` 1.94.0](https://www.npmjs.com/package/@lobehub/icons-static-svg),
which is published by the
[Lobe Icons project](https://github.com/lobehub/lobe-icons).

Bundled provider marks include Claude, Codex, OpenAI, Kimi, DeepSeek,
OpenRouter, GitHub Copilot, Antigravity, Gemini, Cursor, OpenCode, and GitHub. The
Codex path is normalized for the native renderer. They are used only
to identify compatible services. These product names, logos, and trademarks
belong to their respective owners. Inclusion does not imply affiliation,
endorsement, or sponsorship.

Lobe Icons is licensed under the following terms:

```text
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Source: [Lobe Icons license](https://github.com/lobehub/lobe-icons/blob/master/LICENSE).

## CodexBar

[CodexBar](https://github.com/steipete/CodexBar) informed interface and
architecture decisions around menu-bar information density, provider
separation, warning thresholds, and refresh behavior. Version 0.8.0 introduced
small, normalized-schema adaptations of the pace projection and quota-alert
state behavior, plus a focused adaptation of CodexBar's native status-item
placement approach for macOS 26. Version 0.8.1 adds original local accounting
informed by its rollout-lineage scanner and daily cost views: explicit fork
metadata, ancestor replay detection, separation of observed “today” tokens from
quota pressure, and input/output/cache breakdowns. The normalized schema,
JavaScript parser, replay matcher, React UI, and Swift rows were implemented for
this project; no complete CodexBar source file, provider parser, daily report,
or pricing implementation is vendored.

The detailed implementation review used
[commit `cc8da27cec92029a6435bfee4a703a719290234e`](https://github.com/steipete/CodexBar/tree/cc8da27cec92029a6435bfee4a703a719290234e).
CodexBar is available under the MIT License, copyright (c) 2026 Peter
Steinberger. The adapted source areas and reuse decisions are listed in
[Attribution and provenance](docs/attribution.md#codexbar-implementation-review).

CodexBar is licensed under the following terms:

```text
MIT License

Copyright (c) 2026 Peter Steinberger

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The separate `steipete/homebrew-tap` repository was inspected only to understand
the release-to-cask workflow. It had no license file at reviewed commit
[`986e7d5`](https://github.com/steipete/homebrew-tap/tree/986e7d59be28c2b59ea1f5fdfb5ce3a7c3d07bd8),
so no cask source from that repository is copied. Any future cask for this
project must be written independently against the
[Homebrew Cask Cookbook](https://docs.brew.sh/Cask-Cookbook).

[ccusage](https://github.com/ccusage/ccusage) demonstrates a provider-neutral
approach to local CLI usage analysis. No ccusage source code is vendored here.

For a more complete dependency and provenance summary, see
[Attribution and provenance](docs/attribution.md).

## BurnBoard

The League page ships with code and data from other projects. Each keeps its
notice beside it in `collector/league/atlas/`, which is part of the npm package
and of the macOS app.

- **QR Code Generator** (qrcode-generator 1.4.4), copyright (c) 2009 Kazuhiko
  Arase, MIT License. Vendored as `qr.vendor` with an ES module export added.
  The full notice is in `QR-NOTICE.txt`.
- **Tokscale** reference data in `catalog.json`: Data: Tokscale
  (<https://tokscale.ai>), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **Epoch AI** and **LMArena** benchmark scores in `catalog.json`, CC BY 4.0,
  filtered to numeric scores.
- **models.dev** model prices in `catalog.json`, copyright (c) 2025 models.dev,
  MIT License.

`DATA-NOTICES.txt` names the Tokscale revision the data was taken from and
carries the full notices.

## Public reset feed

None of the upstream reset feeds is bundled in the npm package or the macOS app.
When the user enables **Reset news and forecasts** in the macOS app, the app
reads a normalized public feed assembled by the separate Worker in
`worker/resets/`, which links back to each publisher and primary source post:

- **SI Resets** (<https://si-resets.com/>) — sourced reset announcements and
  deadlines, licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **AI Resets** (<https://airesets.dev/>, forecasts at
  <https://airesets.dev/forecast/>) — verified reset announcements and 24- /
  48-hour forecast models, licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **codex-reset.com** (<https://codex-reset.com/>, developer feed documentation
  at <https://codex-reset.com/developers/>) — Codex reset timeline, joint
  cadence probabilities, and dated-commitment announcement scores.

See [`worker/resets/README.md`](worker/resets/README.md#evidence-and-credits)
and [Attribution and provenance](docs/attribution.md#public-reset-feed).

## Web dashboard runtime

The built web dashboard under `dist/client/`, which the npm package ships,
contains code from these packages. All are under the MIT License, whose text
appears above; each keeps its own copyright.

- [React](https://github.com/react/react), React DOM and Scheduler: copyright
  (c) Meta Platforms, Inc. and affiliates.
- [vinext](https://github.com/cloudflare/vinext): copyright (c) 2026
  Cloudflare, Inc.

## Quota collection choices

Orca's ability to surface both session readings and account queries inspired
the choice of methods. This implementation is original. No Orca code, assets
or dependencies are distributed, and no Orca license is required to use it.

## Token Monitor

BurnRings Wave 2 includes original JavaScript implementations informed by
[Token Monitor (`Javis603/token-monitor`)](https://github.com/Javis603/token-monitor)
across domestic and relay quota adapters (`zai`, `zaiteam`, `minimax`,
`volcengine`, `alibaba/cli`, `thirdparty`), currency and exchange-rate fetching
(`exchangeRates.js`, `currency.js`), subscription payback calculation
(`subscriptionDisplay.js`), live burn-rate and adaptive polling
(`tokenRatePresentation.js`, `limits/burnRate.js`), CSV/JSON export
(`exporter.js`), and the headless multi-machine agent and hub merge protocol
(`src/agent/*`, `collectorLock.js`, `limits/core.js`, `usage.js`).

Token Monitor is licensed under the following terms:

```text
MIT License

Copyright (c) 2026 Javis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Source: [Token Monitor license](https://github.com/Javis603/token-monitor/blob/main/LICENSE).

## Tokscale

BurnRings Wave 2 local CLI log normalization and multi-tier model pricing
resolution were informed by [Tokscale (`junhoyeo/tokscale`)](https://github.com/junhoyeo/tokscale)
and its fork [`Javis603/tokscale`](https://github.com/Javis603/tokscale)
(reviewed at commit `cd0294aa`), specifically local CLI session log schemas and
normalization (`opencode.rs`, `opencode_schema.rs`, `gemini.rs`, `qwen.rs`,
`commandcode.rs`, `clients.rs`, `scanner.rs`) and model pricing resolution and
tiered cost computation (`pricing/mod.rs`, `pricing/lookup.rs`,
`pricing/aliases.rs`).

Tokscale is licensed under the following terms:

```text
MIT License

Copyright (c) 2025 Junho Yeo

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Source: [Tokscale license](https://github.com/junhoyeo/tokscale/blob/main/LICENSE).

## External public data sources (Wave 2)

When online refresh is explicitly requested by the user, BurnRings Wave 2 can
fetch public pricing and exchange-rate feeds (and always ships offline defaults
when offline):

- **Exchange rates**: [`@fawazahmed0/currency-api`](https://github.com/fawazahmed0/exchange-api),
  dedicated to the public domain under CC0-1.0.
- **Model pricing catalogs**:
  - [LiteLLM](https://github.com/BerriAI/litellm) (`model_prices_and_context_window.json`), MIT License.
  - [OpenRouter](https://openrouter.ai/api/v1/models) public model pricing API.
  - [models.dev](https://github.com/anomalyco/models.dev) (`/api.json`), MIT License.
