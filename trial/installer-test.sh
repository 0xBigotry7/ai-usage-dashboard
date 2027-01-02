#!/bin/bash
# The installer's own tests with this Mac's curl. They use folders of their own.
. "$(dirname "$0")/lib.sh"
part "The tests of install.sh"
cd "$REPO" || exit 1
limit 240 "$NODE" scripts/run-tests.mjs unit tests/install-sh.test.mjs > "$OUT/installer-test.txt" 2>&1; code=$?
grep -E '^(✔|✖|﹣|ℹ (tests|pass|fail|skipped))' "$OUT/installer-test.txt" | tee -a "$OUT/steps.log"
if [ $code = 0 ]; then result ok installer-test "all pass with $(/usr/bin/curl --version | head -1 | cut -d' ' -f1-2)"; else result WRONG installer-test "ended with $code, $(/usr/bin/curl --version | head -1 | cut -d' ' -f1-2)"; tail -n 60 "$OUT/installer-test.txt"; fi
exit 0
