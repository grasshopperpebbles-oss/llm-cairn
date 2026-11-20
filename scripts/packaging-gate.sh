#!/usr/bin/env bash
# Packaging merge gate: packs the engine and every provider, checks the packed manifests,
# then installs and imports them from ESM and CJS outside the workspace.
# Invoked by packages/llm-cairn/src/__tests__/packaging.test.ts as one process.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Resolve pnpm before anything else, because it is what this gate most often cannot
# find, and because a clear message about a missing tool beats a silent exit.
# resolve-pnpm.sh prints the argv to run; word-splitting it is the point.
# shellcheck disable=SC2207
PNPM_CMD=($("$ROOT/scripts/resolve-pnpm.sh"))

NODE_BIN="$(command -v node)"
NPM_BIN="$(command -v npm)"
TAR_BIN="$(command -v tar)"

# Derived from packages/llm-cairn-provider-* on disk, not hand-listed, so a new
# provider is packed and inspected with no edit here.
# shellcheck disable=SC2207
PROVIDERS=($("$NODE_BIN" "$ROOT/scripts/workspace-packages.mjs" --providers))
if [ ${#PROVIDERS[@]} -eq 0 ]; then
  echo "no provider packages discovered under packages/ -- refusing to pass a gate that checked nothing" >&2
  exit 1
fi
echo "providers under test (${#PROVIDERS[@]}): ${PROVIDERS[*]}"

echo "== build =="
# --workspace-concurrency=1 is load-bearing, not a tidiness choice. llm-cairn and
# the provider packages are a dependency CYCLE: each provider imports llm-cairn's
# types, and llm-cairn's dts build resolves each provider for its dynamic imports.
# Every tsup config sets `clean: true`, so a parallel build can delete
# llm-cairn/dist/index.d.ts while a sibling provider's DTS pass is reading it —
# TS7016, and which package loses the race varies per run. Serialised, each dist is
# complete before the next package reads it.
"${PNPM_CMD[@]}" --filter @grasshopperpebbles/llm-cairn... --workspace-concurrency=1 build

PACK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/llm-pack-XXXXXX")"
cleanup() { rm -rf "$PACK_DIR"; }
trap cleanup EXIT

echo "== pack =="
"${PNPM_CMD[@]}" --dir packages/llm-cairn pack --pack-destination "$PACK_DIR"
for p in "${PROVIDERS[@]}"; do
  "${PNPM_CMD[@]}" --dir "packages/$p" pack --pack-destination "$PACK_DIR"
done

ENGINE_TGZ="$(ls "$PACK_DIR"/grasshopperpebbles-llm-cairn-[0-9]*.tgz | head -1)"
MOCK_TGZ="$(ls "$PACK_DIR"/grasshopperpebbles-llm-cairn-provider-mock-[0-9]*.tgz | head -1)"
ANTHROPIC_TGZ="$(ls "$PACK_DIR"/grasshopperpebbles-llm-cairn-provider-anthropic-[0-9]*.tgz | head -1)"

assert_packed_ok() {
  local tgz="$1"
  local label="$2"
  local dir
  dir="$(mktemp -d "$PACK_DIR/inspect-XXXXXX")"
  "$TAR_BIN" -xzf "$tgz" -C "$dir"
  if grep -q 'workspace:' "$dir/package/package.json"; then
    echo "$label packed package.json still contains workspace:" >&2
    cat "$dir/package/package.json" >&2
    exit 1
  fi
  if grep -Eq '"browser"[[:space:]]*:' "$dir/package/package.json"; then
    echo "$label packed package.json must not expose browser" >&2
    exit 1
  fi
  node -e 'const p=require(process.argv[1]); if(!p.exports?.["."]?.import||!p.exports?.["."]?.require) process.exit(1)' \
    "$dir/package/package.json"
  echo "ok $label"
}

echo "== inspect packed package.json =="
# Every provider that was packed gets inspected, from the same derived list.
assert_packed_ok "$ENGINE_TGZ" "engine"
for p in "${PROVIDERS[@]}"; do
  assert_packed_ok "$(ls "$PACK_DIR"/grasshopperpebbles-$p-[0-9]*.tgz | head -1)" "$p"
done

echo "== consumer install (engine + mock + anthropic) =="
CONSUMER="$PACK_DIR/consumer"
mkdir -p "$CONSUMER"
cat > "$CONSUMER/package.json" <<EOF
{
  "name": "llm-cairn-packaging-consumer",
  "private": true,
  "type": "module",
  "dependencies": {
    "@grasshopperpebbles/llm-cairn": "file:${ENGINE_TGZ}",
    "@grasshopperpebbles/llm-cairn-provider-mock": "file:${MOCK_TGZ}",
    "@grasshopperpebbles/llm-cairn-provider-anthropic": "file:${ANTHROPIC_TGZ}"
  }
}
EOF

(cd "$CONSUMER" && "$NPM_BIN" install --ignore-scripts)

cat > "$CONSUMER/esm.mjs" <<'EOF'
import { createEngine } from "@grasshopperpebbles/llm-cairn";
import { AnthropicProvider } from "@grasshopperpebbles/llm-cairn-provider-anthropic";
if (typeof AnthropicProvider !== "function") {
  console.error("AnthropicProvider missing");
  process.exit(1);
}
const engine = createEngine({ keys: {} });
const result = await engine.complete({
  mode: "mock",
  user: "packaging smoke",
});
if (!result?.text) {
  console.error("missing text", result);
  process.exit(1);
}
console.log("ESM_OK", result.text.slice(0, 40));
EOF

cat > "$CONSUMER/cjs.cjs" <<'EOF'
const { createEngine } = require("@grasshopperpebbles/llm-cairn");
const { AnthropicProvider } = require("@grasshopperpebbles/llm-cairn-provider-anthropic");
if (typeof AnthropicProvider !== "function") {
  console.error("AnthropicProvider missing");
  process.exit(1);
}
(async () => {
  const engine = createEngine({ keys: {} });
  const result = await engine.complete({
    mode: "mock",
    user: "packaging smoke cjs",
  });
  if (!result?.text) {
    console.error("missing text", result);
    process.exit(1);
  }
  console.log("CJS_OK", result.text.slice(0, 40));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
EOF

echo "== ESM consumer =="
(cd "$CONSUMER" && "$NODE_BIN" esm.mjs)

echo "== CJS consumer =="
(cd "$CONSUMER" && "$NODE_BIN" cjs.cjs)

echo "PACKAGING_OK"
