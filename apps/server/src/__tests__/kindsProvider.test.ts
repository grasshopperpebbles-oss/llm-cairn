import { describe, it, expect, vi } from "vitest";
import { OrchestratorError, Orchestrator } from "@grasshopperpebbles/llm-cairn";
import { runKind } from "../lib/kinds/runKind.js";
import type { KindsConfig, ProviderTarget } from "../lib/kinds/config.js";
import { buildOrchestrator, type BuildOrchestratorArgs } from "../lib/buildOrchestrator.js";

const prov = (provider: ProviderTarget["provider"]): ProviderTarget => ({ type: "provider", provider, model: "m-1", timeoutMs: 5000 });
const runCli = vi.fn(async () => { throw new Error("CLI must not run"); });

function fakeProvider(name: string, calls: string[], fail?: Error) {
  return { name, generate: vi.fn(async (r: any) => { calls.push(`${name}:${r.model}:${r.timeoutMs}`); if (fail) throw fail; return { text: "ok", model: "m-1", usage: { inputTokens: 1, outputTokens: 1 } }; }) };
}
const withFakes = (calls: string[], fail?: Error) => (args: BuildOrchestratorArgs) =>
  new Orchestrator({ providers: { anthropic: fakeProvider("anthropic", calls, fail), gemini: fakeProvider("gemini", calls, fail), openai: fakeProvider("openai", calls, fail) } as any, defaultTimeoutMs: args.defaultTimeoutMs });

const run = (provider: ProviderTarget["provider"], impl?: any) =>
  runKind("heavy", { user: "go" }, { kinds: { light: prov(provider), heavy: prov(provider) } as KindsConfig, selfMode: false, blockPaid: false, runCli, envKeys: {}, defaultTimeoutMs: 5000, buildOrchestratorImpl: impl } as any);

describe("provider kind targets", () => {
  it.each([["anthropic"], ["gemini"], ["openai"]] as const)("%s runs only that provider with the target model", async (p) => {
    const calls: string[] = [];
    const r = await run(p, withFakes(calls));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(new RegExp(`^${p}:m-1:`));
    expect(r).toMatchObject({ text: "ok", providerUsed: p, kind: "heavy", attemptCount: 1, fallbackOccurred: false });
    expect(runCli).not.toHaveBeenCalled();
  });

  it("missing env key is 503 PROVIDER_NOT_CONFIGURED", async () => {
    await expect(run("anthropic", buildOrchestrator)).rejects.toMatchObject({ status: 503, code: "PROVIDER_NOT_CONFIGURED" });
  });

  it("a provider failure is mapped with the route's status table and tries nobody else", async () => {
    const calls: string[] = [];
    await expect(run("gemini", withFakes(calls, new Error("kaboom")))).rejects.toMatchObject({ status: 502 });
    expect(calls).toEqual(["gemini:m-1:5000"]);
  });

  it("orchestrator TIMEOUT is 504 TARGET_TIMEOUT", async () => {
    const impl = () => ({ complete: async () => { throw new OrchestratorError("slow", "TIMEOUT"); } });
    await expect(run("openai", impl)).rejects.toMatchObject({ status: 504, code: "TARGET_TIMEOUT" });
  });
});

describe("provider kind targets: request shape and attempts", () => {
  const msgs = [{ role: "user" as const, content: "first ask" }, { role: "assistant" as const, content: "first answer" }, { role: "user" as const, content: "second ask" }];
  const runReq = (provider: ProviderTarget["provider"], req: object, impl: any) =>
    runKind("heavy", req as any, { kinds: { light: prov(provider), heavy: prov(provider) } as KindsConfig, selfMode: false, blockPaid: false, runCli, envKeys: {}, defaultTimeoutMs: 5000, buildOrchestratorImpl: impl } as any);

  it.each([["gemini"], ["openai"], ["anthropic"]] as const)("%s receives a text messages request as the flattened prompt in user", async (p) => {
    const seen: any[] = [];
    const impl = (args: BuildOrchestratorArgs) => new Orchestrator({
      providers: { [p]: { name: p, generate: vi.fn(async (r: any) => { seen.push(r); return { text: "ok", model: "m-1" }; }) } } as any,
      defaultTimeoutMs: args.defaultTimeoutMs,
    });
    await runReq(p, { messages: msgs }, impl);
    expect(seen).toHaveLength(1);
    expect(seen[0].user).toBe("User: first ask\n\nAssistant: first answer\n\nUser: second ask");
  });

  it("reports the orchestrator's real attemptCount (a JSON retry is two paid calls)", async () => {
    let n = 0;
    const impl = (args: BuildOrchestratorArgs) => new Orchestrator({
      providers: { gemini: { name: "gemini", generate: vi.fn(async () => ({ text: n++ === 0 ? "not json" : '{"a":1}', model: "m-1" })) } } as any,
      defaultTimeoutMs: args.defaultTimeoutMs,
    });
    const r = await runReq("gemini", { user: "go", jsonSchema: { type: "object" } }, impl);
    expect(n).toBe(2);
    expect(r.attemptCount).toBe(2);
  });
});
