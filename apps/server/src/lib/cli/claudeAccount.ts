/** Why the claude CLI cannot answer for reasons that are the account's, not the request's. */
export type AccountReason = "signed_out" | "usage_limit";

const SIGNED_OUT = [/please run \/login/i, /invalid api key/i, /oauth (access )?token (has )?(been )?(expired|revoked)/i, /failed to authenticate/i, /authentication[_ ]error/i, /credentials? (have |has )?expired/i];
// Only the CLI's own account messages: a bare "limit reached" is also how context, output and turn limits read.
const USAGE_LIMIT = [/usage limit reached/i, /reached your usage limit/i, /hit your (usage )?limit/i, /\b(5-hour|weekly|opus|session) limit reached/i, /out of (extra )?usage/i];

/** Reads text the claude CLI printed on failure. Returns null when it is an ordinary error. */
export function classifyClaudeAccountFailure(text: string): AccountReason | null {
  if (USAGE_LIMIT.some((re) => re.test(text))) return "usage_limit";
  if (SIGNED_OUT.some((re) => re.test(text))) return "signed_out";
  return null;
}

/** The claude CLI is signed out or at its usage limit; the caller should wait, not retry at once. */
export class ClaudeAccountError extends Error {
  constructor(public reason: AccountReason, detail = "") {
    super(`The claude CLI is ${reason === "signed_out" ? "signed out" : "at its usage limit"}${detail ? `: ${detail.trim().slice(0, 200)}` : ""}`);
    this.name = "ClaudeAccountError";
  }
}
