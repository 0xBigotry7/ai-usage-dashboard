# The steps that several jobs of the trial share.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
FRESH='Your quotas are read automatically'

report_times() { # <name of the watch> <start>
  TIMES=$("$NODE" "$T/files.mjs" times "$OUT/$1.words.tsv" "$OUT/$1.files.tsv" "$2")
  say "times of $1: $TIMES"
  printf '%s\t%s\n' "$1" "$TIMES" >> "$OUT/times.tsv"
}
judge_rings() { # <step>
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
  grep -Eqx '[0-9a-f]{64}' "$HUB/local-key" || result WRONG "$1" "local-key is not 64 hex digits"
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
# What Claude Code does after each reply: it hands the state of its session to the line. Here a made-up session does
# it. The claude program is never started.
line_works() { # <step>
  local at command printed; at=$(date +%s)
  command=$("$NODE" -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).statusLine.command' "$CLAUDE")
  printed=$(printf '{"session_id":"made-up","cwd":"/Users/alex/app","model":{"id":"claude-opus-5-6"},"rate_limits":{"five_hour":{"used_percentage":33,"resets_at":%s},"seven_day":{"used_percentage":48,"resets_at":%s}}}' $((at + 9000)) $((at + 280000)) | person /bin/sh -c "$command" 2>&1)
  say "the line printed: ${printed:-nothing}"
  if run "$AX" find $EXE 'Claude Code, 52 ?%' --role Button --wait 85; then result ok "$1" "a made-up session handed over 48 % used, and the ring says 52 % left, without the sign of an old reading, after $(($(date +%s) - at)) s"; else result WRONG "$1" "the ring did not take over 52 %: $("$AX" find $EXE 'Claude Code, .*' --role Button --wait 1)"; fi
  picture "$1"; texts "$1"
}
# The person's own way back after Undo: under Sources, and then away again.
keep_it_current() { # <step> <copy of the settings from before, or none> <checksum from before>
  run "$AX" click $EXE 'Sources' --role Button --wait 10; sleep 1
  run "$AX" click $EXE 'Keep it current' --role Button --wait 8; sleep 1; picture "$1-question"; texts "$1-question"
  # In the question, the blue button. Return presses it too, should the question not be in the tree.
  if "$AX" tree $EXE | grep -q Popover; then run "$AX" click $EXE 'Keep it current' --role Button --wait 5; else say "no popover in the tree, so Return"; run "$AX" key return; fi
  local end=$((SECONDS + 15)) added=no removed=no; until grep -qs '"statusLine"' "$CLAUDE" || [ $SECONDS -ge $end ]; do sleep 0.2; done
  sleep 1; picture "$1-on"; texts "$1-on"
  local change; change=$("$NODE" "$T/files.mjs" change "$2" "$CLAUDE"); [ "$(field "$change" onlyStatusLine)" = true ] && added=yes
  run "$AX" click $EXE 'Undo' --role Button --wait 8
  end=$((SECONDS + 12)); until [ "$(sum "$CLAUDE")" = "$3" ] || [ $SECONDS -ge $end ]; do sleep 0.2; done
  [ "$(sum "$CLAUDE")" = "$3" ] && removed=yes; sleep 1; picture "$1-off"; texts "$1-off"
  if [ $added$removed = yesyes ]; then result ok "$1" "under Sources: on with a click, and with Undo back to the settings of before"; else result WRONG "$1" "added: $added, taken away again: $removed; $change"; fi
}
not_again() { # <step> <checksum from before>
  quit_app || result WRONG "$1" "cmd-Q does not end the app"
  watch_start "$1" 90; local t0; t0=$("$AX" now); open_app; wait_rings 40; report_times "$1" "$t0"; judge_rings "$1-rings"
  sleep 30; picture "$1"; texts "$1"; watch_stop
  local now; now=$(sum "$CLAUDE")
  if [ "$now" = "$2" ]; then result ok "$1" "30 s after a restart of the app the line is still out (sha256 ${now:0:12})"; else result WRONG "$1" "the settings changed after the restart: ${2:0:12}, now ${now:0:12}"; fi
}

# Overview, Plan costs, an official plan, Add plan, Save. All with the mouse. PRICE is what the plan's button said.
SHEET='Track monthly or yearly plan prices.*'
plan_cost() { # <step> <name of an official plan>
  SAVED=no PRICE=none
  run "$AX" click $EXE 'Overview(,.*)?' --role Button --wait 10; sleep 0.5
  run "$AX" click $EXE '(.*, )?Plan costs' --role Button --wait 25
  if ! run "$AX" find $EXE "$SHEET" --wait 8; then texts "$1-none"; picture "$1-none"; result WRONG "$1" "the sheet Plan costs did not open"; return 1; fi
  sleep 1; picture "$1-open"; texts "$1-open"
  # Only a tool with use and without a price has this button; it chooses the tool in the form.
  run "$AX" click $EXE 'Set price' --role Button --wait 2; sleep 0.5
  local chip; chip=$("$AX" click $EXE "(.*, )?$2[ ,]+·.*" --role Button --wait 4); [ -n "${chip##*not there*}" ] || chip=$("$AX" click $EXE '.+[ ,]+·[ ,]+[^0-9]*[0-9].*' --role Button --wait 3)
  say "$chip"; PRICE=$(printf '%s\n' "$chip" | sed -n 's/.*·[^0-9]*\([0-9][0-9]*\).*/\1/p' | head -1); sleep 0.5
  run "$AX" click $EXE 'Add plan' --role Button --wait 5; sleep 0.6; picture "$1-added"; texts "$1-added"
  run "$AX" click $EXE 'Save' --role Button --wait 5
  run "$AX" gone $EXE "$SHEET" --wait 12 --anywhere && SAVED=yes
  sleep 1; picture "$1"; texts "$1"
  say "stored: $("$NODE" -p 'try { JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).entries.map(e => [e.provider, e.label, e.amountMinor, e.currency, e.interval])) } catch (e) { String(e.code ?? e) }' "$HUB/subscriptions.json")"
}
plan_cost_kept() { # <step>
  if [ $SAVED = yes ] && grep -Eqs "\"amountMinor\": *${PRICE}00[^0-9]" "$HUB/subscriptions.json"; then result ok "$1" "$PRICE a month saved with real clicks, and stored in subscriptions.json"; else result WRONG "$1" "sheet closed: $SAVED; the plan said $PRICE; in the file: $(grep -Eo '"amountMinor": *[0-9]+' "$HUB/subscriptions.json" 2>/dev/null | tr '\n' ' ')"; fi
}

REFUSED='.*(older than the local collector|could not read a file it needs|belongs to another user).*'
# The page the browser shows, without the values in its address, and its title. Read with the accessibility API:
# AppleScript would make macOS ask a question, and that question stood in the way of the browser.
browser_page() {
  local end=$((SECONDS + 40)) line=''
  while [ $SECONDS -lt $end ]; do
    line=$(limit 8 "$AX" page Safari)
    case "$line" in https://github.com/*) break ;; esac; sleep 0.5
  done
  PAGE=${line%%	*} TITLE=${line#*	}
  say "in front: $("$AX" front); the page: ${PAGE:-none}, its title: $TITLE"
  say "Safari's windows: $("$AX" windows | grep '^Safari' | tr '\n' ';')"
}
# Pressed once and never again: this can be the live service.
sign_in() { # <step> <rehearsal|live>
  run "$AX" click $EXE 'Sync & Privacy' --role Button --wait 10; sleep 1.5; picture "$1-page"; texts "$1-page"
  run "$AX" click $EXE 'Connect account.*' --role Button --wait 8; sleep 1
  if ! run "$AX" point $EXE '(.*, )?Continue with GitHub' --role Button --wait 10; then picture "$1-sheet"; texts "$1-sheet"; result WRONG "$1" "the button can't be clicked, so it was not pressed"; return 1; fi
  picture "$1-sheet"; texts "$1-sheet"
  if [ "$2" = rehearsal ] && [ "$(limit 15 /usr/bin/curl -s -m 10 -o /dev/null -w '%{remote_ip}' https://api.burnrings.com/)" != 127.0.0.68 ]; then result WRONG "$1" "the made-up service does not answer, so the button was not pressed"; return 1; fi
  say "pressing the GitHub button, once ($2)"
  run "$AX" click $EXE '(.*, )?Continue with GitHub' --role Button --wait 1
  browser_page; sleep 3; picture "$1-browser"; texts "$1-after"
  local refusal; refusal=$("$AX" texts $EXE | grep -E 'older than the local collector|could not read a file it needs|belongs to another user')
  if [ -n "$refusal" ]; then result WRONG "$1" "refused for the key: $refusal"
  else case "$PAGE" in
    https://github.com/login*) result ok "$1" "$2: not refused; the browser opened $PAGE, \"$TITLE\"" ;;
    *) result WRONG "$1" "$2: no refusal, but the browser shows ${PAGE:-nothing}, \"$TITLE\"" ;;
  esac; fi
  [ "$2" = live ] || say "asked of the made-up service: $(grep '"server":"service"' "$RIG/requests.log" | tail -3 | cut -c1-300)"
  killall Safari 2>/dev/null; sleep 1
  open_app; sleep 1; picture "$1-waiting"
  run "$AX" click $EXE 'Cancel' --role Button --wait 5; sleep 1
  run "$AX" key escape; sleep 1; picture "$1-closed"
}

nobody_asked_anthropic() { # <step>
  local packets names outside; packets=$(anthropic_count); names=$(grep -c . "$RIG/names.log"); outside=$(grep -Eic 'anthropic|claude' "$RIG/dns.log")
  if [ "$packets" = 0 ] && [ "$names" = 0 ] && [ "$outside" = 0 ]; then result ok "$1" "0 packets for Anthropic's addresses, 0 questions for a name of theirs"; else result WRONG "$1" "$packets packets, $names and $outside questions for a name: $(sort -u -k2 "$RIG/names.log" | head -5 | tr '\n' ';')"; fi
  say "names asked for in the net: $(grep -Eo '(A|AAAA|HTTPS|Type65)\? [^ ]+' "$RIG/dns.log" | awk '{ print $2 }' | sort | uniq -c | sort -rn | awk '{ print $2 "x" $1 }' | head -40 | tr '\n' ' ')"
}
what_is_left() { # <step>
  sleep 4
  local running files; running=$(pgrep -fl 'UsageMenuBar|collector/server.mjs|\.usage-hub/' | grep -v pgrep)
  limit 90 sudo find "$HOME" /Applications /Library /private/var/folders \( -path "$HOME/work" -o -path "$HOME/hostedtoolcache" -o -path "$HOME/Library/Android" -o -path "$HOME/Library/Developer" -o -path "$HOME/.rustup" -o -path "$HOME/.dotnet" -o -path /Library/Developer \) -prune -o \( -iname '*burnrings*' -o -iname '*aiusage*' -o -iname '*usagemenubar*' -o -iname '.usage-hub*' -o -iname 'AI Usage Dashboard*' \) -print 2>/dev/null > "$OUT/$1.left.txt"; [ "${PIPESTATUS[0]}" = 0 ] || say "the search for leftovers ended with a warning or at its limit"
  limit 60 find "$HOME" \( -path "$HOME/work" -o -path "$HOME/hostedtoolcache" -o -path "$HOME/Library/Android" -o -path "$HOME/Library/Developer" -o -path "$HOME/actions-runner" -o -path "$HOME/Library/Caches" -o -path "$HOME/Library/Metadata" \) -prune -o -newer "$RIG/started" -type f -print 2>/dev/null > "$OUT/$1.new-files.txt"
  files=$(sed "s|$HOME|~|" "$OUT/$1.left.txt" | tr '\n' ';')
  say "programs of BurnRings still there: ${running:-none}"
  say "files with its name still there: ${files:-none}"
  say "its settings: $(defaults read $BUNDLE 2>&1 | head -3 | tr '\n' ' ')"
  say "on its port: $(collector_pid | sed 's/^$/nobody/')"
  say "in ~/.claude: $(ls -A "$HOME/.claude" | tr '\n' ' '); statusLine there: $(grep -cs '"statusLine"' "$CLAUDE")"
  if [ -z "$running" ] && [ ! -e "$APP" ] && [ ! -e "$HUB" ]; then result ok "$1" "the app, its programs and ~/.usage-hub are gone; left: ${files:-nothing with its name}"; else result WRONG "$1" "left: ${running:-no program}; ${files:-no file}"; fi
}
