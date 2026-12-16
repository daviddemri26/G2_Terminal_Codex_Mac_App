#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
unset NODE_OPTIONS NODE_PATH PYTHONPATH PYTHONHOME DYLD_INSERT_LIBRARIES
echo "Even Terminal for Codex Mac App — guided update"
result=0
if ! /usr/bin/xcode-select -p >/dev/null 2>&1 || ! /usr/bin/python3 --version >/dev/null 2>&1; then
  echo "Install Apple's Command Line Tools and open this updater again."
  result=1
else
  if [[ $# -eq 0 ]]; then set -- --apply; fi
  /usr/bin/python3 -IB "$ROOT/scripts/guided-update.py" "$@" || result=$?
fi
if [[ -t 0 ]]; then read -r -p "Press Return to close this window. " _ || true; fi
exit "$result"
