#!/usr/bin/env bash
# macOS: install llm-cairn at a release tag and (re)start it as a launchd login job of the current user.
# A login job (not a boot-time daemon) so CLI providers such as `claude` can read their sign-in from the user's keychain.
# Usage: install-service.sh [--env <file>] [--label <launchd label>] [--kinds <file>] [--repo-dir <dir>] <tag>
#   --env       settings file passed to the server (default ~/.config/llm-cairn/llm-cairn.env; see env.example)
#   --label     launchd label (default com.grasshopperpebbles.llm-cairn); the log is ~/Library/Logs/<last part>.log
#   --kinds     kinds file copied to ~/.config/llm-cairn/kinds.json (default: keep the one already there)
#   --repo-dir  where the tagged checkout is built (default ~/llm-cairn)
# The port comes from PORT in the settings file (default 3002). Re-run with a new tag to update.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
CONF="$HOME/.config/llm-cairn"
ENVF="$CONF/llm-cairn.env"
LABEL="com.grasshopperpebbles.llm-cairn"
KINDS=""
REPO="$HOME/llm-cairn"
USAGE="usage: install-service.sh [--env <file>] [--label <launchd label>] [--kinds <file>] [--repo-dir <dir>] <tag>"
TAG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --env) ENVF="${2:?$USAGE}"; shift 2 ;;
    --label) LABEL="${2:?$USAGE}"; shift 2 ;;
    --kinds) KINDS="${2:?$USAGE}"; shift 2 ;;
    --repo-dir) REPO="${2:?$USAGE}"; shift 2 ;;
    -*) echo "$USAGE" >&2; exit 1 ;;
    *) TAG="$1"; shift ;;
  esac
done
[ -n "$TAG" ] || { echo "$USAGE" >&2; exit 1; }
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/${LABEL##*.}.log"

[ -f "$ENVF" ] || { echo "Missing $ENVF. Copy $HERE/env.example there and fill it." >&2; exit 1; }
for k in ANTHROPIC_API_KEY OPENAI_API_KEY GOOGLE_API_KEY XAI_API_KEY OPENAI_COMPATIBLE_API_KEY CODEX_API_KEY CURSOR_API_KEY; do
  if grep -Eq "^[[:space:]]*(export[[:space:]]+)?$k=[^[:space:]#]" "$ENVF"; then
    echo "Refusing: $ENVF sets $k. These scripts run the self mode only; remove it." >&2
    exit 1
  fi
done
chmod 600 "$ENVF"
PORT="$(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?PORT=([0-9]+).*/\2/p' "$ENVF" | tail -n1)"
PORT="${PORT:-3002}"
if [ -z "$KINDS" ] && [ ! -f "$CONF/kinds.json" ]; then
  echo "No kinds file: pass --kinds <file> (it is copied to $CONF/kinds.json)." >&2
  exit 1
fi
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# Refuse when something other than this job already listens on the port.
LISTEN_PID="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -n1 || true)"
if [ -n "$LISTEN_PID" ]; then
  OWN_PID="$(launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | awk '/^[[:space:]]*pid = /{print $3; exit}' || true)"
  if [ "$LISTEN_PID" != "$OWN_PID" ]; then
    echo "Refusing: process $LISTEN_PID (not the $LABEL job) already listens on port $PORT. Stop it first." >&2
    exit 1
  fi
fi

command -v node >/dev/null || { echo "node not found on PATH" >&2; exit 1; }
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || { echo "Refusing: $(command -v node) is Node $(node -v); llm-cairn needs Node 22 or newer. Put it first on PATH." >&2; exit 1; }
command -v claude >/dev/null || { echo "claude not found on PATH" >&2; exit 1; }
command -v corepack >/dev/null || { echo "corepack not found on PATH" >&2; exit 1; }

if [ ! -d "$REPO/.git" ]; then
  git clone https://github.com/grasshopperpebbles-oss/llm-cairn.git "$REPO"
fi
cd "$REPO"
git fetch --tags
git checkout "$TAG"
# The build's own scripts call `pnpm`, so put a corepack pnpm shim on PATH for this run.
SHIM="$CONF/bin"
mkdir -p "$SHIM"
corepack enable --install-directory "$SHIM" pnpm
export PATH="$SHIM:$PATH"
pnpm install --frozen-lockfile
pnpm build

mkdir -p "$CONF" "$HOME/Library/Logs" "$HOME/Library/LaunchAgents"
[ -z "$KINDS" ] || cp "$KINDS" "$CONF/kinds.json"

NODE_BIN="$(command -v node)"
PATH_VALUE="$(dirname "$NODE_BIN"):$(dirname "$(command -v claude)"):$PATH"
sed -e "s|__NODE__|$NODE_BIN|g" \
    -e "s|__REPO__|$REPO|g" \
    -e "s|__HOME__|$HOME|g" \
    -e "s|__PATH__|$PATH_VALUE|g" \
    -e "s|__LABEL__|$LABEL|g" \
    -e "s|__ENV__|$ENVF|g" \
    -e "s|__LOG__|$LOG|g" \
    "$HERE/service.plist.template" > "$PLIST"
plutil -lint "$PLIST" >/dev/null

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# bootout returns before the job is gone; wait for it, then load (retry: launchd can still say "Input/output error").
for _ in $(seq 1 20); do launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
for try in 1 2 3 4 5; do
  launchctl bootstrap "gui/$(id -u)" "$PLIST" && break
  [ "$try" = 5 ] && { echo "launchctl bootstrap failed" >&2; exit 1; }
  sleep 2
done

echo "Waiting for llm-cairn on 127.0.0.1:$PORT ..."
for _ in $(seq 1 30); do
  HEALTH="$(curl -fsS "http://127.0.0.1:$PORT/health" 2>/dev/null || true)"
  if printf '%s' "$HEALTH" | grep -q '"service":"llm-cairn"' \
     && printf '%s' "$HEALTH" | grep -Eq "\"version\":[[:space:]]*\"${TAG#v}\""; then
    echo "llm-cairn $TAG is up."
    exit 0
  fi
  sleep 2
done
echo "llm-cairn did not answer in time. See $LOG" >&2
exit 1
