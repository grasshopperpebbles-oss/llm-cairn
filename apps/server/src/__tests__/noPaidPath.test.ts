/**
 * Rule: when LLM_CAIRN_BLOCK_LIVE_API=1, no paid model API is used. This walks every combination of key,
 * kind, kind targets and live flag (plus the non-kind modes, with and without request `keys`) through the real
 * auth + guard + complete route wiring, and checks which target each request contacted.
 *
 * Nothing real is reached: the four paid provider packages and Ollama are replaced by recording fakes, global
 * fetch is stubbed, and the CLI and self runners are fakes. The real buildOrchestrator and Orchestrator run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import { serve } from "./helpers/serve.js";

const contacts = vi.hoisted(() => [] as string[]);

vi.mock("@grasshopperpebbles/llm-cairn-provider-anthropic", () => ({ AnthropicProvider: fakeProviderClass("anthropic", true) }));
vi.mock("@grasshopperpebbles/llm-cairn-provider-gemini", () => ({ GeminiProvider: fakeProviderClass("gemini", true) }));
vi.mock("@grasshopperpebbles/llm-cairn-provider-openai", () => ({ OpenAIProvider: fakeProviderClass("openai", true) }));
vi.mock("@grasshopperpebbles/llm-cairn-provider-grok", () => ({ GrokProvider: fakeProviderClass("grok", true) }));
vi.mock("@grasshopperpebbles/llm-cairn-provider-ollama", () => ({ OllamaProvider: fakeProviderClass("ollama", false) }));

// Hoisted with the mocks above (function declarations are), so the factories can use it.
function fakeProviderClass(name: string, paid: boolean) {
  return class {
    readonly name = name;
    async generate(req: { model?: string }) {
      contacts.push(paid ? `paid:${name}` : `local:${name}`);
      return { text: "ok", model: req.model ?? `${name}-model`, usage: { inputTokens: 1, outputTokens: 1 } };
    }
    async webSearch() {
      contacts.push(paid ? `paid:${name}` : `local:${name}`);
      return { text: "{}", usage: null, model: undefined, sources: [], searchCallsUsed: 0 };
    }
    supportsWebSearch() { return true; }
  };
}

import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeLiveApiGuard } from "../middleware/liveApiGuard.js";
import { makeCompleteRoute } from "../routes/complete.js";
import { makeStreamRoute } from "../routes/stream.js";
import { makeResearchRoute } from "../routes/research.js";
import type { RunCli } from "../lib/cli/adapter.js";
import type { RunClaude } from "../lib/claudeSelf.js";
import type { Kind, KindsConfig, KindTarget } from "../lib/kinds/config.js";

// The provider calls undici's own fetch; these tests stub global fetch, so route it there.
vi.mock("undici", async (orig) => ({
  ...(await orig<typeof import("undici")>()),
  fetch: (...a: unknown[]) => (globalThis.fetch as any)(...a),
}));


const KEY = "k".repeat(32);
// A local model server (.local, no apiKey): free. Hosted or keyed openai-compatible targets are paid (see below).
const BASE = "http://model-host.local:1234/v1";
const ENV_KEYS = { anthropic: "env-a", gemini: "env-g", openai: "env-o", grok: "env-x" };
const BODY_KEYS = { anthropic: "body-a", gemini: "body-g", openai: "body-o", grok: "body-x" };

type TargetType = KindTarget["type"];
const TARGET_TYPES: TargetType[] = ["openai-compatible", "cli", "provider"];
const PAID_PROVIDER_BY_KIND = { light: "gemini", heavy: "anthropic" } as const;

function target(type: TargetType, kind: Kind): KindTarget {
  switch (type) {
    case "openai-compatible":
      return { type, baseUrl: BASE, model: "local-model", timeoutMs: 5000 };
    case "cli":
      return { type, cli: "claude", model: "cli-model", timeoutMs: 5000, maxConcurrency: 2 };
    case "provider":
      return { type, provider: PAID_PROVIDER_BY_KIND[kind as "light" | "heavy"], model: "paid-model", timeoutMs: 5000 };
  }
}

const runCli: RunCli = async () => {
  contacts.push("cli");
  return [JSON.stringify({ type: "result", result: "cli-ok", usage: { input_tokens: 1, output_tokens: 1 } })].join("\n");
};
const runClaude: RunClaude = async () => {
  contacts.push("claude-self");
  return JSON.stringify({ type: "result", result: "self-ok", usage: { input_tokens: 1, output_tokens: 1 } });
};

/** The app as server.ts wires it, served once on 127.0.0.1 (see helpers/serve.ts). */
function appWith(allowLive: boolean, kinds: KindsConfig | undefined, envKeys: typeof ENV_KEYS | Record<string, never>) {
  const cloudKeysConfigured = Object.keys(envKeys).length > 0;
  const app = express();
  app.use(express.json({ limit: "8mb" }));
  app.use("/v1/complete", makeServiceAuth([{ key: KEY }], { allowSelf: true }), makeLiveApiGuard(allowLive, { cloudKeysConfigured, kinds, judgeKinds: true }));
  // blockPaid as server.ts sets it: the routes keep a kind from falling back to a paid target.
  app.post("/v1/complete", makeCompleteRoute({ envKeys, defaultTimeoutMs: 5000, kinds, runCli, runClaude, blockPaid: !allowLive }));
  app.use("/v1/stream", makeServiceAuth([{ key: KEY }], { allowSelf: true }), makeLiveApiGuard(allowLive, { cloudKeysConfigured, kinds, judgeKinds: true }));
  app.post("/v1/stream", makeStreamRoute({ envKeys, defaultTimeoutMs: 5000, kinds, runCli, blockPaid: !allowLive }));
  // Wired as server.ts wires it: research does not take kinds, so its guard does not judge them.
  app.use("/v1/research", makeServiceAuth([{ key: KEY }]), makeLiveApiGuard(allowLive, { cloudKeysConfigured, kinds }));
  app.post("/v1/research", makeResearchRoute({ envKeys, defaultTimeoutMs: 5000 }));
  return serve(app);
}

beforeEach(() => {
  contacts.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    contacts.push(`fetch:${url}`);
    // 10.0.0.x refuses the connection, so its kind falls back.
    if (new URL(url).hostname.startsWith("10.0.0.")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    return new Response(JSON.stringify({ model: "local-reply", choices: [{ message: { content: "local-ok" } }] }), { status: 200 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type Agent = Awaited<ReturnType<typeof serve>>;

async function call(app: Agent, auth: string, body: object, route: "/v1/complete" | "/v1/stream" = "/v1/complete") {
  contacts.length = 0;
  const res = await app.post(route).set("Authorization", `Bearer ${auth}`).send(body);
  return { status: res.status, code: res.body?.code as string | undefined, contacted: [...contacts] };
}

const KEYS = [["self", "self"], ["real", KEY]] as const;
const LIVE = [false, true];
const ENVS = [["env keys set", ENV_KEYS], ["no env keys", {}]] as const;
const NON_KIND_MODES = [undefined, "auto", "mock", "claude_only", "gemini_only", "openai_only", "router"] as const;

describe("no paid path with LLM_CAIRN_BLOCK_LIVE_API=1", () => {
  it("kind requests: every key x kind x light/heavy target x live flag", async () => {
    const failures: string[] = [];
    let walked = 0;
    for (const live of LIVE) for (const lightType of TARGET_TYPES) for (const heavyType of TARGET_TYPES) for (const [envName, envKeys] of ENVS) {
      const kinds: KindsConfig = { light: target(lightType, "light"), heavy: target(heavyType, "heavy") };
      const app = await appWith(live, kinds, envKeys);
      for (const [keyName, auth] of KEYS) for (const kind of ["light", "heavy"] as const) {
        const type = kind === "light" ? lightType : heavyType;
        const label = `${keyName} ${kind} (light=${lightType}, heavy=${heavyType}, live=${live}, ${envName})`;
        const r = await call(app, auth, { user: "go", kind });
        walked++;

        const paid = r.contacted.filter((c) => c.startsWith("paid:"));
        if (paid.length && !(type === "provider" && live)) failures.push(`${label}: paid API called: ${paid}`);
        if (r.contacted.length > 1) failures.push(`${label}: contacted more than one target: ${r.contacted}`);

        let expected: { status: number; code?: string; contacted: string[] };
        if (type === "cli") expected = keyName === "self" ? { status: 200, contacted: ["cli"] } : { status: 403, code: "SELF_ONLY_TARGET", contacted: [] };
        else if (type === "openai-compatible") expected = { status: 200, contacted: [`fetch:${BASE}/chat/completions`] };
        else if (!live) expected = { status: 403, code: "LIVE_API_BLOCKED", contacted: [] };
        else if (envName === "no env keys") expected = { status: 503, code: "PROVIDER_NOT_CONFIGURED", contacted: [] };
        else expected = { status: 200, contacted: [`paid:${PAID_PROVIDER_BY_KIND[kind as "light" | "heavy"]}`] };

        if (r.status !== expected.status || (expected.code && r.code !== expected.code) || JSON.stringify(r.contacted) !== JSON.stringify(expected.contacted)) {
          failures.push(`${label}: got ${r.status} ${r.code ?? ""} ${JSON.stringify(r.contacted)}, expected ${JSON.stringify(expected)}`);
        }
      }
    }
    expect(walked).toBe(2 * 9 * 2 * 2 * 2);
    expect(failures).toEqual([]);
  });

  it("openai-compatible targets with a hosted baseUrl or an apiKey count as paid", async () => {
    const failures: string[] = [];
    const paidTargets: [string, KindTarget][] = [
      ["hosted openrouter", { type: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "m", timeoutMs: 5000 }],
      ["hosted api.openai.com", { type: "openai-compatible", baseUrl: "https://api.openai.com/v1", model: "m", timeoutMs: 5000 }],
      ["public IP", { type: "openai-compatible", baseUrl: "http://8.8.8.8:1234/v1", model: "m", timeoutMs: 5000 }],
      ["local host with apiKey", { type: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "m", apiKey: "sk-x", timeoutMs: 5000 }],
    ];
    const freeTargets: [string, KindTarget][] = [
      ["the local example (.local, no apiKey)", { type: "openai-compatible", baseUrl: "http://lm-host.local:1234/v1", model: "local-model", timeoutMs: 5000 }],
      ["RFC1918 IP", { type: "openai-compatible", baseUrl: "http://192.168.1.20:1234/v1", model: "m", timeoutMs: 5000 }],
    ];
    for (const live of LIVE) for (const [envName, envKeys] of ENVS) for (const [name, t] of [...paidTargets, ...freeTargets]) {
      const isPaid = paidTargets.some(([n]) => n === name);
      const app = await appWith(live, { light: t, heavy: target("cli", "heavy") }, envKeys);
      for (const [keyName, auth] of KEYS) {
        const r = await call(app, auth, { user: "go", kind: "light" });
        const url = `fetch:${(t as { baseUrl: string }).baseUrl}/chat/completions`;
        const expected = isPaid && !live ? { status: 403, code: "LIVE_API_BLOCKED", contacted: [] as string[] } : { status: 200, contacted: [url] };
        if (r.status !== expected.status || (expected.code && r.code !== expected.code) || JSON.stringify(r.contacted) !== JSON.stringify(expected.contacted)) {
          failures.push(`${keyName} light=${name} live=${live} ${envName}: got ${r.status} ${r.code ?? ""} ${JSON.stringify(r.contacted)}, expected ${JSON.stringify(expected)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("kind requests carrying mode, keys or model never contact anything", async () => {
    const failures: string[] = [];
    const extras = [{ mode: "mock" }, { mode: "claude_only" }, { mode: "router" }, { keys: BODY_KEYS }, { model: "x" }];
    for (const live of LIVE) for (const lightType of TARGET_TYPES) for (const heavyType of TARGET_TYPES) {
      const app = await appWith(live, { light: target(lightType, "light"), heavy: target(heavyType, "heavy") }, ENV_KEYS);
      for (const [keyName, auth] of KEYS) for (const kind of ["light", "heavy"] as const) for (const extra of extras) {
        const r = await call(app, auth, { user: "go", kind, ...extra });
        if (r.contacted.length) failures.push(`${keyName} ${kind} ${JSON.stringify(extra)} live=${live}: contacted ${r.contacted}`);
        if (r.status !== 400 && r.status !== 403) failures.push(`${keyName} ${kind} ${JSON.stringify(extra)} live=${live}: status ${r.status}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("a kind request with no kinds config is 503 and contacts nothing", async () => {
    for (const live of LIVE) for (const [, auth] of KEYS) {
      const r = await call(await appWith(live, undefined, ENV_KEYS), auth, { user: "go", kind: "heavy" });
      expect(r).toEqual({ status: 503, code: "KINDS_NOT_CONFIGURED", contacted: [] });
    }
  });

  it("non-kind requests: every key x mode x body keys x env keys x live flag (kinds file loaded or not)", async () => {
    const failures: string[] = [];
    const kindsVariants: (KindsConfig | undefined)[] = [undefined, { light: target("provider", "light"), heavy: target("provider", "heavy") }];
    for (const live of LIVE) for (const [envName, envKeys] of ENVS) for (const kinds of kindsVariants) {
      const app = await appWith(live, kinds, envKeys);
      for (const [keyName, auth] of KEYS) for (const mode of NON_KIND_MODES) for (const bodyKeys of [undefined, BODY_KEYS]) {
        const body = { user: "go", ...(mode ? { mode } : {}), ...(bodyKeys ? { keys: bodyKeys } : {}) };
        const label = `${keyName} mode=${mode ?? "default"} bodyKeys=${Boolean(bodyKeys)} live=${live} ${envName} kinds=${Boolean(kinds)}`;
        const r = await call(app, auth, body);

        const paid = r.contacted.filter((c) => c.startsWith("paid:"));
        if (paid.length && !live) failures.push(`${label}: paid API called: ${paid}`);
        if (r.contacted.length > 1) failures.push(`${label}: contacted more than one target: ${r.contacted}`);
        if (mode === "mock" && r.contacted.length) failures.push(`${label}: mock contacted ${r.contacted}`);
        if (keyName === "self" && mode !== "mock" && JSON.stringify(r.contacted) !== '["claude-self"]') {
          failures.push(`${label}: self without kind should use the claude CLI, contacted ${r.contacted}`);
        }
        const routerWithoutCloudKey = mode === "router" && envName === "no env keys" && !bodyKeys;
        if (keyName === "real" && !live && mode !== "mock" && !routerWithoutCloudKey && r.code !== "LIVE_API_BLOCKED") {
          failures.push(`${label}: expected LIVE_API_BLOCKED, got ${r.status} ${r.code}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("a kind sent to /v1/research (which strips it) opens no paid path", async () => {
    const failures: string[] = [];
    for (const live of LIVE) for (const lightType of TARGET_TYPES) for (const [envName, envKeys] of ENVS) {
      const app = await appWith(live, { light: target(lightType, "light"), heavy: target("cli", "heavy") }, envKeys);
      for (const mode of NON_KIND_MODES) {
        contacts.length = 0;
        const res = await app.post("/v1/research").set("Authorization", `Bearer ${KEY}`)
          .send({ goal: "g", jsonSchema: { type: "object" }, kind: "light", ...(mode ? { mode } : {}) });
        const paid = contacts.filter((c) => c.startsWith("paid:"));
        if (paid.length && !live) failures.push(`research kind=light(${lightType}) mode=${mode ?? "default"} ${envName}: paid API called (${res.status})`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("fallback kinds never reach a paid target, at any hop, on /v1/complete and /v1/stream", async () => {
    const DOWN_A = "http://10.0.0.1:1234/v1";
    const DOWN_B = "http://10.0.0.2:1234/v1";
    const oc = (baseUrl: string, fallback?: string, apiKey?: string): KindTarget =>
      ({ type: "openai-compatible", baseUrl, model: "m", timeoutMs: 5000, ...(fallback ? { fallback } : {}), ...(apiKey ? { apiKey } : {}) });
    const paidTargets: [string, KindTarget, string][] = [
      ["paid provider", { type: "provider", provider: "gemini", model: "paid-model", timeoutMs: 5000 }, "paid:gemini"],
      ["openai-compatible with an apiKey", oc("http://localhost:1234/v1", undefined, "sk-x"), "fetch:http://localhost:1234/v1/chat/completions"],
      ["hosted openai-compatible", oc("https://api.openai.com/v1"), "fetch:https://api.openai.com/v1/chat/completions"],
    ];
    const failures: string[] = [];
    for (const [paidName, paidTarget, paidContact] of paidTargets) {
      const chains: [string, KindsConfig, string[]][] = [
        ["second hop", { light: oc(DOWN_A, "heavy"), heavy: paidTarget }, [`fetch:${DOWN_A}/chat/completions`]],
        ["third hop", { light: oc(DOWN_A, "heavy"), heavy: oc(DOWN_B, "paid"), paid: paidTarget }, [`fetch:${DOWN_A}/chat/completions`, `fetch:${DOWN_B}/chat/completions`]],
      ];
      for (const [hop, kinds, freeContacts] of chains) for (const route of ["/v1/complete", "/v1/stream"] as const) for (const live of LIVE) {
        const app = await appWith(live, kinds, ENV_KEYS);
        for (const [keyName, auth] of KEYS) {
          const label = `${route} ${keyName} ${paidName} at the ${hop} live=${live}`;
          const r = await call(app, auth, { user: "go", kind: "light" }, route);
          if (!live) {
            const expected = { status: 502, code: "TARGET_UNREACHABLE", contacted: freeContacts };
            if (r.status !== expected.status || r.code !== expected.code || JSON.stringify(r.contacted) !== JSON.stringify(expected.contacted)) {
              failures.push(`${label}: got ${r.status} ${r.code ?? ""} ${JSON.stringify(r.contacted)}, expected ${JSON.stringify(expected)}`);
            }
          } else if (route === "/v1/complete" && !r.contacted.includes(paidContact)) {
            // With live API use allowed the same chain does reach the paid target: the blocked case is not vacuous.
            failures.push(`${label}: expected the paid fallback to run, contacted ${JSON.stringify(r.contacted)}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });
});
