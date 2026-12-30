# burnrings-core (Rust spike)

A spike, not a product: the BurnRings collector core and ONE source
(Antigravity, `agy`) ported from `collector/*.mjs` to Rust, to get real numbers
for the question "rewrite the collector in Rust, or stay on Node". Nothing in
the app uses it. The branch is not meant to be merged.

## Build and run

    cd rust/burnrings-core
    cargo build --release                 # target/release/burnrings-collector
    cargo build --profile small           # opt-level z, lto, strip, panic=abort
    cargo test                            # unit tests + a test that starts the binary
    cargo clippy --all-targets -- -D warnings

    # like the Node collector: no arguments, environment only
    HOME=/some/temp/home USAGE_HUB_PORT=14317 USAGE_HUB_PROVIDERS=antigravity \
      USAGE_HUB_AGY_BIN=/path/to/agy target/release/burnrings-collector
    curl http://127.0.0.1:14317/api/usage

It takes the same collector lock as the Node collector
(`~/.usage-hub/collector-lock.sqlite`) and writes the same `usage.db`, so do
not point it at a home folder a Node collector is using: give it its own HOME.

## The repository's black-box tests against this binary

    BURNRINGS_COLLECTOR_BIN=$PWD/rust/burnrings-core/target/release/burnrings-collector \
    BURNRINGS_COLLECTOR_SOURCES=antigravity \
      node --test tests/server.test.mjs tests/history-longterm.test.mjs \
        tests/subscriptions.test.mjs tests/wave2-integration.test.mjs \
        tests/outbound-inspector.test.mjs tests/antigravity-blackbox.test.mjs

`tests/collector-under-test.mjs` is the hook. Without the variables the tests
run the Node collector exactly as before.

## What is in it

| File | Ported from |
|---|---|
| `main.rs` | top level of `server.mjs`: port check, lock, IPC "listening", rounds, owner pid, signals |
| `http.rs` | request gate and routes of `server.mjs` |
| `collector.rs` | `refresh`, `publish`, `displaySnapshot` (`server.mjs`), `collectLocalProviders` (`providers/index.mjs`) |
| `source.rs` | the source trait (what `providers/index.mjs` expects of an adapter) |
| `antigravity.rs` | `providers/antigravity.mjs`, `cli-process.mjs` |
| `statusline.rs` | `agy-statusline.mjs` |
| `tokens.rs` | `local-token-logs.mjs`, the Antigravity reader of `league/local-logs.mjs` |
| `method.rs` | `collection-method.mjs` |
| `refresh.rs` | `provider-refresh.mjs` |
| `gauge.rs` | `gauge.mjs` |
| `history.rs` | `history.mjs`: schema, upsert rule, query, down-sampling, bounded retention |
| `settings.rs` | `private-env.mjs`, `desktop-preferences.mjs`, `network-policy.mjs`, poll interval |
| `lock.rs` | `collector-lock.mjs` (desktop mode) |
| `widget.rs`, `model.rs`, `text.rs` | widget answer, card shapes, helpers of `shared.mjs` |

SQLite: `rusqlite` with the `bundled` feature (SQLite compiled in), used for
`usage.db`, the lock file and reading the conversation databases read-only.

## Not ported

Every other source. Cost, subscriptions, export, Muse (answered 501); cloud
sync, fleet, outbound inspector, League (404). Reset detection (`/api/resets`
answers no events), billing cycles, history compaction, sleep/wake handling,
the on-disk token cache, the Orca export reader, `agy --version` for the
Sources page, 429/Retry-After handling. Unix only.
