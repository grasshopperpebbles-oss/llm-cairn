#!/bin/sh
# Scans git-tracked files for private references before a public release.
# Usage: sh scripts/leak-check.sh   (exit 0 clean, 1 with file:line: pattern lines,
# 2 if grep or git failed, so a broken scan never reports clean)
# Generic patterns only. Extra patterns: LEAK_CHECK_EXTRA=<file> (see below).
# Allowlist: scripts/leak-allow.txt, one "path:pattern:fixed-substring" per line,
# each preceded by a "# reason" comment. It exempts only lines in that exact file
# that match that pattern AND contain that literal substring.
# EXCLUDED FROM SCANNING by exact path: this script and the allowlist file, since
# they necessarily contain every pattern.
set -u
cd "$(dirname "$0")/.." || exit 2

ALLOW=scripts/leak-allow.txt
TMP=$(mktemp) || exit 2
LIST=$(mktemp) || exit 2
trap 'rm -f "$TMP" "$LIST"' EXIT HUP INT TERM

git ls-files -z | tr '\0' '\n' | grep -v -x -e scripts/leak-check.sh -e scripts/leak-allow.txt | tr '\n' '\0' > "$LIST"
[ $? -le 1 ] || exit 2

# Each line: flags~name~regex. Flag "i" = case-insensitive, "-" = case-sensitive.
# The name is what appears in output and in the allowlist. Word boundaries are
# written as portable character classes because \b is not POSIX ERE.
PATTERNS='-~/Users/~/Users/
-~/Volumes/~/Volumes/
-~LLM_ENGINE_~LLM_ENGINE_
-~sk-[A-Za-z0-9]{20,}~sk-[A-Za-z0-9]{20,}
-~xai-[A-Za-z0-9]{20,}~xai-[A-Za-z0-9]{20,}
-~AIza[0-9A-Za-z_-]{30,}~AIza[0-9A-Za-z_-]{30,}
i~host\.docker\.internal~host[.]docker[.]internal
i~\.local\b~[A-Za-z0-9][.]local([^A-Za-z0-9_/.]|$)
i~email~[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+[.][A-Za-z]{2,}'

printf '%s\n' "$PATTERNS" > "$TMP.pat"
# Optional extra patterns kept outside this repo: LEAK_CHECK_EXTRA names a file,
# one case-insensitive ERE per line, '#' comments and blank lines ignored.
# Set but unreadable is an error, so a typo never silently skips the scan.
if [ -n "${LEAK_CHECK_EXTRA:-}" ]; then
  if [ ! -r "$LEAK_CHECK_EXTRA" ] || [ ! -f "$LEAK_CHECK_EXTRA" ]; then
    echo "leak-check: LEAK_CHECK_EXTRA is set but not a readable file: $LEAK_CHECK_EXTRA" >&2
    rm -f "$TMP.pat"
    exit 2
  fi
  while IFS= read -r extra || [ -n "$extra" ]; do
    case "$extra" in ''|'#'*) continue ;; esac
    printf 'i~%s~%s\n' "$extra" "$extra" >> "$TMP.pat"
  done < "$LEAK_CHECK_EXTRA"
fi
: > "$TMP"
while IFS='~' read -r flag name regex; do
  opts="-HnIE"
  [ "$flag" = "i" ] && opts="-HnIiE"
  xargs -0 sh -c 'grep "$@"; r=$?; [ "$r" -le 1 ] || exit "$r"' _ $opts -e "$regex" < "$LIST" > "$TMP.out"
  if [ $? -ne 0 ]; then
    echo "leak-check: scan error on pattern $name" >&2
    rm -f "$TMP.pat" "$TMP.out"
    exit 2
  fi
  while IFS= read -r hit; do
    file=${hit%%:*}
    rest=${hit#*:}
    line=${rest%%:*}
    text=${rest#*:}
    if [ "$name" = 'host\.docker\.internal' ]; then
      case "$file" in
        compose.example.yml|*/compose.example.yml|README.md|*/README.md|docs/*) continue ;;
      esac
    fi
    allowed=0
    if [ -f "$ALLOW" ]; then
      while IFS= read -r entry; do
        case "$entry" in ''|'#'*) continue ;; esac
        afile=${entry%%:*}; arest=${entry#*:}
        apat=${arest%%:*}; asub=${arest#*:}
        [ "$afile" = "$file" ] && [ "$apat" = "$name" ] || continue
        [ -n "$asub" ] || continue
        case "$text" in *"$asub"*) allowed=1; break ;; esac
      done < "$ALLOW"
    fi
    [ "$allowed" = 1 ] || printf '%s:%s: %s\n' "$file" "$line" "$name" >> "$TMP"
  done < "$TMP.out"
done < "$TMP.pat"
rm -f "$TMP.pat" "$TMP.out"

if [ -s "$TMP" ]; then
  cat "$TMP"
  echo "leak-check: FAILED" >&2
  exit 1
fi
echo "leak-check: clean"
