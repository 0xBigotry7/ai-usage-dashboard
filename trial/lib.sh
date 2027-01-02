# Shared by the scripts of the trial. They run on a throw-away Mac of GitHub Actions and nowhere else.
[ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || { echo "only for a hosted runner" >&2; exit 64; }
export LC_ALL=en_US.UTF-8
T=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd); REPO=$(dirname "$T")
RIG=$RUNNER_TEMP/rig; OUT=$RUNNER_TEMP/out; AX=$RIG/ax; NODE=$RIG/rig-node
EXE=UsageMenuBar; BUNDLE=dev.aiusage.dashboard.menubar; APP="/Applications/AI Usage Dashboard Menu Bar.app"
HUB=$HOME/.usage-hub; CLAUDE=$HOME/.claude/settings.json; LOG=$HOME/Library/Logs/AIUsageDashboard/collector.log
mkdir -p "$OUT/pictures" "$OUT/series" "$RIG"

say() { printf '%s %s\n' "$(/bin/date +%H:%M:%S)" "$*" | tee -a "$OUT/steps.log"; }
part() { printf '\n===== %s\n' "$*" | tee -a "$OUT/steps.log"; }
# result <ok|WRONG|look> <step> <what was seen>
result() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$OUT/results.tsv"; say "[$1] $2: $3"; }
# Runs something, keeps its words in the record and hands on how it ended.
run() { "$@" 2>&1 | tee -a "$OUT/steps.log"; return "${PIPESTATUS[0]}"; }
# limit <seconds> <command>: ends it when it takes longer.
limit() { /usr/bin/perl -e 'alarm shift; exec @ARGV or exit 127' "$@"; }
# A new user's Terminal: nothing of the runner's own settings, only what every Mac has.
person() {
  env -i HOME="$HOME" USER="$USER" LOGNAME="$USER" SHELL=/bin/zsh TERM=xterm-256color TMPDIR="${TMPDIR:-/tmp}" LANG=en_US.UTF-8 \
    PATH="${PERSON_PATH:-/usr/bin:/bin:/usr/sbin:/sbin}" NODE_EXTRA_CA_CERTS="$RIG/ca.pem" "$@"
}
picture() { limit 20 screencapture -x "$OUT/pictures/$1.png" && say "picture $1"; }
sum() { if [ -e "$1" ]; then /usr/bin/shasum -a 256 "$1" | cut -c1-64; else echo none; fi; }
mode() { stat -f '%Lp' "$1" 2>/dev/null || echo none; }
collector_pid() { /usr/sbin/lsof -nP -iTCP:4317 -sTCP:LISTEN -t 2>/dev/null | head -1; }
collector_version() { limit 5 /usr/bin/curl -s -m 3 http://127.0.0.1:4317/healthz | sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p'; }
app_version() { /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist" 2>/dev/null || echo none; }

flush_names() { sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder; sleep 1; }
made_up_github() { # <version> <zip>, or off
  sudo sed -i '' '/# made-up github/d' /etc/hosts
  if [ "$1" != off ]; then
    printf '{ "version": "%s", "zip": "%s" }\n' "$1" "$2" > "$RIG/offer.json"
    echo '127.0.0.67 github.com api.github.com release-assets.githubusercontent.com # made-up github' | sudo tee -a /etc/hosts > /dev/null
  fi
  flush_names
  say "github.com leads to $(dscacheutil -q host -a name github.com | awk '/ip_address:/ { print $2 }' | head -1 | sed 's/^127.*/the made-up one/; s/^[1-9].*/the real one/')${2:+, which offers $1}"
}
made_up_service() { # on | off: where the address of the sign-in leads, for its rehearsal
  sudo sed -i '' '/# made-up service/d' /etc/hosts
  [ "$1" = off ] || echo '127.0.0.68 api.burnrings.com # made-up service' | sudo tee -a /etc/hosts > /dev/null
  flush_names
}

# Every Node.js that the app or the installer would find.
node_places() {
  ls -d /opt/homebrew/bin/node /usr/local/bin/node /opt/local/bin/node /opt/homebrew/opt/node@* /usr/local/opt/node@* "$HOME/.nvm/versions/node" \
    "$HOME/.local/share/mise/installs/node" "$HOME/.asdf/installs/nodejs" "$HOME/.volta/tools/image/node" "$HOME/.nodenv/versions" "$HOME/.local/share/fnm/node-versions" 2>/dev/null
}
hide_node() {
  node_places | while read -r place; do sudo mv "$place" "$(dirname "$place")/away-$(basename "$place")" && say "moved aside: $place"; done
  local other; other=$(person /bin/zsh -lc 'command -v node' 2>/dev/null)
  if [ -z "$other" ]; then say "a login shell finds no Node.js"; else say "STILL THERE for a login shell: $other"; fi
}

# The words on the screen, the files, and a picture about twice a second, each with its time.
watch_start() { # <name> <seconds>
  W=$1; mkdir -p "$OUT/series/$W"
  "$AX" watch $EXE "$2" "$OUT/$W.words.tsv" & WATCHERS=$!
  "$NODE" "$T/files.mjs" watch "$OUT/$W.files.tsv" "$2" & WATCHERS="$WATCHERS $!"
  ( end=$((SECONDS + $2)); while [ $SECONDS -lt $end ] && [ ! -e "$OUT/series/$W.stop" ]; do limit 10 screencapture -x -t jpg "$OUT/series/$W/$("$AX" now).jpg"; sleep 0.3; done ) & WATCHERS="$WATCHERS $!"
}
watch_stop() { touch "$OUT/$W.words.tsv.stop" "$OUT/$W.files.tsv.stop" "$OUT/series/$W.stop"; wait $WATCHERS; rm -f "$OUT/$W".*.stop "$OUT/series/$W.stop"; }
rings_shown() { awk -F'\t' '$3 == "+" && $4 ~ /^(OpenAI Codex|OpenAI Codex #1|Claude Code|Kimi Code|Kimi at home), [0-9]+ ?%/ { split($4, a, ","); seen[a[1]] = 1 } END { n = 0; for (k in seen) n++; print n }' "$OUT/$W.words.tsv" 2>/dev/null || echo 0; }
wait_rings() { local end=$((SECONDS + $1)); while [ "$(rings_shown)" -lt "${2:-3}" ] && [ $SECONDS -lt $end ]; do sleep 0.3; done; }
texts() { mkdir -p "$OUT/words"; limit 60 "$AX" texts $EXE > "$OUT/words/$1.texts.txt"; limit 60 "$AX" tree $EXE > "$OUT/words/$1.tree.txt"; "$AX" windows > "$OUT/words/$1.windows.txt"; }
field() { "$NODE" -p 'JSON.parse(process.argv[1])[process.argv[2]] ?? "none"' "$1" "$2"; }

open_app() { person /usr/bin/open "$APP"; }
# With the keyboard, as a person does. The app must be in front for it.
quit_app() {
  open_app; sleep 1.5
  run "$AX" key cmd-q
  local end=$((SECONDS + 15)); while pgrep -x $EXE > /dev/null && [ $SECONDS -lt $end ]; do sleep 0.2; done
  if pgrep -x $EXE > /dev/null; then say "the app is still running 15 s after cmd-Q; asked to quit in another way"; limit 10 osascript -e "tell application id \"$BUNDLE\" to quit"; sleep 3; return 1; fi
  sleep 1.5; say "the app has ended; on its port now: $(collector_pid | sed 's/^$/nobody/; s/^[0-9].*/a collector/')"
}

anthropic_count() { grep -c '127.0.0.66' "$RIG/anthropic.log" 2>/dev/null; true; }
keep() { # what belongs to the record at the end of a part
  cp "$LOG" "$OUT/$1.collector.log" 2>/dev/null; cp "$RIG/requests.log" "$OUT/requests.log" 2>/dev/null
  cp "$RIG/anthropic.log" "$RIG/names.log" "$RIG/dns.log" "$OUT/" 2>/dev/null; cp "$RIG/servers.out" "$OUT/servers.txt" 2>/dev/null
  local crashes; crashes=$(ls "$HOME/Library/Logs/DiagnosticReports" 2>/dev/null | grep -E '^(UsageMenuBar|node)')
  if [ -n "$crashes" ]; then ( cd "$HOME/Library/Logs/DiagnosticReports" && echo "$crashes" | while read -r f; do cp "$f" "$OUT/"; done ); result WRONG "$1" "there is a crash report: $(echo "$crashes" | tr '\n' ' ')"; fi
  [ "$1" != end ] || limit 60 log show --last 18m --style compact --predicate 'process == "UsageMenuBar" AND (messageType == error OR messageType == fault)' 2>/dev/null | tail -400 | cut -c1-400 > "$OUT/system-log.txt"
  true
}
