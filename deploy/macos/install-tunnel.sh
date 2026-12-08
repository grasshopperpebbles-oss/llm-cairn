#!/usr/bin/env bash
# macOS: keep an SSH tunnel open as a launchd login job: 127.0.0.1:<local-port> here reaches 127.0.0.1:<remote-port>
# on another machine. Two uses:
#   - reach llm-cairn on another machine (pair with LLM_CAIRN_UPSTREAM_URL=http://127.0.0.1:<local-port>);
#   - let llm-cairn run as a launchd job reach a model server on another machine. macOS Local Network privacy blocks
#     a background node from reaching other machines on the LAN (EHOSTUNREACH) and gives command-line tools no switch
#     for it; /usr/bin/ssh is not blocked, so point the kind's baseUrl at the tunnel's 127.0.0.1 port instead.
# Usage: install-tunnel.sh --label <launchd label> --user <ssh user> --host <remote host> --key <private key file>
#          --local-port <n> --remote-port <n> [--ssh-alias <name>] [--check-path <path>]
#   --ssh-alias   Host entry added to ~/.ssh/config (default: the label's last part)
#   --check-path  HTTP path that must answer through the tunnel (default /health; use /v1/models for a model server)
set -euo pipefail

USAGE="usage: install-tunnel.sh --label <label> --user <ssh user> --host <host> --key <key file> --local-port <n> --remote-port <n> [--ssh-alias <name>] [--check-path <path>]"
LABEL="" SSH_USER="" REMOTE_HOST="" KEY="" LPORT="" RPORT="" ALIAS="" CHECK="/health"
while [ $# -gt 0 ]; do
  case "$1" in
    --label) LABEL="${2:?$USAGE}"; shift 2 ;;
    --user) SSH_USER="${2:?$USAGE}"; shift 2 ;;
    --host) REMOTE_HOST="${2:?$USAGE}"; shift 2 ;;
    --key) KEY="${2:?$USAGE}"; shift 2 ;;
    --local-port) LPORT="${2:?$USAGE}"; shift 2 ;;
    --remote-port) RPORT="${2:?$USAGE}"; shift 2 ;;
    --ssh-alias) ALIAS="${2:?$USAGE}"; shift 2 ;;
    --check-path) CHECK="${2:?$USAGE}"; shift 2 ;;
    *) echo "$USAGE" >&2; exit 1 ;;
  esac
done
for v in "$LABEL" "$SSH_USER" "$REMOTE_HOST" "$KEY" "$LPORT" "$RPORT"; do [ -n "$v" ] || { echo "$USAGE" >&2; exit 1; }; done
ALIAS="${ALIAS:-${LABEL##*.}}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/${LABEL##*.}.log"
SSHCFG="$HOME/.ssh/config"

if lsof -nP -iTCP:"$LPORT" -sTCP:LISTEN >/dev/null 2>&1 \
   && ! launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  echo "Refusing: something already listens on port $LPORT." >&2
  exit 1
fi
[ -f "$KEY" ] || { echo "Refusing: $KEY is missing (ssh-keygen -t ed25519 -N '' -f $KEY, then add $KEY.pub to the remote authorized_keys)." >&2; exit 1; }
if ! ssh-keygen -F "$REMOTE_HOST" >/dev/null 2>&1; then
  echo "Refusing: the SSH host key for $REMOTE_HOST is not in ~/.ssh/known_hosts, and the tunnel cannot ask." >&2
  echo "Run this once, by hand, answer yes, then run this script again:" >&2
  echo "  ssh -i $KEY -o IdentitiesOnly=yes $SSH_USER@$REMOTE_HOST true" >&2
  exit 1
fi

mkdir -p "$HOME/.ssh" "$HOME/Library/Logs" "$HOME/Library/LaunchAgents"
touch "$SSHCFG"; chmod 600 "$SSHCFG"
if ! grep -Eq "^Host[[:space:]]+$ALIAS([[:space:]]|\$)" "$SSHCFG"; then
  cat >> "$SSHCFG" <<EOC

Host $ALIAS
  HostName $REMOTE_HOST
  User $SSH_USER
  IdentityFile $KEY
  IdentitiesOnly yes
EOC
fi

sed -e "s|__LABEL__|$LABEL|g" \
    -e "s|__FORWARD__|127.0.0.1:$LPORT:127.0.0.1:$RPORT|g" \
    -e "s|__ALIAS__|$ALIAS|g" \
    -e "s|__LOG__|$LOG|g" \
    "$HERE/tunnel.plist.template" > "$PLIST"
plutil -lint "$PLIST" >/dev/null

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
for _ in $(seq 1 20); do launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
for try in 1 2 3 4 5; do
  launchctl bootstrap "gui/$(id -u)" "$PLIST" && break
  [ "$try" = 5 ] && { echo "launchctl bootstrap failed" >&2; exit 1; }
  sleep 2
done

echo "Waiting for the tunnel on 127.0.0.1:$LPORT ..."
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$LPORT$CHECK" >/dev/null 2>&1; then
    echo "Tunnel is up; $CHECK answers."
    exit 0
  fi
  sleep 2
done
echo "No answer through the tunnel. See $LOG" >&2
exit 1
