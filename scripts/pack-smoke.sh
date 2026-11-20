#!/usr/bin/env bash
# Pack smoke for the published llm-cairn server: packs every workspace package, installs
# the tarballs into an empty scratch dir with one `npm i` (so local tarballs satisfy the
# cross-package deps with no registry), then runs the `llm-cairn` bin and probes it.
# Runs entirely outside the repo. Never publishes.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# shellcheck disable=SC2207
PNPM_CMD=($("$ROOT/scripts/resolve-pnpm.sh"))

SCRATCH_BASE="${SMOKE_TMPDIR:-${TMPDIR:-/tmp}}"
SCRATCH="$(mktemp -d "${SCRATCH_BASE%/}/cairn-smoke-XXXXXX")"
SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null || true; fi
  rm -rf "$SCRATCH"
}
trap cleanup EXIT

PORT="${SMOKE_PORT:-3998}"
KEY="smoke-test-$(date +%s)-$$-$(printf "%032d" 0)"

echo "== build =="
# Serial: the library packages form a dependency cycle (see packaging-gate.sh).
"${PNPM_CMD[@]}" -r --workspace-concurrency=1 build

echo "== pack =="
mkdir -p "$SCRATCH/cairn-pack"
# pnpm 9 has no recursive pack; pack engine, then providers, then the server.
# shellcheck disable=SC2207
PACK_DIRS=($(node "$ROOT/scripts/workspace-packages.mjs" --all | sed 's#^#packages/#'))
PACK_DIRS+=(apps/server)
for d in "${PACK_DIRS[@]}"; do
  "${PNPM_CMD[@]}" --dir "$d" pack --pack-destination "$SCRATCH/cairn-pack" >/dev/null
done
TARBALLS=("$SCRATCH"/cairn-pack/*.tgz)
echo "packed ${#TARBALLS[@]} tarballs"
[ ${#TARBALLS[@]} -eq 9 ] || { echo "expected 9 tarballs (8 libraries + server)" >&2; exit 1; }

echo "== server tarball package.json =="
SERVER_TGZ="$(ls "$SCRATCH"/cairn-pack/grasshopperpebbles-llm-cairn-server-[0-9]*.tgz)"
mkdir "$SCRATCH/inspect"
tar -xzf "$SERVER_TGZ" -C "$SCRATCH/inspect"
if grep -q 'workspace:' "$SCRATCH/inspect/package/package.json"; then
  echo "server tarball still contains workspace: specifiers" >&2; exit 1
fi
grep -q '"llm-cairn": "dist/cli.js"' "$SCRATCH/inspect/package/package.json" \
  || { echo "bin missing from packed package.json" >&2; exit 1; }
tar -tzf "$SERVER_TGZ" | grep -q '__tests__' && { echo "tests shipped in tarball" >&2; exit 1; }
sed -n '/"dependencies"/,/}/p' "$SCRATCH/inspect/package/package.json"

echo "== install =="
mkdir "$SCRATCH/consumer"
(cd "$SCRATCH/consumer" && npm init -y >/dev/null && npm i --ignore-scripts --no-audit --no-fund "${TARBALLS[@]}")

echo "== run llm-cairn =="
cd "$SCRATCH/consumer"
LLM_CAIRN_API_KEYS="$KEY" PORT="$PORT" npx llm-cairn >"$SCRATCH/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
  curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1 && break
  sleep 0.2
done
HEALTH="$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/health")"
echo "GET /health -> $HEALTH"
[ "$HEALTH" = "200" ] || { cat "$SCRATCH/server.log" >&2; exit 1; }
curl -sS "http://127.0.0.1:$PORT/health"; echo

COMPLETE="$(curl -sS -m 60 -o "$SCRATCH/complete.out" -w '%{http_code}' -X POST \
  "http://127.0.0.1:$PORT/v1/complete" -H 'content-type: application/json' \
  -H 'authorization: Bearer self' \
  -d '{"mode":"mock","user":"pack smoke"}')"
echo "POST /v1/complete (key self, loopback) -> $COMPLETE"
head -c 300 "$SCRATCH/complete.out"; echo
[ "$COMPLETE" != "401" ] || { echo "self was rejected: self-on-by-default broken" >&2; exit 1; }
echo "PACK_SMOKE_OK"
