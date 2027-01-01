# Part of BurnRings. Claude Code's settings name this file while "Keep it
# current" is on; "Undo" takes the line and this file away again.
#
# Claude Code hands the state of its session to its status line after every
# reply. All of it is passed on unchanged, for a status line of the user's own.
# Of it only the two plan limits and the time are kept, in
# ~/.usage-hub/claude-limits. That is done in the background, so that nothing
# waits for it, and without Node or any other part of BurnRings, so that the
# line goes on working when those are moved, updated or gone.

input=$(cat; echo .)

keep() {
  # Several accounts mean several folders; each has a file of its own. The pwd
  # within bash repeats how the folder was typed, `env pwd` says its name.
  folder=$(cd "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" && env pwd -P) || return
  file=$HOME/.usage-hub/claude-limits/$(printf %s "$folder" | cksum | tr ' ' -).json
  now=$(date +%s)
  # A bare "key": is only ever a key: within a text, JSON writes \"key\":.
  new=$(printf '%s\n' "$input" | LC_ALL=C awk -v now="$now" '
    function number(text, key) {
      if (!match(text, "\"" key "\"[ \t\r]*:[ \t\r]*[0-9][0-9.eE+-]*")) return ""
      text = substr(text, RSTART, RLENGTH)
      sub(/^"[a-z_]*"[ \t\r]*:[ \t\r]*/, "", text)
      return text
    }
    function limit(id,  text, used, reset) {
      if (!match(limits, "\"" id "\"[ \t\r]*:[ \t\r]*[{][^{}]*[}]")) return
      text = substr(limits, RSTART, RLENGTH)
      used = number(text, "used_percentage"); reset = number(text, "resets_at")
      if (used == "" || reset == "") return
      kept = kept (kept == "" ? "" : ",") "\"" id "\":{\"used_percentage\":" used ",\"resets_at\":" reset "}"
    }
    { all = all $0 }
    END {
      if (!match(all, /"rate_limits"[ \t\r]*:[ \t\r]*[{]/)) exit
      limits = substr(all, RSTART)
      limit("five_hour"); limit("seven_day")
      if (kept == "") exit
      # The line is also drawn while a session rests, with the limits of its
      # last reply. How old those are follows from its prompt cache, which
      # lives for a set time after each reply.
      at = now
      if (match(all, /"prompt_cache"[ \t\r]*:[ \t\r]*[{]/)) {
        cache = substr(all, RSTART)
        ends = number(cache, "expires_at")
        if (ends != "" && match(cache, /"ttl"[ \t\r]*:[ \t\r]*"(5m|1h)"/)) {
          replied = ends - (substr(cache, RSTART + RLENGTH - 3, 2) == "5m" ? 300 : 3600)
          if (replied > 0 && replied < at) at = replied
        }
      }
      printf "{\"capturedAt\":%.0f,\"rateLimits\":{%s}}\n", at, kept
    }')
  [ -n "$new" ] || return
  at=${new#*:}; at=${at%%,*}
  old=; read -r old < "$file"
  was=${old#*:}; was=${was%%,*}
  case $was in '' | *[!0-9]*) was=0 ;; esac
  if [ "$was" -le "$now" ]; then
    # Another session has had a later reply.
    [ "$at" -ge "$was" ] || return
    # Nothing new: once a minute is enough to say so.
    [ "${new#*,}" != "${old#*,}" ] || [ $((at - was)) -ge 60 ] || return
  fi
  umask 077
  printf '%s\n' "$new" > "$file.$$" && mv -f "$file.$$" "$file" || rm -f "$file.$$"
}

keep < /dev/null > /dev/null 2>&1 &
# In a shell of its own: where sh is bash, the end of the work above breaks off
# a printf that waits for a slow reader.
(printf %s "${input%.}")
