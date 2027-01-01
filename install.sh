#!/bin/sh
# BurnRings installer for Apple-silicon Macs with macOS 14 or later. Run it with
#   curl -fsSL https://burnrings.com/install.sh | sh
# The website serves a copy of this file, taken from the latest release.
#
# What it does, in order:
#   1. Checks that this is an Apple-silicon Mac with macOS 14 or later.
#   2. Downloads the latest released app from this project's GitHub releases,
#      checks it against the SHA-256 file published beside it, and puts it in
#      /Applications (in ~/Applications when that folder cannot be written).
#   3. Looks for Node.js 22.13 or newer where the app looks for it. Only when
#      there is none, downloads the official Node.js from nodejs.org, checks
#      its SHA-256, and unpacks the one `node` program into ~/.usage-hub/node
#      for this app alone.
#   4. Opens the app, unless an older copy of it is still running.
#
# What it does not do: it never asks for a password, never writes outside the
# two folders above, never changes PATH or a shell profile, and talks to
# github.com and nodejs.org only.
#
# Options (after `sh -s --` when piped from curl):
#   --no-open     install, and leave the app closed
#   --uninstall   remove the app and the private Node.js; settings stay
#   --purge       with --uninstall: remove settings, history and logs as well
#   --help        show this text
#
# For tests, these variables move what it touches:
#   BURNRINGS_HOME              used in place of the home folder
#   BURNRINGS_INSTALL_DIR       the folder the app goes in
#   BURNRINGS_VERSION           a release to install in place of the latest
#   BURNRINGS_ASSUME_NO_NODE=1  behave as if no Node.js were installed
set -eu

REPOSITORY="0xBigotry7/burnrings"
APP_NAME="AI Usage Dashboard Menu Bar.app"
APP_EXECUTABLE="UsageMenuBar"
BUNDLE_ID="dev.aiusage.dashboard.menubar"
# Updater.swift finds an update by this name; scripts/package-app.sh makes it.
ASSET_PREFIX="AI-Usage-Dashboard-Menu-Bar-"
ASSET_SUFFIX="-adhoc.zip"

# The collector needs node:sqlite without a flag (package.json "engines").
NODE_FLOOR="22.13.0"
# The Node.js fetched when the Mac has none: the 24 "Krypton" LTS line, one of
# the lines CI runs the tests on. The app fetches the same one by itself when it
# is opened without (PrivateNode.swift). To move it, change the version in both
# and take the new sums from https://nodejs.org/dist/v<version>/SHASUMS256.txt.
NODE_VERSION="24.24.0"
NODE_ARCHIVE="node-v${NODE_VERSION}-darwin-arm64.tar.xz"
NODE_SHA256="b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960"
# The last release whose app does not look in ~/.usage-hub/node.
LAST_WITHOUT_PRIVATE_NODE="1.3.1"

work=""
stage=""

say() { printf '%s\n' "$*"; }
failed="BurnRings was not installed"
fail() {
  printf '%s: %s\n' "$failed" "$*" >&2
  exit 1
}
cleanup() {
  [ -n "$stage" ] && rm -rf "$stage"
  [ -n "$work" ] && rm -rf "$work"
  return 0
}

usage() {
  cat <<'TEXT'
Installs the BurnRings menu bar app on an Apple-silicon Mac with macOS 14+.

  --no-open     install, and leave the app closed
  --uninstall   remove the app and the private Node.js; settings stay
  --purge       with --uninstall: remove settings, history and logs as well
  --help        show this text

Piped from curl, options go after "sh -s --".
TEXT
}

# "1.2.3", "1.2" or "1" as three numbers; anything else fails.
version_parts() {
  case "$1" in
    "" | *[!0-9.]* | .* | *. | *..*) return 1 ;;
  esac
  old_ifs=$IFS
  IFS=.
  # shellcheck disable=SC2086
  set -- $1
  IFS=$old_ifs
  [ "$#" -le 3 ] || return 1
  printf '%s %s %s\n' "$1" "${2:-0}" "${3:-0}"
}

# True when version $1 is $2 or newer.
version_at_least() {
  have=$(version_parts "$1") || return 1
  want=$(version_parts "$2") || return 1
  # shellcheck disable=SC2086
  set -- $have $want
  [ "$1" -gt "$4" ] && return 0
  [ "$1" -lt "$4" ] && return 1
  [ "$2" -gt "$5" ] && return 0
  [ "$2" -lt "$5" ] && return 1
  [ "$3" -ge "$6" ]
}

check_this_mac() {
  [ "$(uname -s)" = "Darwin" ] ||
    fail "this installer is for macOS. On Linux, run: npx burnrings@latest"
  # Asked this way because a shell under Rosetta reports x86_64.
  [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || true)" = "1" ] ||
    fail "the app is built for Apple silicon and does not run on an Intel Mac."
  macos=$(/usr/bin/sw_vers -productVersion)
  version_at_least "$macos" "14.0" ||
    fail "the app needs macOS 14 or later; this Mac has macOS $macos."
}

# Goes on where the line broke, at most nine times. curl's own --retry stays off,
# also when ~/.curlrc has one: with it, the curl 8.14.1 in macOS 27.3 ends with 0
# after a download that broke, as if all of it were there.
download() {
  tries=0
  until curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
    --retry 0 --continue-at - --output "$2" "$1"; do
    case "$?" in
      # 5, 6: no address for the name. A lost network has 40 seconds to come back.
      5 | 6) sleep 3 ;;
      # 22: the server answers with an error. 28: it can't be reached, which takes
      # more than a minute to show. Both are tried three times.
      22 | 28) tries=$((tries + 3)) ;;
      # 33: it only gives the whole file, so the next try starts from zero.
      33) rm -f "$2" ;;
    esac
    [ "$tries" -lt 9 ] || return 1
    tries=$((tries + 1))
    sleep 1
  done
}

sha256_of() {
  /usr/bin/shasum -a 256 "$1" | awk '{ print $1 }'
}

# The version of the app at $1, or nothing.
app_version() {
  /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' \
    "$1/Contents/Info.plist" 2>/dev/null || true
}

# The process ids of the app at $1, when it is running from there.
app_pids() {
  ps -A -ww -o pid= -o comm= | awk -v exe="$1/Contents/MacOS/$APP_EXECUTABLE" '
    { pid = $1; sub(/^ *[0-9]+ +/, ""); if ($0 == exe) print pid }'
}

# The process ids of its collector: what ends with the words the app starts it
# with, so not an editor that has the same file open. They reach awk through the
# environment, because ps would find them on awk's own command line.
collector_pids() {
  ps -A -ww -o pid= -o args= |
    WORDS=" --enable-source-maps $1/Contents/Resources/collector/server.mjs" awk '
      { at = length($0) - length(ENVIRON["WORDS"])
        if (at > 0 && substr($0, at + 1) == ENVIRON["WORDS"]) print $1 }'
}

latest_version() {
  if [ -n "${BURNRINGS_VERSION:-}" ]; then
    say "${BURNRINGS_VERSION#v}"
    return
  fi
  # The address of the latest release ends in its tag; no API, no rate limit.
  address=$(curl --fail --silent --show-error --location --head --proto '=https' \
    --output /dev/null --write-out '%{url_effective}' \
    "https://github.com/$REPOSITORY/releases/latest") ||
    fail "could not reach github.com to find the latest release."
  tag=${address##*/}
  say "${tag#v}"
}

# An existing copy keeps its place: a second one beside it would be a second
# icon and a second collector.
choose_app_folder() {
  if [ -n "${BURNRINGS_INSTALL_DIR:-}" ]; then
    say "$BURNRINGS_INSTALL_DIR"
  elif [ -e "/Applications/$APP_NAME" ]; then
    say "/Applications"
  elif [ -e "$home/Applications/$APP_NAME" ]; then
    say "$home/Applications"
  elif [ -w "/Applications" ]; then
    say "/Applications"
  else
    say "$home/Applications"
  fi
}

install_app() {
  version=$1
  folder=$2
  app="$folder/$APP_NAME"
  asset="${ASSET_PREFIX}${version}${ASSET_SUFFIX}"
  base="https://github.com/$REPOSITORY/releases/download/v$version"

  [ ! -L "$app" ] || fail "$app is a link, and is left alone."
  mkdir -p "$folder" 2>/dev/null || true
  if [ ! -d "$folder" ] || [ ! -w "$folder" ]; then
    fail "$folder cannot be written by this user. No password is asked for; move or remove the copy there and run this again."
  fi

  say "Downloading BurnRings $version ..."
  download "$base/$asset" "$work/$asset" ||
    fail "could not download $asset from the GitHub release."
  download "$base/$asset.sha256" "$work/$asset.sha256" ||
    fail "release v$version publishes no checksum for $asset, so the download cannot be checked."
  expected=$(awk 'NR == 1 { print $1 }' "$work/$asset.sha256")
  case "$expected" in
    *[!0-9a-f]* | "") fail "the checksum file for $asset is not a SHA-256." ;;
  esac
  [ "${#expected}" -eq 64 ] || fail "the checksum file for $asset is not a SHA-256."
  actual=$(sha256_of "$work/$asset")
  [ "$actual" = "$expected" ] ||
    fail "the download does not match its published SHA-256 (expected $expected, got $actual)."
  say "Checksum matches the one published with the release."

  # Unpacked beside the place it goes, so the last step is a rename, and an
  # app that is already there stays whole until the new one is.
  stage=$(mktemp -d "$folder/.burnrings-install.XXXXXX")
  /usr/bin/ditto -x -k "$work/$asset" "$stage/new"
  new="$stage/new/$APP_NAME"
  if [ "$(ls -A "$stage/new")" != "$APP_NAME" ] || [ ! -d "$new" ] || [ -L "$new" ]; then
    fail "the archive does not hold $APP_NAME and nothing else."
  fi
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$new/Contents/Info.plist" 2>/dev/null)" = "$BUNDLE_ID" ] ||
    fail "the archive holds a different app."
  [ "$(app_version "$new")" = "$version" ] ||
    fail "the archive holds version $(app_version "$new"), not $version."
  /usr/bin/codesign --verify --deep --strict "$new" 2>/dev/null ||
    fail "the app's code signature is broken."

  running=$(app_pids "$app")
  if [ -e "$app" ]; then
    mv "$app" "$stage/previous.app"
    if ! mv "$new" "$app"; then
      mv "$stage/previous.app" "$app"
      fail "could not put the app in $folder; the copy that was there is back."
    fi
  else
    mv "$new" "$app"
  fi
  rm -rf "$stage"
  stage=""
  say "Installed BurnRings $version in $folder."
}

# Prints the version when $1 is a Node.js that can run the collector.
usable_node() {
  if [ ! -x "$1" ] || [ -d "$1" ]; then return 1; fi
  found=$("$1" --version 2>/dev/null </dev/null) || return 1
  found=${found#v}
  found=${found%%[!0-9.]*}
  version_at_least "$found" "$NODE_FLOOR" || return 1
  say "$found"
}

# `node` as a login shell started by the Finder finds it: with the PATH the
# user's profile sets up, and none of this terminal's. Ten seconds at most.
login_shell_node() {
  answer="$work/login-shell"
  env -i HOME="$home" USER="${USER:-}" LOGNAME="${LOGNAME:-}" \
    PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
    /bin/zsh -lc 'command -v node' >"$answer" 2>/dev/null </dev/null &
  shell=$!
  waited=0
  while kill -0 "$shell" 2>/dev/null; do
    if [ "$waited" -ge 100 ]; then
      kill "$shell" 2>/dev/null || true
      return 0
    fi
    sleep 0.1
    waited=$((waited + 1))
  done
  # A profile may greet its user first; the answer comes last.
  grep '^/' "$answer" | tail -n 1 || true
}

# The places UsageMenuBarApp.swift looks, in its order. USAGE_HUB_NODE is left
# out: set in this terminal, it would not reach an app opened from the Finder.
# Sets node_path and node_version, or returns 1.
find_node() {
  [ "${BURNRINGS_ASSUME_NO_NODE:-}" = "1" ] && return 1
  for candidate in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    /opt/local/bin/node \
    /opt/homebrew/opt/node@*/bin/node \
    /usr/local/opt/node@*/bin/node \
    "$home"/.nvm/versions/node/*/bin/node \
    "$home"/.local/share/mise/installs/node/*/bin/node \
    "$home"/.asdf/installs/nodejs/*/bin/node \
    "$home"/.volta/tools/image/node/*/bin/node \
    "$home"/.nodenv/versions/*/bin/node \
    "$home"/.local/share/fnm/node-versions/*/installation/bin/node \
    "$home/Library/Application Support/fnm/node-versions"/*/installation/bin/node; do
    if node_version=$(usable_node "$candidate"); then
      node_path=$candidate
      return 0
    fi
  done
  candidate=$(login_shell_node)
  if [ -n "$candidate" ] && node_version=$(usable_node "$candidate"); then
    node_path=$candidate
    return 0
  fi
  return 1
}

install_private_node() {
  if node_version=$(usable_node "$private_node/bin/node"); then
    say "Node.js $node_version for BurnRings is already in $private_node."
    return
  fi
  base="https://nodejs.org/dist/v$NODE_VERSION"
  say "No Node.js $NODE_FLOOR or newer was found. Downloading Node.js $NODE_VERSION from nodejs.org for BurnRings alone ..."
  download "$base/SHASUMS256.txt" "$work/SHASUMS256.txt" ||
    fail "could not download Node.js's checksums from nodejs.org."
  download "$base/$NODE_ARCHIVE" "$work/$NODE_ARCHIVE" ||
    fail "could not download $NODE_ARCHIVE from nodejs.org."
  published=$(awk -v file="$NODE_ARCHIVE" '$2 == file { print $1 }' "$work/SHASUMS256.txt")
  actual=$(sha256_of "$work/$NODE_ARCHIVE")
  if [ -z "$published" ] || [ "$actual" != "$published" ]; then
    fail "Node.js does not match nodejs.org's SHASUMS256.txt (expected ${published:-no entry}, got $actual)."
  fi
  # The sum this script was written with: nodejs.org cannot change both.
  [ "$actual" = "$NODE_SHA256" ] ||
    fail "Node.js does not match the SHA-256 written in this script (expected $NODE_SHA256, got $actual)."
  say "Checksum matches nodejs.org's SHASUMS256.txt and the one in this script."

  if [ ! -d "$data" ]; then
    mkdir -p "$data"
    chmod 700 "$data"
  fi
  # The program and its licence; npm and the headers are not unpacked.
  stage=$(mktemp -d "$data/.node-install.XXXXXX")
  top="node-v${NODE_VERSION}-darwin-arm64"
  /usr/bin/tar -xJf "$work/$NODE_ARCHIVE" -C "$stage" --strip-components 1 \
    "$top/bin/node" "$top/LICENSE"
  unpacked=$(usable_node "$stage/bin/node") || unpacked=""
  [ "$unpacked" = "$NODE_VERSION" ] || fail "the Node.js that was unpacked does not run."
  rm -rf "$private_node"
  mv "$stage" "$private_node"
  stage=""
  say "Node.js $NODE_VERSION is in $private_node. It is in no PATH; only BurnRings uses it."
}

uninstall() {
  failed="BurnRings was not removed"
  purge=$1
  removed=""
  if [ -n "${BURNRINGS_INSTALL_DIR:-}" ]; then
    set -- "$BURNRINGS_INSTALL_DIR"
  else
    set -- "/Applications" "$home/Applications"
  fi
  for folder in "$@"; do
    app="$folder/$APP_NAME"
    [ -e "$app" ] || [ -L "$app" ] || continue
    [ -w "$folder" ] || fail "$folder cannot be written by this user, so $app stays."
    # Only a copy running from this very place is asked to stop. Its collector
    # writes its cache as it ends, so nothing is deleted before that.
    for pid in $(app_pids "$app") $(collector_pids "$app"); do
      kill "$pid" 2>/dev/null || true
    done
    waited=0
    while [ "$waited" -lt 50 ] && [ -n "$(app_pids "$app")$(collector_pids "$app")" ]; do
      sleep 0.1
      waited=$((waited + 1))
    done
    rm -rf "$app"
    removed=yes
    say "Removed $app."
  done
  [ -n "$removed" ] || say "No BurnRings app was found."
  if [ -e "$private_node" ]; then
    rm -rf "$private_node"
    say "Removed the private Node.js in $private_node."
  fi
  # Not a setting. A collector that is still used makes itself a new one.
  rm -f "$data"/local-key* 2>/dev/null || true
  if [ "$purge" = "yes" ]; then
    rm -rf "$data" "$home/Library/Logs/AIUsageDashboard"
    # The app's own preferences, unless a test moved the home folder.
    [ -n "${BURNRINGS_HOME:-}" ] || /usr/bin/defaults delete "$BUNDLE_ID" >/dev/null 2>&1 || true
    say "Removed settings and history in $data, the logs and the app's preferences."
  elif [ -d "$data" ]; then
    say "Settings and history stay in $data. To remove them too: --uninstall --purge"
  fi
  # The app adds this entry by itself, and only its own Undo takes it out.
  claude="$home/.claude/settings.json"
  if grep -qs '/\.usage-hub/claude-statusline\.sh' "$claude"; then
    say "One entry of BurnRings stays in $claude: statusLine."
    say "A status line of your own in it still works. Without one, you can delete it."
  fi
}

main() {
  open_app=yes
  action=install
  purge=no
  for option in "$@"; do
    case "$option" in
      --no-open) open_app=no ;;
      --uninstall) action=uninstall ;;
      --purge) purge=yes ;;
      --help | -h) usage; exit 0 ;;
      *) fail "unknown option $option. Options: --no-open, --uninstall, --purge, --help" ;;
    esac
  done
  if [ "$purge" = "yes" ] && [ "$action" != "uninstall" ]; then
    fail "--purge goes with --uninstall."
  fi

  home=${BURNRINGS_HOME:-$HOME}
  data="$home/.usage-hub"
  private_node="$data/node"

  check_this_mac
  if [ "$action" = "uninstall" ]; then
    uninstall "$purge"
    exit 0
  fi

  work=$(mktemp -d "${TMPDIR:-/tmp}/burnrings-install.XXXXXX")
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP

  version=$(latest_version)
  version_parts "$version" >/dev/null ||
    fail "could not read the latest release's version (got \"$version\")."
  folder=$(choose_app_folder)
  app="$folder/$APP_NAME"
  installed=$(app_version "$app")
  running=""
  if [ -n "$installed" ] && version_at_least "$installed" "$version"; then
    say "BurnRings $installed is already in $folder."
  else
    install_app "$version" "$folder"
    installed=$version
  fi

  node_path=""
  node_version=""
  if find_node; then
    say "BurnRings will use the Node.js $node_version at $node_path."
  else
    failed="BurnRings is in $folder, but the Node.js it needs is missing"
    install_private_node
    if version_at_least "$LAST_WITHOUT_PRIVATE_NODE" "$installed"; then
      say "Note: BurnRings $installed does not look there yet. It will say that Node.js is missing"
      say "until it has updated itself to the release after $LAST_WITHOUT_PRIVATE_NODE."
    fi
  fi

  if [ -n "$running" ]; then
    # Opened now, it would only bring the older copy to the front.
    say "An older copy is still running: quit BurnRings and open it again to use $installed."
  elif [ "$open_app" = "yes" ]; then
    /usr/bin/open "$app"
    say "BurnRings is open. Its window lists the accounts it found on this Mac."
  else
    say "Done. Open it with: open \"$app\""
  fi
}

main "$@"
