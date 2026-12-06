import { describe, it, expect } from "vitest";
import { kindsLiveLines, selfStartupLine, selfHostsStartupLine, liveApiStartupLine } from "../lib/startupLog.js";
import type { KindsConfig } from "../lib/kinds/config.js";

const LOCAL: KindsConfig = {
  light: { type: "openai-compatible", baseUrl: "http://lm-host.local:1234/v1", model: "local-model", timeoutMs: 60000 },
  heavy: { type: "cli", cli: "claude", timeoutMs: 240000, maxConcurrency: 2 },
};

describe("startup self line", () => {
  it("without kinds: every self request runs on the local claude CLI", () => {
    expect(selfStartupLine(false)).toBe('[config] "self" key enabled for /v1/complete, /v1/stream and /v1/capabilities: loopback only, development only (answered by the local claude CLI). Set LLM_CAIRN_SELF=0 to turn it off.');
  });
  it("with kinds: only requests without a kind run on the claude CLI", () => {
    expect(selfStartupLine(true)).toBe('[config] "self" key enabled for /v1/complete, /v1/stream and /v1/capabilities: loopback only, development only. Requests without a kind are answered by the local claude CLI; kind requests go to the target the kinds file maps them to. Set LLM_CAIRN_SELF=0 to turn it off.');
  });
});

describe("startup self hosts line", () => {
  it("names the extra Host names and says the socket must still be loopback", () => {
    expect(selfHostsStartupLine(["host.containers.test"])).toBe('[config] "self" also accepted with Host host.containers.test (LLM_CAIRN_SELF_HOSTS); the connection must still come from loopback.');
  });
  it("is empty when no extra names are set", () => {
    expect(selfHostsStartupLine([])).toBeUndefined();
  });
});

describe("startup kinds live-API lines", () => {
  it("the local example logs nothing", () => {
    expect(kindsLiveLines(LOCAL, false)).toEqual([]);
    expect(kindsLiveLines(LOCAL, true)).toEqual([]);
  });

  it("a hosted openai-compatible target is a WARNING naming the kind and host when live is off", () => {
    const k: KindsConfig = { ...LOCAL, light: { type: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "m", timeoutMs: 1000 } };
    expect(kindsLiveLines(k, false)).toEqual([
      { level: "warn", line: "[config] WARNING: kinds file maps light to openai-compatible at openrouter.ai, which counts as paid (its host openrouter.ai is not local); LLM_CAIRN_BLOCK_LIVE_API=1 is set, so those requests will be refused." },
    ]);
    expect(kindsLiveLines(k, true)).toEqual([{ level: "info", line: "[config] LIVE: light jobs go to openai-compatible at openrouter.ai, which counts as paid (its host openrouter.ai is not local)." }]);
  });

  it("an apiKey on a local host is a WARNING too", () => {
    const k: KindsConfig = { ...LOCAL, heavy: { type: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "m", apiKey: "sk-x", timeoutMs: 1000 } };
    const lines = kindsLiveLines(k, false);
    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe("warn");
    expect(lines[0].line).toContain("maps heavy to openai-compatible at localhost");
    expect(lines[0].line).toContain("it has an apiKey");
    expect(lines[0].line).not.toContain("sk-x");
  });

  it("provider targets keep their existing lines", () => {
    const k: KindsConfig = { light: LOCAL.light, heavy: { type: "provider", provider: "anthropic", model: "claude-x", timeoutMs: 1000 } };
    expect(kindsLiveLines(k, false)).toEqual([{ level: "warn", line: "[config] WARNING: kinds file maps heavy to a paid provider but LLM_CAIRN_BLOCK_LIVE_API=1 is set; those requests will be refused." }]);
    expect(kindsLiveLines(k, true)).toEqual([{ level: "info", line: "[config] LIVE: heavy jobs go to paid anthropic claude-x." }]);
  });
});

describe("startup live-API line", () => {
  it("default (guard off): says live provider APIs are allowed and names the flag that blocks them", () => {
    const line = liveApiStartupLine(true, false);
    expect(line).toContain("allowed");
    expect(line).toContain("LLM_CAIRN_BLOCK_LIVE_API=1");
    expect(line).not.toContain("ALLOW_LIVE_API");
  });
  it("guard on, no cloud keys: router uses the local runtime", () => {
    expect(liveApiStartupLine(false, false)).toBe("[config] Live provider API use is blocked (LLM_CAIRN_BLOCK_LIVE_API=1). Router requests use the configured local runtime.");
  });
  it("guard on, paid OPENAI_COMPATIBLE endpoint: names the case", () => {
    expect(liveApiStartupLine(false, false, "it has an apiKey")).toBe("[config] Live provider API use is blocked (LLM_CAIRN_BLOCK_LIVE_API=1). The OPENAI_COMPATIBLE_* endpoint counts as paid (it has an apiKey), so router stays off until the flag is removed.");
  });
  it("guard on, cloud keys set: router stays off until the flag is removed", () => {
    expect(liveApiStartupLine(false, true)).toBe("[config] Live provider API use is blocked (LLM_CAIRN_BLOCK_LIVE_API=1). Cloud keys are set, so router stays off until the flag is removed.");
  });
});
