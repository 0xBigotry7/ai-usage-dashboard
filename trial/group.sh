# Two accounts of one source (#171), and "Show in" (#172). Sourced by first-start.sh, with the app running.
part "j. Two accounts of Codex"
GROUP='OpenAI Codex' SECOND='OpenAI Codex #2, [0-9]+ ?%.*'
group_is() { "$AX" find $EXE "$GROUP" --role Button --wait "${1:-5}" | grep -Eo '"(Expanded|Collapsed)"' | head -1 | tr -d '"'; }
# The lines of the sidebar are 30 high, and the cards are not.
lines_shown() { "$AX" tree $EXE | grep -E 'Button.*x30\].*"OpenAI Codex[^"]*, [0-9]+ ?%' | wc -l | tr -d ' '; }
run "$AX" find $EXE "$SECOND" --role Button --wait 70; picture j-group-open; texts j-group-open
say "the group: $(group_is), lines in it: $(lines_shown)"
if [ "$(group_is)" = Expanded ] && [ "$(lines_shown)" = 2 ]; then result ok j-group "both accounts stand in one open group"; else result WRONG j-group "the group is '$(group_is)' with $(lines_shown) lines"; fi
run "$AX" click $EXE "$GROUP" --role Button; sleep 1; picture j-group-closed; texts j-group-closed
closed="$(group_is)/$(lines_shown)"; run "$AX" click $EXE "$GROUP" --role Button; sleep 1; opened="$(group_is)/$(lines_shown)"
if [ "$closed" = Collapsed/0 ] && [ "$opened" = Expanded/2 ]; then result ok j-click "a click closes it, another opens it"; else result WRONG j-click "after one click $closed, after two $opened"; fi
run "$AX" click $EXE "$GROUP" --role Button; sleep 1

part "k. Show in: Overview off for the second account"
quit_app; open_app; "$AX" find $EXE "$GROUP" --role Button --wait 40 > /dev/null; sleep 8; picture j-restart; texts j-restart
after="$(group_is)/$(lines_shown)"; if [ "$after" = Collapsed/0 ]; then result ok j-restart "closed before, and still closed after a restart"; else result WRONG j-restart "closed before the restart, after it $after"; fi
run "$AX" click $EXE "$GROUP" --role Button; sleep 1
run "$AX" click $EXE 'Overview(,.*)?' --role Button; sleep 1; picture k-overview-before; texts k-overview-before
run "$AX" click $EXE "$SECOND" --role Button; sleep 1.5; picture k-page; texts k-page
run "$AX" click $EXE 'Overview' --role 'CheckBox|Switch' --wait 8; sleep 1; picture k-off; texts k-off
run "$AX" click $EXE 'Overview(,.*)?' --role Button --wait 8; sleep 1.5; picture k-overview; texts k-overview
say "stored: $(defaults read $BUNDLE cards.hidden 2>&1 | tr -d '\n ')"
say "on Overview before and now, without the sidebar:"
for n in k-overview-before k-overview; do grep 'OpenAI Codex' "$OUT/words/$n.tree.txt" | grep -v 'x30\]' | sed "s/^ */    | $n: /" | cut -c1-220 | tee -a "$OUT/steps.log"; done
say "lines in the sidebar: $(lines_shown)"
quit_app; open_app; "$AX" find $EXE "$SECOND" --role Button --wait 40 > /dev/null; sleep 8; picture k-restart; texts k-restart
say "after a restart: the group $(group_is), lines $(lines_shown), stored $(defaults read $BUNDLE cards.hidden 2>&1 | tr -d '\n ')"
cards() { grep 'OpenAI Codex' "$OUT/words/$1.tree.txt" | grep -v 'x30\]' | wc -l | tr -d ' '; }
if [ "$(lines_shown)" = 2 ] && [ "$(cards k-overview)" -lt "$(cards k-overview-before)" ] && [ "$(cards k-restart)" -lt "$(cards k-overview-before)" ]; then result ok k-show-in "the card is gone from Overview, also after a restart, and both accounts are still in the sidebar"; else result look k-show-in "lines in the sidebar $(lines_shown); things about Codex on Overview: before $(cards k-overview-before), after $(cards k-overview), restarted $(cards k-restart)"; fi
keep k
