#!/usr/bin/env bash
# Runs both security suites. Exits non-zero if anything fails.
#
#   ./tests/run.sh
#
# Requirements: Node 14+ (the scripts use optional chaining) and, for the
# click-safety suite, a Chrome/Chromium binary.

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FAILED=0

# --- locate a new-enough node -------------------------------------------------
NODE="${NODE:-node}"
node_major() { "$1" --version 2>/dev/null | sed 's/^v//' | cut -d. -f1; }
if [ "$(node_major "$NODE")" -lt 14 ] 2>/dev/null; then
  for cand in "$HOME"/.nvm/versions/node/*/bin/node; do
    [ -x "$cand" ] && [ "$(node_major "$cand")" -ge 14 ] && NODE="$cand"
  done
fi
if [ "$(node_major "$NODE")" -lt 14 ] 2>/dev/null; then
  echo "ERROR: need Node 14+ (found $("$NODE" --version 2>/dev/null || echo none))" >&2
  exit 1
fi

echo "### Suite 1: security helpers  (node $("$NODE" --version))"
"$NODE" "$HERE/security.test.mjs" || FAILED=1

# --- click-safety suite needs a browser ---------------------------------------
CHROME=""
for c in google-chrome google-chrome-stable chromium chromium-browser; do
  command -v "$c" >/dev/null 2>&1 && { CHROME="$c"; break; }
done

echo
if [ -z "$CHROME" ]; then
  echo "### Suite 2: click safety — SKIPPED (no Chrome/Chromium found)"
  echo "    This suite covers the irreversible-action gate; do not treat a skip as a pass."
  FAILED=1
else
  echo "### Suite 2: click safety  ($CHROME, headless)"
  "$NODE" "$HERE/build-fixture.mjs" >/dev/null || FAILED=1
  "$CHROME" --headless --disable-gpu --no-sandbox --virtual-time-budget=8000 \
    --dump-dom "file://$HERE/fixture-standalone.html" 2>/dev/null > "$HERE/.dump.html"
  OUT=$(python3 - "$HERE/.dump.html" <<'PY'
import re, sys, html
d = open(sys.argv[1], encoding='utf-8').read()
m = re.search(r'<pre id="out">(.*?)</pre>', d, re.S)
print(html.unescape(m.group(1)) if m else 'ERROR: fixture produced no output')
PY
)
  echo "$OUT"
  echo "$OUT" | grep -q "FAIL: 0" || FAILED=1
  rm -f "$HERE/.dump.html"
fi

echo
if [ "$FAILED" -eq 0 ]; then echo "ALL SUITES PASSED"; else echo "SUITE FAILURES — see above"; fi
exit "$FAILED"
