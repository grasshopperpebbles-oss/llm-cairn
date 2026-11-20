#!/usr/bin/env bash
# Print the argv that runs pnpm on this machine, or fail saying how to get one.
#
# Resolves pnpm from the environment instead of a fixed path: the packaging gate needs
# "some pnpm", wherever it is installed.
#
# Contract: one line on stdout, the command to run (possibly "<node> <pnpm.cjs>"), and
# exit 0. On failure, nothing on stdout, an actionable message on stderr, and exit 1.
# Callers depend on stdout staying empty when this fails. A version that does not match
# the declared packageManager is a warning on stderr, not a failure — see below.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# The version the workspace declares, quoted back in the messages so the fix is in the
# error rather than in someone's memory. Read loosely on purpose: this must not depend
# on a JSON parser being installed to report that a tool is missing.
DECLARED="$(sed -n 's/.*"packageManager"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
  "$ROOT/package.json" 2>/dev/null | head -1)"
DECLARED="${DECLARED:-pnpm}"
DECLARED_VERSION="${DECLARED#pnpm@}"

RESOLVED=()
# Set when the resolution method already guarantees the declared version, so there is
# nothing to compare and nothing to warn about.
EXACT_BY_CONSTRUCTION=0

if [[ -n "${PNPM_BIN:-}" ]]; then
  # 1. An explicit override always wins, so a machine with an unusual layout has a way
  #    in that does not involve editing this file.
  RESOLVED=("$PNPM_BIN")
elif PNPM_ON_PATH="$(command -v pnpm 2>/dev/null)"; then
  # 2. A pnpm on PATH is what the operator installed and what they will debug with.
  RESOLVED=("$PNPM_ON_PATH")
else
  NODE_BIN="$(command -v node 2>/dev/null || true)"

  if [[ -n "$NODE_BIN" ]] && COREPACK="$(command -v corepack 2>/dev/null)"; then
    # 3. corepack ships with node and runs the version package.json declares, so it is
    #    the closest thing to a right answer — but only when node is here to run what it
    #    fetches. Asking it for --version would make it download first, so don't.
    RESOLVED=("$COREPACK" pnpm)
    EXACT_BY_CONSTRUCTION=1
  elif [[ -n "$NODE_BIN" ]]; then
    # 4. A pnpm.cjs sitting in a node_modules tree. Candidates are derived from HOME and
    #    from the resolved node's own prefix rather than hardcoded, so this searches
    #    where this machine installs things.
    NODE_PREFIX="$(cd "$(dirname "$NODE_BIN")/.." && pwd)"
    for candidate in \
      "${HOME}/.local/lib/node_modules/pnpm/bin/pnpm.cjs" \
      "${NODE_PREFIX}/lib/node_modules/pnpm/bin/pnpm.cjs"; do
      if [[ -f "$candidate" ]]; then
        RESOLVED=("$NODE_BIN" "$candidate")
        break
      fi
    done
  fi
fi

if [[ ${#RESOLVED[@]} -eq 0 ]]; then
  cat >&2 <<MSG
No pnpm found. This workspace declares ${DECLARED}.

Looked at, in order:
  \$PNPM_BIN                                        (unset)
  pnpm on PATH                                      (absent)
  corepack on PATH                                  (absent, or no node to run it)
  \${HOME}/.local/lib/node_modules/pnpm/bin/pnpm.cjs (absent)
  <node prefix>/lib/node_modules/pnpm/bin/pnpm.cjs  (absent)

Any of these fixes it:
  corepack enable && corepack prepare ${DECLARED} --activate
  npm install -g ${DECLARED}
  PNPM_BIN=/path/to/pnpm  (if it is installed somewhere unusual)
MSG
  exit 1
fi

# A pnpm that is not the declared one will usually work and occasionally will not — it
# can write a lockfile the declared version rejects. Packing with it silently is the
# failure mode worth avoiding, so say it and carry on. Refusing would strand anyone
# whose package manager is merely newer.
if [[ $EXACT_BY_CONSTRUCTION -eq 0 && -n "$DECLARED_VERSION" && "$DECLARED_VERSION" != "$DECLARED" ]]; then
  # Probe from ROOT: corepack's shim answers --version from the workspace it is run in,
  # so asking from the caller's directory describes the caller, not this build.
  FOUND_VERSION="$(cd "$ROOT" && "${RESOLVED[@]}" --version 2>/dev/null | tail -1 | tr -d '[:space:]')" || true
  if [[ -n "$FOUND_VERSION" && "$FOUND_VERSION" != "$DECLARED_VERSION" ]]; then
    cat >&2 <<MSG
warning: using pnpm ${FOUND_VERSION}; this workspace declares ${DECLARED_VERSION}.
  ${RESOLVED[*]}
  To match: corepack enable && corepack prepare ${DECLARED} --activate
MSG
  fi
fi

echo "${RESOLVED[*]}"
