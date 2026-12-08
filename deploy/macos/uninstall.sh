#!/usr/bin/env bash
# macOS: stop a launchd job installed by install-service.sh or install-tunnel.sh and remove its plist.
# Usage: uninstall.sh <launchd label>
set -euo pipefail
LABEL="${1:?usage: uninstall.sh <launchd label>}"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "Removed $LABEL."
