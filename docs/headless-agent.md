# BurnRings Headless Multi-Machine Agent (`burnrings agent`)

Run BurnRings passively on secondary Macs (such as an always-on Mac mini) and headless Linux servers, streaming local CLI token logs and optional read-only quota readings into a single primary BurnRings Hub without ever triggering active Claude Code probes.

---

## Architecture Overview

- **Primary Hub (`collector/server.mjs`)**: Accepts machine snapshots on `POST /api/fleet/ingest` and serves merged fleet totals + deduplicated quotas on `GET /api/fleet/summary`.
- **Headless Agent (`burnrings agent`)**: Scans local CLI session logs (`codex`, `claude`, `kimi`, `antigravity`), optionally collects passive/API-key quotas, coalesces bursty limit updates, and pushes snapshots over HTTPS, Tailscale, or an SSH tunnel.
- **Single-Collector Kernel Lock (`~/.usage-hub/collector-lock.sqlite`)**: Uses Node's built-in `node:sqlite` advisory locking (`BEGIN EXCLUSIVE` for the desktop app, `BEGIN IMMEDIATE` for the headless agent). The lock file is **never unlinked** so inode identity stays intact, and the OS kernel automatically releases the lock on crash or `SIGKILL`. Conflicts fail fast with `COLLECTOR_BUSY` and identify the holding owner (`desktop` vs `agent`).

---

## Subcommands

| Command | Purpose | Lock / Disk Writes | Network |
| --- | --- | --- | --- |
| `burnrings agent setup` | Interactive TTY wizard: prompts Hub URL, shared secret (muted), unique `deviceId`, clients, and `--passive-only`; verifies Hub auth before writing `~/.usage-hub/agent-config.json` (`0600`). Refuses non-TTY. | Writes config (`0600`) after verification | `GET /api/fleet/summary` |
| `burnrings agent doctor` | Read-only check of local CLI log paths, passive-mode enforcement, config status, and Hub reachability/auth. | None | Optional `GET /api/fleet/summary` |
| `burnrings agent run` | Continuous foreground daemon with FS watcher (`1500ms` debounce) + periodic fallback scan (`300s`). Never prompts. | Holds SQLite lock (`IMMEDIATE`) | `POST /api/fleet/ingest` |
| `burnrings agent once` | Single full scan + upload + exit (ideal for `cron`). | Holds SQLite lock during run | `POST /api/fleet/ingest` |
| `burnrings agent preview` (or `--dry-run`) | Prints a single JSON snapshot to `stdout` (diagnostics to `stderr`). | None | None |

---

## Configuration Precedence & Flags

Settings resolve in strict order:

```text
CLI flag  >  ENV (BURNRINGS_AGENT_*)  >  ~/.usage-hub/agent-config.json (0600)  >  defaults
```

| Flag | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `--hub <url>` | `BURNRINGS_AGENT_HUB` | `null` | Base URL of the primary BurnRings Hub (e.g. `http://127.0.0.1:17322`) |
| `--secret <token>` | `BURNRINGS_AGENT_SECRET` | `""` | Shared Bearer token for `Authorization: Bearer <token>` |
| `--device <id>` | `BURNRINGS_AGENT_DEVICE` | sanitized hostname | Unique identifier per machine (e.g. `mac-mini-studio`) |
| `--clients <csv>` | `BURNRINGS_AGENT_CLIENTS` | `codex,claude,kimi,antigravity` | Local CLI log scanners to include |
| `--interval <ms>` | `BURNRINGS_AGENT_INTERVAL_MS` | `300000` (5 min) | Periodic fallback rescan interval |
| `--watch [bool]` | `BURNRINGS_AGENT_WATCH` | `true` | Watch local log roots (`1500ms` debounce); use `--no-watch` to disable |
| `--limits [bool]` | `BURNRINGS_AGENT_LIMITS` | `true` | Include quota limit collection; `--limits=false` sends `limits: []` |
| `--limit-providers <csv>` | `BURNRINGS_AGENT_LIMIT_PROVIDERS` | all enabled | Restrict quota collection to specific provider IDs (`""` disables limits) |
| `--limits-refresh-ms <ms>` | `BURNRINGS_AGENT_LIMITS_REFRESH_MS` | `300000` | Expected refresh period used for provider staleness checks |
| `--passive-only` | `BURNRINGS_AGENT_PASSIVE_ONLY` | `false` | Hard-block all active Claude Code / Volcengine / Minimax probes |
| `--sync-session-titles [bool]` | `BURNRINGS_AGENT_SYNC_SESSION_TITLES` | `false` | Opt-in session title sync (stripped unless **both** Hub and agent opt in) |
| `--config <path>` | `BURNRINGS_AGENT_CONFIG` | `~/.usage-hub/agent-config.json` | Override agent config file path |
| `--data-dir <path>` | `BURNRINGS_AGENT_DATA_DIR` | `~/.usage-hub` | Directory for `collector-lock.sqlite` and default config |
| `--once` | — | `false` | Shorthand for `burnrings agent once` |
| `--dry-run` | — | `false` | Shorthand for `burnrings agent preview` |

---

## `--passive-only` Isolation Guarantee (Multi-Mac & Claude Code Safety)

Running active Claude Code probes from multiple Macs against the same subscription can cause competing OAuth token refreshes and strict `429` rate limits. On secondary machines (like a Mac mini), always enable **`--passive-only`** (or `--limits=false`).

When `--passive-only` is set (and automatically whenever `--limits=false`), `buildPassiveSafeEnv` enforces:

1. `USAGE_HUB_CLAUDE_OAUTH_USAGE="0"` — blocks stored-token OAuth usage requests.
2. Deletes `USAGE_HUB_CLAUDE_BIN`, `USAGE_HUB_CLAUDE_SIGNIN_DIR`, and `CLAUDE_WEB_COOKIE` — guarantees the agent never spawns `claude` CLI / PTY probes or reads browser cookies.
3. `USAGE_HUB_DISABLE_ACTIVE_PROBES="1"`, `VOLCENGINE_ALLOW_ACTIVE_PROBE="0"`, and `MINIMAX_ALLOW_MCODE_RENEW="0"`.
4. Appends `claude` and `claude-fable` to `USAGE_HUB_DISABLE_PROVIDERS` **unless** `USAGE_HUB_CLAUDE_QUOTA_FILE` (a purely local read-only status-line snapshot file) is explicitly configured.
5. Local CLI session log scanning (`~/.claude/projects`, `~/.codex/sessions`, `~/.kimi-code/sessions`, `~/.gemini/antigravity-cli/conversations`) continues to work read-only with zero network probes.

### Hub Merge Safety Guarantee

- **Usage periods are SUMmed**: `aggregateDevices` sums non-expired `today`, `month`, and `allTime` token/cost/model/client totals across devices while preserving each machine's own timezone date boundaries and unioning `dailyTotals` by `date`.
- **Stale devices are retained, never deleted**: offline machines remain in `devices[]` with `stale: true` and `ageMs`. Once a stale device's `today` or `month` belongs to a past calendar day/month (`isPeriodExpired`), it is omitted from fleet `today`/`month` rollups while keeping `allTime` and `dailyTotals` intact.
- **Quotas are NEVER summed**: `aggregateLimits` elects one winner per account identity (`!stale` → status rank → window count → newest `updatedAt`), carries cash `balance` across readings of the same identity, preserves distinct `accountKey` rows for portable providers (`claude`, `codex`, `opencode`, `zai`, `zaiteam`, `deepseek`, `openrouter`, `volcengine`, `alibaba`, `relay`, `antigravity`), and collapses non-portable device-local rows to one best row per provider.
- **Passive agents never wipe primary quotas**: an agent publishing `limits: []` or `needs_configuration` / `disabled` with zero windows can never overwrite or clear the primary Mac's live or retained quota card.

---

## Transport & Security

- **Ingest Security**:
  - When a shared `secret` is configured on the Hub, `POST /api/fleet/ingest` requires a timing-safe `Authorization: Bearer <secret>` header (`401` otherwise).
  - When no `secret` is configured, ingest is strictly restricted to loopback peers (`127.0.0.1` / `::1`).
  - Payloads are capped at **2 MiB** (`413` on overflow), parsed safely against prototype pollution, and uploads use `redirect: "error"` with a `15s` timeout so Bearer credentials are never forwarded across redirects.
- **Option A — SSH Local Port Forward (zero exposed Hub ports)**:
  ```bash
  # On the secondary Mac mini / Linux box, tunnel local 17322 -> primary Mac's 4317
  ssh -N -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes \
    -L 127.0.0.1:17322:127.0.0.1:4317 primary-mac

  # Preview locally first (outputs JSON only)
  burnrings agent preview --passive-only

  # Run agent against the tunneled Hub
  burnrings agent run --hub http://127.0.0.1:17322 --device mac-mini --passive-only
  ```
- **Option B — Tailscale (`100.64.0.0/10` / `.ts.net`)**:
  - Configure a strong shared secret on both Hub and agent (`BURNRINGS_AGENT_SECRET`), then point `--hub` to the primary Mac's Tailscale address (e.g. `http://macbook-pro.tailnet.ts.net:4317` or an HTTPS reverse proxy).

---

## Service Managers

`burnrings agent run` traps `SIGINT`, `SIGTERM`, and `SIGHUP`, stops watchers/timers, awaits any in-flight scan/upload, releases `collector-lock.sqlite` without unlinking it, and exits **`0`**. Because graceful termination exits `0`, configure your service manager to always restart (`KeepAlive: true` on macOS, `Restart=always` on Linux).

### macOS `launchd` (`~/Library/LaunchAgents/ai.burnrings.agent.plist`)

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>ai.burnrings.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/opt/homebrew/bin/burnrings</string>
    <string>agent</string>
    <string>run</string>
    <string>--passive-only</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>/tmp/burnrings-agent.out.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/burnrings-agent.err.log</string>
</dict>
</plist>
```

Load with:

```bash
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/ai.burnrings.agent.plist
```

### Linux `systemd` (`~/.config/systemd/user/burnrings-agent.service`)

```ini
[Unit]
Description=BurnRings Headless Multi-Machine Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/env burnrings agent run --passive-only
Restart=always
RestartSec=5
Environment=BURNRINGS_AGENT_PASSIVE_ONLY=1

[Install]
WantedBy=default.target
```

Enable and start:

```bash
systemctl --user daemon-reload
systemctl --user enable --now burnrings-agent.service
```

### Cron Fallback (`burnrings agent once`)

```cron
*/5 * * * * BURNRINGS_AGENT_PASSIVE_ONLY=1 /usr/local/bin/burnrings agent once >/dev/null 2>>~/.usage-hub/agent-cron.log
```
