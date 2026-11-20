import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadKindsConfig, describeKinds, isPaidTarget, openAICompatiblePaidReason } from "../lib/kinds/config.js";

const VALID = {
  light: {
    type: "openai-compatible",
    baseUrl: "http://lm-host.local:1234/v1",
    model: "local-model",
    jsonMode: "json_schema",
    timeoutMs: 60000,
  },
  heavy: { type: "cli", cli: "claude", model: "claude-sonnet-5-5", timeoutMs: 240000 },
};

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "kinds-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function write(name: string, body: unknown): string {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(body));
  return p;
}

describe("loadKindsConfig", () => {
  it("loads a valid file", () => {
    const cfg = loadKindsConfig(write("ok.json", VALID));
    expect(cfg.light.type).toBe("openai-compatible");
    expect(cfg.heavy.type === "cli" && cfg.heavy.maxConcurrency).toBe(2);
  });

  it("throws naming the field for an unknown target type", () => {
    const p = write("badtype.json", { ...VALID, heavy: { type: "carrier-pigeon", timeoutMs: 1000 } });
    expect(() => loadKindsConfig(p)).toThrow(/heavy\.type/);
    expect(() => loadKindsConfig(p)).toThrow(/badtype\.json/);
  });

  it("throws when a kind is missing", () => {
    expect(() => loadKindsConfig(write("missing.json", { heavy: VALID.heavy }))).toThrow(/light/);
  });

  it("accepts extra named kinds beside light and heavy", () => {
    const pick = { type: "openai-compatible", baseUrl: "http://lm-host.local:1234/v1", model: "local-model-large", jsonMode: "prompt", reasoningEffort: "medium", timeoutMs: 120000, maxConcurrency: 1 };
    const cfg = loadKindsConfig(write("named.json", { ...VALID, "summarize": pick }));
    expect(cfg["summarize"]).toMatchObject({ model: "local-model-large", reasoningEffort: "medium" });
  });

  it("rejects a kind name that is not lowercase-and-dashes", () => {
    expect(() => loadKindsConfig(write("badname.json", { ...VALID, "Tag Pick": VALID.heavy }))).toThrow(/Tag Pick/);
  });

  it("rejects an unknown reasoningEffort", () => {
    const bad = { ...VALID.light, reasoningEffort: "extreme" };
    expect(() => loadKindsConfig(write("badeffort.json", { ...VALID, light: bad }))).toThrow(/reasoningEffort/);
  });

  it("describeKinds lists extra kinds after light and heavy", () => {
    const out = describeKinds(loadKindsConfig(write("desc2.json", { "summarize": VALID.heavy, ...VALID })));
    expect(out).toBe("light -> openai-compatible local-model @ http://lm-host.local:1234/v1; heavy -> cli claude; summarize -> cli claude");
  });

  it("rejects provider grok", () => {
    const p = write("grok.json", { ...VALID, heavy: { type: "provider", provider: "grok", model: "x", timeoutMs: 1000 } });
    expect(() => loadKindsConfig(p)).toThrow(/provider/);
  });

  it("describeKinds prints both kinds", () => {
    expect(describeKinds(loadKindsConfig(write("desc.json", VALID)))).toBe(
      "light -> openai-compatible local-model @ http://lm-host.local:1234/v1; heavy -> cli claude",
    );
  });
});

describe("which openai-compatible targets count as paid", () => {
  const oc = (baseUrl: string, apiKey?: string) => ({ type: "openai-compatible" as const, baseUrl, model: "m", timeoutMs: 1000, ...(apiKey !== undefined ? { apiKey } : {}) });

  it.each([
    "http://lm-host.local:1234/v1",
    "http://localhost:1234/v1",
    "http://127.0.0.1:1234/v1",
    "http://127.8.9.10/v1",
    "http://[::1]:1234/v1",
    "http://10.0.0.5:1234/v1",
    "http://172.16.0.1/v1",
    "http://172.31.255.255/v1",
    "http://192.168.1.20:1234/v1",
    "http://169.254.10.10/v1",
    "http://[fe80::1]/v1",
  ])("%s with no apiKey is free", (url) => {
    expect(openAICompatiblePaidReason(oc(url))).toBeUndefined();
    expect(isPaidTarget(oc(url))).toBe(false);
  });

  it.each([
    "https://openrouter.ai/api/v1",
    "https://api.groq.com/openai/v1",
    "https://api.openai.com/v1",
    "http://172.32.0.1/v1",
    "http://8.8.8.8/v1",
    "http://model-host.test:1234/v1",
    "not a url",
  ])("%s counts as paid (host not local)", (url) => {
    expect(openAICompatiblePaidReason(oc(url))).toMatch(/not local/);
    expect(isPaidTarget(oc(url))).toBe(true);
  });

  it("a local host with an apiKey counts as paid; an empty apiKey does not", () => {
    expect(openAICompatiblePaidReason(oc("http://localhost:1234/v1", "sk-x"))).toMatch(/apiKey/);
    expect(isPaidTarget(oc("http://localhost:1234/v1", ""))).toBe(false);
  });

  it("provider targets are paid, cli targets are not", () => {
    expect(isPaidTarget({ type: "provider", provider: "gemini", model: "m", timeoutMs: 1 })).toBe(true);
    expect(isPaidTarget({ type: "cli", cli: "claude", timeoutMs: 1, maxConcurrency: 2 })).toBe(false);
  });
});
