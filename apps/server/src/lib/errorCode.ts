/** True when `e` carries one of `codes`: on the error, its cause chain, or inside an AggregateError. */
export function hasErrorCode(e: unknown, codes: ReadonlySet<string>, depth = 0): boolean {
  if (!e || typeof e !== "object" || depth > 5) return false;
  const code = (e as { code?: unknown }).code;
  if (typeof code === "string" && codes.has(code)) return true;
  if (e instanceof AggregateError && e.errors.some((x) => hasErrorCode(x, codes, depth + 1))) return true;
  return hasErrorCode((e as { cause?: unknown }).cause, codes, depth + 1);
}
