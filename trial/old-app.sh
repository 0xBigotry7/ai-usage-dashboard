# The released 1.5.1 in the trial. Sourced after steps.sh.
OLD=$RIG/AI-Usage-Dashboard-Menu-Bar-1.5.1-adhoc.zip
fetch_old_release() { # from the real GitHub, so before the made-up one
  limit 180 /usr/bin/curl -fsSL --retry 3 -o "$OLD" https://github.com/0xBigotry7/burnrings/releases/download/v1.5.1/AI-Usage-Dashboard-Menu-Bar-1.5.1-adhoc.zip
  limit 60 /usr/bin/curl -fsSL --retry 3 -o "$RIG/install-1.5.1.sh" https://raw.githubusercontent.com/0xBigotry7/burnrings/v1.5.1/install.sh
  if [ "$(sum "$OLD")" = a502a0fd943d9d505d92480563a793ef3d950020a8eed203e4aa8c9d45fb2f4e ]; then say "the released 1.5.1 is here, with its published checksum"; else result WRONG rig "1.5.1 did not arrive"; return 1; fi
}
right_end() { # <pattern>: a click on the "+" of the stepper, which is one thing for the accessibility API
  local at; at=$("$AX" find $EXE "$1" --role Unknown --wait 5 | sed -n 's/.*\[\([0-9]*\),\([0-9]*\) \([0-9]*\)x\([0-9]*\)\].*/\1 \2 \3 \4/p'); [ -n "$at" ] || { say "no stepper: $1"; return 1; }
  set -- $at; run "$AX" clickat $(($1 + $3 - 12)) $(($2 + $4 / 2))
}
change_settings_of_old_app() {
  part "Some settings of 1.5.1 changed, with the mouse"
  run "$AX" click $EXE 'General(,.*)?' --role Button --wait 10; sleep 1; texts old-general
  right_end 'Alert when remaining drops to'; sleep 0.5
  run "$AX" click $EXE 'Display' --role Button --wait 8; sleep 1; texts old-display-before
  run "$AX" click $EXE '(Always use the dark glass theme|Dark mode)' --role Button --wait 5; sleep 0.5
  run "$AX" click $EXE 'Show time markers on quota rings' --role 'CheckBox|Switch' --wait 5; sleep 0.5
  run "$AX" click $EXE 'Menu bar' --role 'CheckBox|Switch' --wait 5; sleep 0.5
  run "$AX" click $EXE 'Rename Kimi Code' --role Button --wait 5; sleep 0.5; run "$AX" click $EXE 'Rename Kimi Code' --role TextField --wait 5; run "$AX" key cmd-a; run "$AX" type 'Kimi at home'; run "$AX" key return; sleep 0.5
  picture old-display; texts old-display
  run "$AX" click $EXE 'Sync & Privacy' --role Button --wait 8; sleep 1
  run "$AX" click $EXE 'Show BurnBoard in sidebar' --role 'CheckBox|Switch' --wait 5; sleep 0.5; picture old-sync; texts old-sync
  run "$AX" click $EXE 'General(,.*)?' --role Button --wait 8; sleep 1; picture old-general
  sleep 2
}
# What is stored: the app's own settings and the files the collector reads, without the key and the caches.
state() { # <name>
  defaults read $BUNDLE > "$OUT/state-$1.defaults.txt" 2>&1
  ( cd "$HUB" && for f in $(ls -A | grep -v -E '^(local-key|node$|usage\.db|.*-(wal|shm)$|.*cache.*)'); do [ -f "$f" ] && printf -- '--- %s %s\n' "$f" "$(mode "$f")" && head -c 4000 "$f" && echo; done ) > "$OUT/state-$1.files.txt" 2>&1
  ls -lA "$HUB" | awk '{ print $1, $5, $9 }' > "$OUT/state-$1.list.txt"
}
compare_states() { # <before> <after>
  diff "$OUT/state-$1.defaults.txt" "$OUT/state-$2.defaults.txt" > "$OUT/state.defaults.diff"; diff "$OUT/state-$1.files.txt" "$OUT/state-$2.files.txt" > "$OUT/state.files.diff"
  say "the app's settings, before and after:"; sed 's/^/    | /' "$OUT/state.defaults.diff" | cut -c1-240 | head -60 | tee -a "$OUT/steps.log"
  say "the files of the collector, before and after:"; sed 's/^/    | /' "$OUT/state.files.diff" | cut -c1-240 | head -60 | tee -a "$OUT/steps.log"
  local lost; lost=$(grep -c '^<' "$OUT/state.defaults.diff")
  if [ "$lost" = 0 ]; then result ok u-settings "none of the $(grep -c ' = ' "$OUT/state-$1.defaults.txt") stored settings changed"; else result look u-settings "$lost lines of the stored settings are not as before, see state.defaults.diff"; fi
}
