# The steps that several jobs of the trial share.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
FRESH='Your quotas are read automatically'

report_times() { # <name of the watch> <start>
  TIMES=$("$NODE" "$T/files.mjs" times "$OUT/$1.words.tsv" "$OUT/$1.files.tsv" "$2")
  say "times of $1: $TIMES"
  printf '%s\t%s\n' "$1" "$TIMES" >> "$OUT/times.tsv"
}
judge_rings() { # <step> <name of the watch>
  if [ "$(field "$TIMES" ringsShown)" = 3 ]; then result ok "$1" "first ring $(field "$TIMES" first), last $(field "$TIMES" last) ($(field "$TIMES" firstFromApp) and $(field "$TIMES" lastFromApp) after the app started)"
  else result WRONG "$1" "only $(field "$TIMES" ringsShown) of 3 rings: $TIMES"; fi
}
# What the person types in Terminal: curl ... install.sh | sh. The script itself comes from this branch.
type_the_line() { # <file for the words in Terminal> [options]
  local words=$1; shift
  cat "$REPO/install.sh" | person /bin/sh -s -- "$@" > "$words" 2>&1
  local code=$?; sed 's/^/    | /' "$words" | tee -a "$OUT/steps.log"; say "the line ended with $code"; return $code
}
modes() { # <step>
  local hub key; hub=$(mode "$HUB"); key=$(mode "$HUB/local-key")
  if [ "$hub" = 700 ] && [ "$key" = 600 ]; then result ok "$1" ".usage-hub is 0$hub, local-key 0$key ($(stat -f %z "$HUB/local-key") bytes)"; else result WRONG "$1" ".usage-hub is 0$hub, local-key $key"; fi
  if [ "$(sed -E 's/[0-9a-f]/x/g' "$HUB/local-key" 2>/dev/null | tr -d 'x' | wc -c | tr -d ' ')" != 0 ]; then result WRONG "$1" "local-key is not made of hex digits"; fi
}
# The app adds the line by itself, with a signed request. That it is there is the proof that the signature was accepted.
the_line() { # <step> <copy of the settings from before, or none>
  local end=$((SECONDS + 45)); until grep -qs '"statusLine"' "$CLAUDE" || [ $SECONDS -ge $end ]; do sleep 0.2; done
  sleep 1.5
  local noted=no; run "$AX" find $EXE 'BurnRings added one line.*' --wait 8 && noted=yes
  picture "$1"; texts "$1"
  if ! grep -qs '"statusLine"' "$CLAUDE"; then result WRONG "$1" "no statusLine in Claude Code's settings after 45 s; note on the screen: $noted"; return 1; fi
  cp "$CLAUDE" "$OUT/$1.claude-settings.json"
  local change; change=$("$NODE" "$T/files.mjs" change "$2" "$CLAUDE"); say "the change: $change"
  if [ "$(field "$change" onlyStatusLine)" = true ] && [ $noted = yes ]; then result ok "$1" "the app added statusLine and nothing else; the note says so"; else result WRONG "$1" "note on the screen: $noted; $change"; fi
}
undo() { # <step> <checksum from before>
  run "$AX" click $EXE 'Undo' --role Button --wait 10
  local end=$((SECONDS + 12)); until [ "$(sum "$CLAUDE")" = "$2" ] || [ $SECONDS -ge $end ]; do sleep 0.2; done
  sleep 1; picture "$1"; texts "$1"
  local now; now=$(sum "$CLAUDE")
  if [ "$now" = "$2" ]; then result ok "$1" "after a real click on Undo the settings are as before, byte for byte (sha256 ${2:0:12})"; else result WRONG "$1" "before ${2:0:12}, after Undo ${now:0:12}"; fi
  say "beside it: $(ls -A "$HOME/.claude" | tr '\n' ' ')"
}
not_again() { # <step> <checksum from before>
  quit_app || result WRONG "$1" "cmd-Q does not end the app"
  watch_start "$1" 90; local t0; t0=$("$AX" now); open_app; wait_rings 40; report_times "$1" "$t0"; judge_rings "$1-rings" "$1"
  sleep 30; picture "$1"; texts "$1"; watch_stop
  local now; now=$(sum "$CLAUDE")
  if [ "$now" = "$2" ]; then result ok "$1" "30 s after a restart of the app the line is still out (sha256 ${now:0:12})"; else result WRONG "$1" "the settings changed after the restart: ${2:0:12}, now ${now:0:12}"; fi
}
# Overview, Plan costs, a plan of Claude Code from the official ones, Add plan, Save. All with the mouse.
SHEET='Track monthly or yearly plan prices.*'
plan_cost() { # <step> <plan, as its button says it>
  SAVED=no
  run "$AX" click $EXE 'Overview(,.*)?' --role Button --wait 10
  run "$AX" click $EXE 'Plan costs' --role Button --wait 20 || { texts "$1-none"; picture "$1-none"; result WRONG "$1" "no button Plan costs to click"; return 1; }
  run "$AX" find $EXE "$SHEET" --wait 10; sleep 1; picture "$1-open"; texts "$1-open"
  run "$AX" click $EXE 'Set price' --role Button --wait 5; sleep 0.4
  run "$AX" click $EXE "$2" --role Button --wait 5; sleep 0.4
  run "$AX" click $EXE 'Add plan' --role Button --wait 5; sleep 0.6; picture "$1-added"
  run "$AX" click $EXE 'Save' --role Button --wait 5
  run "$AX" gone $EXE "$SHEET" --wait 12 --anywhere && SAVED=yes
  sleep 1; picture "$1"; texts "$1"
  say "stored: $("$NODE" -p 'try { JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).entries.map(e => [e.provider, e.label, e.amountMinor, e.currency, e.interval])) } catch (e) { String(e.code ?? e) }' "$HUB/subscriptions.json")"
}
plan_cost_kept() { # <step> <amount in cents>
  if [ $SAVED = yes ] && grep -Eqs "\"amountMinor\": *$2\b" "$HUB/subscriptions.json"; then result ok "$1" "saved with real clicks, and stored in subscriptions.json"; else result WRONG "$1" "sheet closed: $SAVED; in the file: $(grep -Eo '"amountMinor": *[0-9]+' "$HUB/subscriptions.json" 2>/dev/null | tr '\n' ' ')"; fi
}
REFUSED='.*(older than the local collector|could not read a file it needs|belongs to another user).*'
# The page the browser shows, without the values in its address.
browser_page() {
  local end=$((SECONDS + 30)) url=''
  while [ $SECONDS -lt $end ]; do
    url=$(limit 8 osascript -e 'tell application "Safari" to get URL of front document' 2>/dev/null)
    case "$url" in *github.com/*) break ;; esac; sleep 0.5
  done
  PAGE=$("$NODE" -p 'try { const u = new URL(process.argv[1]); u.origin + u.pathname + " (" + [...u.searchParams.keys()].join(", ") + ")" } catch { "no page" }' "$url")
  TITLE=$(limit 8 osascript -e 'tell application "Safari" to get name of front document' 2>/dev/null)
  say "in front: $("$AX" front); the page: $PAGE, its title: $TITLE"
}
# Pressed once and never again: this can be the live service.
sign_in() { # <step> <rehearsal|live>
  run "$AX" click $EXE 'Sync & Privacy' --role Button --wait 10; sleep 1.5; picture "$1-page"; texts "$1-page"
  run "$AX" click $EXE 'Connect account.*' --role Button --wait 8
  if ! run "$AX" point $EXE 'Continue with GitHub' --role Button --wait 10; then picture "$1-sheet"; texts "$1-sheet"; result WRONG "$1" "the button can't be clicked, so it was not pressed"; return 1; fi
  picture "$1-sheet"; texts "$1-sheet"
  say "pressing the GitHub button, once ($2)"
  run "$AX" click $EXE 'Continue with GitHub' --role Button --wait 1
  browser_page; sleep 2; picture "$1-browser"; limit 30 "$AX" texts Safari | grep -v -i 'state=\|client_id' > "$OUT/$1-browser.texts.txt"
  texts "$1-after"
  if "$AX" find $EXE "$REFUSED" --wait 0 --anywhere > /dev/null; then result WRONG "$1" "refused for the key: $("$AX" find $EXE "$REFUSED" --wait 0 --anywhere)"
  else case "$PAGE" in
    https://github.com/login*) result ok "$1" "$2: not refused; the browser opened $PAGE, \"$TITLE\"" ;;
    *) result WRONG "$1" "$2: the browser shows $PAGE, \"$TITLE\"" ;;
  esac; fi
  limit 10 osascript -e 'tell application "Safari" to quit' 2>/dev/null
  open_app; sleep 1; picture "$1-after"
  run "$AX" click $EXE 'Cancel' --role Button --wait 5; sleep 1
  run "$AX" key escape; sleep 1; picture "$1-closed"
}
nobody_asked_anthropic() { # <step>
  local n; n=$(anthropic_count); cp "$RIG/dns.log" "$OUT/dns.log"
  local names; names=$(grep -Eic 'anthropic|claude' "$RIG/dns.log")
  if [ "$n" = 0 ] && [ "$names" = 0 ]; then result ok "$1" "0 packets for Anthropic's addresses, and 0 questions for a name of theirs"; else result WRONG "$1" "$n packets, $names questions for a name"; fi
  say "names asked for from the net: $(grep -Eo '(A|AAAA|HTTPS|Type65)\? [^ ]+' "$RIG/dns.log" | awk '{ print $2 }' | sort | uniq -c | sort -rn | awk '{ print $2 "x" $1 }' | head -40 | tr '\n' ' ')"
}
what_is_left() { # <step>
  sleep 4
  local running files; running=$(pgrep -fl 'UsageMenuBar|collector/server.mjs|\.usage-hub/' | grep -v pgrep)
  sudo find "$HOME" /Applications /Library /private/var/folders -path "$HOME/work" -prune -o \( -iname '*burnrings*' -o -iname '*aiusage*' -o -iname '*usagemenubar*' -o -iname '.usage-hub*' -o -iname 'AI Usage Dashboard*' \) -print 2>/dev/null | sort > "$OUT/$1.left.txt"
  find "$HOME" \( -path "$HOME/work" -o -path "$HOME/actions-runner" -o -path "$HOME/Library/Caches" -o -path "$HOME/Library/Metadata" \) -prune -o -newer "$RIG/started" -type f -print 2>/dev/null | sort > "$OUT/$1.new-files.txt"
  files=$(sed "s|$HOME|~|" "$OUT/$1.left.txt" | tr '\n' ';')
  say "programs of BurnRings still there: ${running:-none}"
  say "files with its name still there: ${files:-none}"
  say "its settings: $(defaults read $BUNDLE 2>&1 | head -3 | tr '\n' ' ')"
  say "on its port: $(collector_pid | sed 's/^$/nobody/')"
  say "in ~/.claude: $(ls -A "$HOME/.claude" | tr '\n' ' '); statusLine there: $(grep -cs '"statusLine"' "$CLAUDE")"
  if [ -z "$running" ] && [ ! -e "$APP" ] && [ ! -e "$HUB" ]; then result ok "$1" "the app, its programs and ~/.usage-hub are gone; left: ${files:-nothing with its name}"; else result WRONG "$1" "left: ${running:-no program}; ${files:-no file}"; fi
}
