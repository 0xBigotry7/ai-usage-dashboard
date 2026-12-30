#!/bin/bash
# Checks the app that `npm run build:menubar` built and packs it the way a
# release ships it. The release and the package-proof workflows both run this,
# so the proof packs exactly what a release would.
#
#   scripts/package-app.sh <folder>
#
# Writes the zip and its .sha256 into the folder and prints the zip's name.
#
# Installed copies find an update by these names: a release asset that starts
# with "AI-Usage-Dashboard-Menu-Bar-" and ends in ".zip", and the same name
# plus ".sha256" (Updater.swift). Change them and no install updates again.
# install.sh downloads the same two files by their full names.
set -euo pipefail

out="$1"
app="dist/AI Usage Dashboard Menu Bar.app"
plist="$app/Contents/Info.plist"
version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist")"
asset="AI-Usage-Dashboard-Menu-Bar-${version}-adhoc.zip"

# Everything but the name goes to the log.
{
  plutil -lint "$plist"
  xattr -cr "$app"
  codesign --verify --deep --strict --verbose=2 "$app"
  /usr/bin/ditto --norsrc -c -k --keepParent "$app" "$out/$asset"
  # What a user unpacks has to carry a good signature too.
  unpacked="$(mktemp -d)"
  /usr/bin/ditto -x -k "$out/$asset" "$unpacked"
  codesign --verify --deep --strict --verbose=2 \
    "$unpacked/AI Usage Dashboard Menu Bar.app"
  rm -rf "$unpacked"
  (cd "$out" && shasum -a 256 "$asset" > "$asset.sha256")
} >&2

echo "$asset"
