#!/bin/bash
# update.sh <line|in-app> <zip of 1.6.0>: from the released 1.5.1 to the new build, in one of the two ways people use.
. "$(dirname "$0")/steps.sh"
. "$T/old-app.sh"
set -u
WAY=$1 ZIP=$2
run "$NODE" "$T/furnish.mjs" "$HOME" other
BEFORE=$(sum "$CLAUDE"); COPY=$RIG/settings-before.json; cp "$CLAUDE" "$COPY"
fetch_old_release || exit 1
made_up_github 1.5.1 "$OLD"

part "1.5.1, as somebody has it who installed it weeks ago"
watch_start old-start 150; sleep 1; T0=$("$AX" now)
if [ "$WAY" = line ]; then /bin/cat "$RIG/install-1.5.1.sh" | person /bin/sh 2>&1 | tee -a "$OUT/steps.log"; else /usr/bin/ditto -x -k "$OLD" /Applications; open_app; fi
wait_rings 90; picture old-rings; texts old-rings; sleep 2; watch_stop; report_times old-start "$T0"; judge_rings old-rings
say "on disk $(app_version), collector $(collector_version), .usage-hub 0$(mode "$HUB"), key $(mode "$HUB/local-key")"
change_settings_of_old_app
plan_cost old-plan-cost 'Max 5x' && plan_cost_kept old-plan-cost
# Somebody who has had it for weeks has closed the first note. The news about Claude then stands in a note of its own.
if [ "$WAY" = in-app ]; then run "$AX" click $EXE 'Overview(,.*)?' --role Button --wait 8; sleep 0.5; run "$AX" click $EXE 'Dismiss' --role Button --wait 8; sleep 1; picture old-dismissed; fi
state old; OLD_COLLECTOR=$(collector_pid); keep old

made_up_github 1.6.0 "$ZIP"
if [ "$WAY" = line ]; then
  part "The line in Terminal, while 1.5.1 is open"
  open_app; sleep 1
  type_the_line "$OUT/u-terminal.txt"; sleep 1; picture u-after-the-line
  say "on disk $(app_version); the collector is still $(collector_version); in front: $("$AX" front)"
  grep -q 'quit BurnRings and open it again' "$OUT/u-terminal.txt" && result ok u-told "Terminal says: $(grep 'older copy' "$OUT/u-terminal.txt")" || result WRONG u-told "Terminal does not say to quit and open again"
  # Somebody who does not do that goes on with the old copy. Once its files are replaced, macOS hands out nothing of its
  # window through the accessibility API, so there is only a picture of it, a round of the collector later.
  sleep 65; picture u-not-restarted
  quit_app || result WRONG u-quit "cmd-Q does not end the old copy"
  watch_start u-start 150; T0=$("$AX" now); open_app
else
  part "Update now, in the app"
  run "$AX" click $EXE 'General(,.*)?' --role Button --wait 10; sleep 1; picture u-general; texts u-general
  "$AX" find $EXE 'Version 1.6.0 is available' --wait 3 || { run "$AX" click $EXE 'Check for updates' --role Button --wait 5; run "$AX" find $EXE 'Version 1.6.0 is available' --wait 30; }
  sleep 1; picture u-offered; texts u-offered
  watch_start u-start 180; T0=$("$AX" now)
  run "$AX" click $EXE 'Update now' --role Button --wait 10
  end=$((SECONDS + 90)); until [ "$(app_version)" = 1.6.0 ] || [ $SECONDS -ge $end ]; do sleep 0.3; done
  say "on disk $(app_version), $("$NODE" -p "($("$AX" now) - $T0).toFixed(1)") s after the click"
  sleep 1
fi
if [ "$WAY" = in-app ]; then end=$((SECONDS + 60)); until [ "$(collector_version)" = 1.6.0 ] || [ $SECONDS -ge $end ]; do sleep 0.3; done; say "the collector is $(collector_version), $("$NODE" -p "($("$AX" now) - $T0).toFixed(1)") s after the click"; run "$AX" find $EXE 'OpenAI Codex, [0-9]+.*' --role Button --wait 40; run "$AX" find $EXE 'Kimi Code.*, [0-9]+.*|Kimi at home.*, [0-9]+.*' --role Button --wait 20; fi
wait_rings 60; picture u-rings; texts u-rings

part "After the update"
if [ "$(app_version)" = 1.6.0 ] && [ "$(collector_version)" = 1.6.0 ] && [ "$(collector_pid)" != "$OLD_COLLECTOR" ]; then result ok u-version "the app and its collector are 1.6.0"; else result WRONG u-version "on disk $(app_version), collector $(collector_version)"; fi
the_line u-claude "$COPY"; sleep 2; watch_stop; report_times u-start "$T0"
if [ "$WAY" = line ]; then judge_rings u-rings; fi
modes u-modes
state new; compare_states old new
for page in General Display 'Sync & Privacy' Sources Overview; do name=$(echo "$page" | tr -dc 'A-Za-z' | tr 'A-Z' 'a-z'); run "$AX" click $EXE "$page(,.*)?" --role Button --wait 8; sleep 1.5; picture "v-$name"; texts "v-$name"; done
plan_cost v-plan-cost 'Pro' && plan_cost_kept v-plan-cost
undo v-undo "$BEFORE"
not_again v-restart "$BEFORE"
run tail -n 40 "$LOG"
nobody_asked_anthropic v-anthropic
keep end
exit 0
