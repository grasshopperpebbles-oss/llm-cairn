import { hostOf, kindNames, openAICompatiblePaidReason, type KindsConfig, type OpenAICompatibleTarget } from "./kinds/config.js";

/** The startup line printed while the "self" key is on (LLM_CAIRN_SELF, default on). With kinds loaded, only requests without a kind go to the claude CLI. */
export function selfStartupLine(kindsLoaded: boolean): string {
  return kindsLoaded
    ? '[config] "self" key enabled for /v1/complete, /v1/stream and /v1/capabilities: loopback only, development only. Requests without a kind are answered by the local claude CLI; kind requests go to the target the kinds file maps them to. Set LLM_CAIRN_SELF=0 to turn it off.'
    : '[config] "self" key enabled for /v1/complete, /v1/stream and /v1/capabilities: loopback only, development only (answered by the local claude CLI). Set LLM_CAIRN_SELF=0 to turn it off.';
}

/** The line printed when LLM_CAIRN_SELF_HOSTS adds Host names to the "self" check; undefined when it adds none. */
export function selfHostsStartupLine(selfHosts: string[]): string | undefined {
  if (selfHosts.length === 0) return undefined;
  return `[config] "self" also accepted with Host ${selfHosts.join(", ")} (LLM_CAIRN_SELF_HOSTS); the connection must still come from loopback.`;
}

export interface StartupLine { level: "info" | "warn"; line: string }

/** One line per kind whose target is paid: LIVE when the guard is off (the default), a WARNING (requests will be refused) when LLM_CAIRN_BLOCK_LIVE_API=1. */
export function kindsLiveLines(kinds: KindsConfig, allowLive: boolean): StartupLine[] {
  const lines: StartupLine[] = [];
  for (const kind of kindNames(kinds)) {
    const t = kinds[kind]!;
    if (t.type === "provider") {
      lines.push(allowLive
        ? { level: "info", line: `[config] LIVE: ${kind} jobs go to paid ${t.provider} ${t.model}.` }
        : { level: "warn", line: `[config] WARNING: kinds file maps ${kind} to a paid provider but LLM_CAIRN_BLOCK_LIVE_API=1 is set; those requests will be refused.` });
    } else if (t.type === "openai-compatible") {
      const reason = openAICompatiblePaidReason(t);
      if (!reason) continue;
      const host = hostOf(t.baseUrl) ?? t.baseUrl;
      lines.push(allowLive
        ? { level: "info", line: `[config] LIVE: ${kind} jobs go to openai-compatible at ${host}, which counts as paid (${reason}).` }
        : { level: "warn", line: `[config] WARNING: kinds file maps ${kind} to openai-compatible at ${host}, which counts as paid (${reason}); LLM_CAIRN_BLOCK_LIVE_API=1 is set, so those requests will be refused.` });
    }
  }
  return lines;
}

/** Why the env OPENAI_COMPATIBLE_* endpoint counts as paid (same rule as kinds), or undefined when it is unset, local and keyless. */
export function envCompatiblePaidReason(c: { baseUrl?: string; model?: string; apiKey?: string }): string | undefined {
  if (!c.baseUrl || !c.model) return undefined; // the provider is only registered with both
  return openAICompatiblePaidReason({ type: "openai-compatible", baseUrl: c.baseUrl, model: c.model, apiKey: c.apiKey } as OpenAICompatibleTarget);
}

/** The startup line for the live-API guard. The guard is off by default; LLM_CAIRN_BLOCK_LIVE_API=1 turns it on. */
export function liveApiStartupLine(allowLive: boolean, cloudKeysConfigured: boolean, paidCompatibleReason?: string): string {
  if (allowLive) return "[config] Live provider API use is allowed. Set LLM_CAIRN_BLOCK_LIVE_API=1 to block it.";
  if (paidCompatibleReason) {
    return `[config] Live provider API use is blocked (LLM_CAIRN_BLOCK_LIVE_API=1). The OPENAI_COMPATIBLE_* endpoint counts as paid (${paidCompatibleReason}), so router stays off until the flag is removed.`;
  }
  return cloudKeysConfigured
    ? "[config] Live provider API use is blocked (LLM_CAIRN_BLOCK_LIVE_API=1). Cloud keys are set, so router stays off until the flag is removed."
    : "[config] Live provider API use is blocked (LLM_CAIRN_BLOCK_LIVE_API=1). Router requests use the configured local runtime.";
}
