# BurnRings headless agent

Use `burnrings agent` on a second machine to send local token totals and quota
readings to a BurnRings collector you control. This route uses a direct
connection to your Hub. It works without a BurnRings sign-in or any custom
provider adapter. For two Macs running the desktop app, see
[account sync](../apps/macos-menu-bar/README.md#settings-in-the-app) instead.

## Get started

1. Run the primary collector. If the Mac app manages it, choose **Cloud Sync**
   in **Settings › Sync & Privacy** to allow remote cards. Leave provider
   queries off for a file-only setup.
2. Set a strong random `USAGE_HUB_FLEET_SECRET` in the primary collector's
   environment or its owner-only `~/.usage-hub/env` file. Keep your existing
   entries. Restart the collector or wait for its next settings refresh.
3. From the secondary machine, open an authenticated SSH tunnel to a trusted
   primary host. Replace `primary-mac` with its SSH host name. Keep the tunnel
   open while the agent runs.

```bash
ssh -N -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:17322:127.0.0.1:4317 primary-mac
```

4. In another terminal on the secondary machine, preview the data, then
   configure and test a single upload. These commands limit both log and
   quota readers to Codex and Antigravity. Enter the shared secret at the
   hidden prompt and accept passive mode.

```bash
burnrings agent preview --device studio --clients codex,antigravity --limit-providers codex,antigravity
burnrings agent setup --hub http://127.0.0.1:17322 --device studio \
  --clients codex,antigravity --limit-providers codex,antigravity --passive-only
burnrings agent doctor
burnrings agent once --passive-only
```

5. Check the Hub's dashboard for a card labeled **studio**. A quota appears
   only when the secondary machine has a valid local reading. To keep
   sending updates, run `burnrings agent run --passive-only`. Stop with Ctrl-C.

The desktop collector and agent use the same SQLite lock in
`~/.usage-hub/collector-lock.sqlite`. If you see `COLLECTOR_BUSY`, check which
collector already owns that data directory. Stop one before starting the
other. Keep the lock file in place. The OS releases the lock on exit.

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

Settings resolve from highest to lowest priority. Changing the Hub URL does not reuse a different Hub's saved secret.

```text
CLI flag  >  ENV (BURNRINGS_AGENT_*)  >  ~/.usage-hub/agent-config.json (0600)  >  defaults
```

| Flag | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `--hub <url>` | `BURNRINGS_AGENT_HUB` | `null` | Base URL of the primary BurnRings Hub (e.g. `http://127.0.0.1:17322`) |
| `--secret <token>` | `BURNRINGS_AGENT_SECRET` | `""` | Shared Bearer token for `Authorization: Bearer <token>` |
| `--device <id>` | `BURNRINGS_AGENT_DEVICE` | sanitized hostname | Unique identifier per machine (e.g. `mac-mini-studio`) |
| `--clients <csv>` | `BURNRINGS_AGENT_CLIENTS` | `codex,claude,kimi,antigravity` | Local token logs. Also accepts `opencode`, `gemini-cli`, `qwen-code`, `command-code`. An empty list disables token scans |
| `--interval <ms>` | `BURNRINGS_AGENT_INTERVAL_MS` | `300000` (5 min) | Periodic fallback rescan interval |
| `--watch [bool]` | `BURNRINGS_AGENT_WATCH` | `true` | Watch local log roots (`1500ms` debounce); use `--no-watch` to disable |
| `--limits [bool]` | `BURNRINGS_AGENT_LIMITS` | `true` | Include quota limit collection; `--limits=false` sends `limits: []` |
| `--limit-providers <csv>` | `BURNRINGS_AGENT_LIMIT_PROVIDERS` | all enabled | Restrict quota collection to specific provider IDs (`""` disables limits) |
| `--limits-refresh-ms <ms>` | `BURNRINGS_AGENT_LIMITS_REFRESH_MS` | `300000` | Expected refresh period used for provider staleness checks |
| `--passive-only [bool]` | `BURNRINGS_AGENT_PASSIVE_ONLY` | `true` | File-only provider collection. Explicit false permits configured provider APIs and CLIs during `run` or `once` |
| `--sync-session-titles [bool]` | `BURNRINGS_AGENT_SYNC_SESSION_TITLES` | `false` | Reserved for compatible Hubs. The built-in agent sends counts only and the desktop Hub strips titles |
| `--config <path>` | `BURNRINGS_AGENT_CONFIG` | `~/.usage-hub/agent-config.json` | Override agent config file path |
| `--data-dir <path>` | `BURNRINGS_AGENT_DATA_DIR` | `~/.usage-hub` | Directory for `collector-lock.sqlite` and default config |
| `--once` | — | `false` | Shorthand for `burnrings agent once` |
| `--dry-run` | — | `false` | Shorthand for `burnrings agent preview` |

---

## What each machine can read

**Preview always stays offline**, including when an older configuration has
`passiveOnly: false`. It shows local file readings only. An explicitly active
upload may include additional provider results. Active mode can launch a
vendor CLI or use its signed-in account. Review older settings before running
the agent. The agent reads its launch environment and agent configuration,
independently of the desktop app's connection settings.

In passive mode, the only outbound upload goes to the configured Hub. The
agent does not launch a provider program or call a provider API. It reads
available Codex quota events, Grok Bot personal quotas and AGY status-line
snapshots. Kimi and Claude require explicitly configured quota snapshots.
See [passive inputs](../apps/macos-menu-bar/README.md#choose-a-quota-method).
Token logs alone may have no quota data.

- `--clients` controls which token totals are scanned. `--limit-providers`
  independently controls quota readers before any provider starts. To skip a
  source entirely, omit it from both lists as in the example above.
- Use `--limits=false` for token totals alone. For quota readings alone,
  use `--clients=` and name the quota providers. Codex quotas still require
  reading local session events.
- Choose a non-identifying `--device` label. It replaces the hostname in
  uploads. Each snapshot includes the label, platform, agent runtime flags,
  UTC day and month totals, daily and per-model counts and estimated costs.
  It can also include plan, reset, balance and quota readings. It excludes
  prompts, replies, session IDs and provider credentials.

## Reading and protecting the results

- `GET /api/fleet/summary` lists reporting agents and aggregate token totals.
  The Hub's own usage stays separate. Quotas are never added together.
  The summary chooses one best reading per supported account identity.
  The dashboard shows fresh readings per device with distinct labels because
  an account on one machine may differ from the default on another.
- Device reports are **in memory**. After a Hub restart, wait for the next
  agent upload or run `agent once` on a stopped agent. Stale devices remain
  visible in the summary until restart. Old day and month totals expire.
  The Hub never republishes agent cards as local history or cloud usage.
- The built-in Hub accepts requests only on loopback, even if a different
  bind address is configured. Keep it private. If using a proxy, expose only
  the required fleet endpoints over HTTPS with access control on both
  endpoints. Direct remote HTTP is refused. A local port forward works with
  an SSH connection over a private network too.
- `POST /api/fleet/ingest` accepts up to 2 MiB. With a secret configured,
  uploads and agent checks require the matching Bearer token. The local
  dashboard can read the summary without it. Without a secret, other local
  processes can also submit readings. Agent requests time out after 15 seconds
  and never follow redirects. Avoid putting secrets in command arguments,
  service definitions or shared logs.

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
