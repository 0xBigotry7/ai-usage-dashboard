#!/bin/bash
# mix.sh <zip of 1.6.0> <npm package of 1.6.0>: the new collector is started first, as npx does, and then the released app 1.5.1 is opened.
. "$(dirname "$0")/steps.sh"
. "$T/old-app.sh"
set -u
ZIP=$1 PACKAGE=$2
NPX_PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
run "$NODE" "$T/furnish.mjs" "$HOME" other; BEFORE=$(sum "$CLAUDE")
fetch_old_release || exit 1
by_npx() { # <package or name> <file for its words>: npx in a Terminal of its own
  ( cd "$HOME" && PERSON_PATH=$NPX_PATH person npx --yes --package "$1" burnrings --no-open > "$OUT/$2" 2>&1 < /dev/null ) &
  local end=$((SECONDS + 90)); until [ -n "$(collector_version)" ] || [ $SECONDS -ge $end ]; do sleep 0.5; done
  say "npx: $(tr '\n' ' ' < "$OUT/$2" | cut -c1-400)"; say "the collector on the port: $(collector_version)"
}
end_npx() { # with Ctrl-C, as a person does
  local pid; pid=$(pgrep -f 'bin/burnrings --no-open' | head -1); [ -n "$pid" ] && kill -INT "$pid"; sleep 3; say "after Ctrl-C the collector on the port: $(collector_version | sed 's/^$/none/')"
}

part "1.6.0 by npx, then the app 1.5.1"
by_npx "$PACKAGE" m-npx.txt; NEW=$(collector_pid)
[ "$(collector_version)" = 1.6.0 ] && result ok m-npx "the collector 1.6.0 runs by itself" || result WRONG m-npx "no collector 1.6.0"
say ".usage-hub 0$(mode "$HUB"), key 0$(mode "$HUB/local-key")"
/usr/bin/ditto -x -k "$OLD" /Applications
watch_start m-old-app 120; sleep 1; T0=$("$AX" now); open_app; wait_rings 60; picture m-rings; texts m-rings; sleep 2; watch_stop
report_times m-old-app "$T0"; judge_rings m-rings
say "the collector on the port: $(collector_version), $([ "$(collector_pid)" = "$NEW" ] && echo 'the same one' || echo 'ANOTHER ONE')"

part "Plan costs in 1.5.1 beside it"
plan_cost m-plan-cost 'Max 5x'
"$AX" find $EXE "$REFUSED" --wait 2 --anywhere | tee -a "$OUT/steps.log"
if [ $SAVED = no ] && "$AX" find $EXE 'This app is older than the local collector.*' --wait 1 --anywhere > /dev/null; then result ok m-plan-cost "not saved, and the person reads why: $("$AX" texts $EXE | grep 'older than the local collector')"; else result WRONG m-plan-cost "saved: $SAVED; see the picture m-plan-cost"; fi
run "$AX" click $EXE 'Cancel' --role Button --nth 1 --wait 3; sleep 1

part "Sign-in to sync in 1.5.1 beside it, with a made-up service"
made_up_service on; made_up_github 1.6.0 "$ZIP"
run "$AX" click $EXE 'Sync & Privacy' --role Button --wait 8; sleep 1
run "$AX" click $EXE 'Connect account.*' --role Button --wait 8
run "$AX" click $EXE '(.*, )?Continue with GitHub' --role Button --wait 8; sleep 3; picture m-sign-in; texts m-sign-in
if "$AX" find $EXE 'This app is older than the local collector.*' --wait 1 --anywhere > /dev/null; then result ok m-sign-in "refused, and the person reads why"; else result look m-sign-in "see the picture m-sign-in; in front: $("$AX" front)"; fi
say "asked of the made-up service: $(grep -c '"server":"service"' "$RIG/requests.log")"
run "$AX" key escape; sleep 1; run "$AX" key escape; sleep 0.5; made_up_service off

part "What the words advise: update the app, then try again"
run "$AX" click $EXE 'General(,.*)?' --role Button --wait 8; sleep 1
"$AX" find $EXE 'Version 1.6.0 is available' --wait 3 || { run "$AX" click $EXE 'Check for updates' --role Button --wait 5; run "$AX" find $EXE 'Version 1.6.0 is available' --wait 30; }
run "$AX" click $EXE 'Update now' --role Button --wait 10
end=$((SECONDS + 90)); until [ "$(app_version)" = 1.6.0 ] || [ $SECONDS -ge $end ]; do sleep 0.3; done
say "on disk $(app_version), $((SECONDS - end + 90)) s after the click"
end=$((SECONDS + 40)); until pgrep -x $EXE > /dev/null || [ $SECONDS -ge $end ]; do sleep 0.3; done; "$AX" find $EXE '(OpenAI Codex|Claude Code|Kimi Code), [0-9]+.*' --role Button --wait 30; sleep 6
picture m-updated; texts m-updated; say "on disk $(app_version); the collector on the port: $(collector_version), $([ "$(collector_pid)" = "$NEW" ] && echo 'still the one of npx' || echo 'another one')"
[ "$(app_version)" = 1.6.0 ] && pgrep -x $EXE > /dev/null && result ok m-update "Update now works beside the collector of npx" || result WRONG m-update "on disk $(app_version), running: $(pgrep -x $EXE | tr '\n' ' ')"
plan_cost m-plan-cost-after 'Max 5x' && plan_cost_kept m-plan-cost-after
quit_app; end_npx; keep m

part "The other way round: the released collector by npx, then the new app"
by_npx burnrings@1.5.1 m-npx-old.txt; OTHER=$(collector_pid)
open_app; "$AX" find $EXE '(OpenAI Codex|Claude Code|Kimi Code), [0-9]+.*' --role Button --wait 40; sleep 15; picture m-new-app; texts m-new-app
say "the collector on the port: $(collector_version), $([ "$(collector_pid)" = "$OTHER" ] && echo 'the one of npx' || echo 'another one'); Claude's settings changed: $([ "$(sum "$CLAUDE")" = "$BEFORE" ] && echo no || echo yes)"
plan_cost m-new-app-cost 'Team' && plan_cost_kept m-new-app-cost
nobody_asked_anthropic m-anthropic; keep end
exit 0
