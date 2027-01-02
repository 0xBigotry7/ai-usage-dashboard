#!/bin/bash
# first-start.sh <zip of 1.6.0> <none|other: settings of Claude Code from before> <rehearsal|live> [then from the zip: one|two accounts of Codex]
. "$(dirname "$0")/steps.sh"
set -u
ZIP=$1 SETTINGS=$2 SIGN_IN=$3 THEN=${4:-}
run "$NODE" "$T/furnish.mjs" "$HOME" "$SETTINGS"
BEFORE=$(sum "$CLAUDE"); COPY=none; [ "$BEFORE" = none ] || { COPY=$RIG/settings-before.json; cp "$CLAUDE" "$COPY"; }
say "Claude Code's settings before: $BEFORE"
made_up_github 1.6.0 "$ZIP"

part "a, b. The line in Terminal, and what comes by itself"
watch_start a-line 150; sleep 1
T0=$("$AX" now); type_the_line "$OUT/a-terminal.txt" && [ -d "$APP" ] && result ok a-install "install.sh put $(app_version) in place" || result WRONG a-install "see a-terminal.txt"
DONE=$("$AX" now); say "Terminal was done after $("$NODE" -p "($DONE - $T0).toFixed(1)") s"
wait_rings 90; picture b-rings; texts b-rings
run "$AX" find $EXE "$FRESH" --wait 2 || result look b-note "the note of the first start is not there"
the_line c-line "$COPY"; sleep 2; watch_stop
report_times a-line "$T0"; judge_rings b-rings
modes c-modes
say "the collector: $(collector_version), $(grep -m1 -i 'node' "$LOG" | cut -c1-200)"
run tail -n 40 "$LOG"; keep b
line_works c-line-works

part "c. Undo, and a restart"
undo c-undo "$BEFORE"
not_again c-restart "$BEFORE"
keep_it_current c-keep "$COPY" "$BEFORE"

part "d. A plan cost"
plan_cost d-plan-cost 'Max 5x' && plan_cost_kept d-plan-cost

part "e. Sign-in to sync"
if [ "$SIGN_IN" = live ]; then made_up_service off; made_up_github off; else made_up_service on; fi
sign_in e-sign-in "$SIGN_IN"
made_up_service off; made_up_github 1.6.0 "$ZIP"

part "f. Anthropic"
nobody_asked_anthropic f-anthropic; keep f

part "g. Uninstall"
type_the_line "$OUT/g-terminal.txt" --uninstall --purge; what_is_left g-uninstall
[ "$(sum "$CLAUDE")" = "$BEFORE" ] && result ok g-settings "Claude Code's settings are as they were before BurnRings" || result WRONG g-settings "Claude Code's settings are not as before"
[ -n "$THEN" ] || { keep end; exit 0; }

part "h. Once more, from the zip and without a Node.js: the app fetches its own"
if [ "$THEN" = two ]; then run "$NODE" "$T/furnish.mjs" "$HOME" "$SETTINGS" two; fi
say "a Node.js the app could find: $(node_places | tr '\n' ' ')$(ls "$HUB/node/bin/node" 2>/dev/null)"
/usr/bin/ditto -x -k "$ZIP" /Applications
watch_start h-zip 150; sleep 1; T0=$("$AX" now); open_app; wait_rings 90; picture h-rings; texts h-rings
the_line h-line "$COPY"; sleep 2; watch_stop; report_times h-zip "$T0"; judge_rings h-rings
if [ -x "$HUB/node/bin/node" ]; then result ok h-node "the app fetched Node.js $("$HUB/node/bin/node" --version) by itself"; else result WRONG h-node "no Node.js in ~/.usage-hub/node"; fi
modes h-modes; run tail -n 30 "$LOG"; keep h
[ "$THEN" = two ] && . "$T/group.sh"

part "i. Uninstall with the line still in the settings, as most people would"
nobody_asked_anthropic i-anthropic
type_the_line "$OUT/i-terminal.txt" --uninstall --purge; what_is_left i-uninstall
if grep -qs '"statusLine"' "$CLAUDE"; then grep -q 'statusLine' "$OUT/i-terminal.txt" && result ok i-told "the entry stays in Claude Code's settings, and the script says so" || result WRONG i-told "the entry stays and the script does not say so"; else result look i-told "no statusLine is left"; fi
keep end
exit 0
