#!/usr/bin/env bash
set -euo pipefail

# Resolve symlink so this works when symlinked onto ~/Desktop
SOURCE="${BASH_SOURCE[0]}"
while [[ -L "$SOURCE" ]]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  [[ "$SOURCE" != /* ]] && SOURCE="$DIR/$SOURCE"
done
SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"

clear
"$SCRIPT_DIR/cmux-remote.sh" start
echo ""
read -r -n 1 -p "Press any key to close this window (bridge keeps running in background)..."
echo ""
