import { describe, it, expect, vi } from "vitest";
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "./helpers/serve.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeCapabilitiesRoute } from "../routes/capabilities.js";
import type { KindsConfig } from "../lib/kinds/config.js";

const KEY = "Z".repeat(40);

const kinds: KindsConfig = {
  light: {
    type: "openai-compatible",
    baseUrl: "http://lm-host.local:1234/v1",
    model: "local-model",
    apiKey: "SECRET-KEY-VALUE",
    timeoutMs: 60000,
  },
  heavy: { type: "cli", cli: "claude", timeoutMs: 120000, maxConcurrency: 2 },
};

function build(opts: { kinds?: KindsConfig; fetchImplementation?: typeof fetch; probeCli?: (c: string) => Promise<boolean>; allowSelf?: boolean }) {
  const app = express();
  app.use("/v1/capabilities", makeServiceAuth([{ key: KEY }], { allowSelf: opts.allowSelf }));
  app.get(
    "/v1/capabilities",
    makeCapabilitiesRoute({
      envKeys: {},
      kinds: opts.kinds,
      fetchImplementation: opts.fetchImplementation,
      probeCli: opts.probeCli,
    })
  );
  return app;
}

const okFetch = () => vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
const get = async (app: express.Express) => (await serve(app)).get("/v1/capabilities").set("Authorization", `Bearer ${KEY}`);

describe("GET /v1/capabilities kinds", () => {
  it("reports both kinds with type, model and where", async () => {
    const r = await get(build({ kinds, fetchImplementation: okFetch(), probeCli: async () => true }));
    expect(r.body.kinds.light).toMatchObject({
      type: "openai-compatible",
      model: "local-model",
      where: "local-model at http://lm-host.local:1234/v1",
      supportsImages: true,
      reachable: true,
    });
    expect(r.body.kinds.heavy).toMatchObject({ type: "cli", cli: "claude", where: "the claude CLI", supportsImages: true });
    expect(typeof r.body.kinds.light.checkedAt).toBe("string");
    expect(JSON.stringify(r.body)).not.toContain("SECRET-KEY-VALUE");
  });

  it("openai-compatible reachable when GET {baseUrl}/models answers 200", async () => {
    const f = okFetch();
    await get(build({ kinds, fetchImplementation: f, probeCli: async () => true }));
    expect(f).toHaveBeenCalledWith("http://lm-host.local:1234/v1/models", expect.anything());
  });

  it("the openai-compatible probe sends the target's apiKey as a bearer", async () => {
    const f = okFetch();
    await get(build({ kinds, fetchImplementation: f, probeCli: async () => true }));
    const init = (f as any).mock.calls.find((c: any[]) => c[0] === "http://lm-host.local:1234/v1/models")[1];
    expect(init.headers).toEqual({ authorization: "Bearer SECRET-KEY-VALUE" });
  });

  it("the openai-compatible probe sends no Authorization without an apiKey", async () => {
    const f = okFetch();
    const { apiKey: _drop, ...noKey } = kinds.light as any;
    await get(build({ kinds: { ...kinds, light: noKey }, fetchImplementation: f, probeCli: async () => true }));
    const init = (f as any).mock.calls.find((c: any[]) => c[0] === "http://lm-host.local:1234/v1/models")[1];
    expect(init.headers ?? {}).not.toHaveProperty("authorization");
  });

  it("unreachable when fetch rejects", async () => {
    const f = vi.fn(async (url: unknown) => {
      if (String(url).includes("lm-host.local")) throw new TypeError("fetch failed");
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const r = await get(build({ kinds, fetchImplementation: f, probeCli: async () => true }));
    expect(r.body.kinds.light.reachable).toBe(false);
  });

  it("cli reachable via probeCli", async () => {
    const probe = vi.fn(async () => false);
    const r = await get(build({ kinds, fetchImplementation: okFetch(), probeCli: probe }));
    expect(probe).toHaveBeenCalledWith("claude");
    expect(r.body.kinds.heavy.reachable).toBe(false);
  });

  it("provider kinds are never probed: reachable null, anthropic supports images", async () => {
    const f = okFetch();
    const probe = vi.fn(async () => true);
    const k: KindsConfig = {
      light: { type: "provider", provider: "anthropic", model: "m1", timeoutMs: 1000 },
      heavy: { type: "provider", provider: "gemini", model: "m2", timeoutMs: 1000 },
    };
    const r = await get(build({ kinds: k, fetchImplementation: f, probeCli: probe }));
    expect(r.body.kinds.light).toMatchObject({ type: "provider", where: "anthropic m1", reachable: null, supportsImages: true });
    expect(r.body.kinds.heavy).toMatchObject({ where: "gemini m2", reachable: null, supportsImages: false });
    const kindCalls = (f as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((c) => !String(c[0]).includes("11434"));
    expect(kindCalls).toHaveLength(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it("second read within 10 s does not probe again", async () => {
    const f = okFetch();
    const probe = vi.fn(async () => true);
    const app = build({ kinds, fetchImplementation: f, probeCli: probe });
    await get(app);
    await get(app);
    expect(probe).toHaveBeenCalledTimes(1);
    const modelsCalls = (f as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((c) => String(c[0]).endsWith("/models"));
    expect(modelsCalls.filter((c) => String(c[0]).includes("lm-host.local"))).toHaveLength(1);
  });

  it("reports fallback when set, and a missing requiresPath as not reachable with a reason, without probing", async () => {
    const f = okFetch();
    const probe = vi.fn(async () => true);
    const k: KindsConfig = {
      light: { ...kinds.light, fallback: "heavy" } as KindsConfig["light"],
      heavy: { ...kinds.heavy, requiresPath: "/nonexistent-llm-cairn-test/models" } as KindsConfig["heavy"],
    };
    const r = await get(build({ kinds: k, fetchImplementation: f, probeCli: probe }));
    expect(r.body.kinds.light).toMatchObject({ reachable: true, fallback: "heavy" });
    expect(r.body.kinds.heavy).toMatchObject({ type: "cli", reachable: false, reason: "needs /nonexistent-llm-cairn-test/models; it isn't there." });
    expect("fallback" in r.body.kinds.heavy).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it("checks requiresPath on every read, outside the 10 s reachability cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "caps-requires-"));
    try {
      const probe = vi.fn(async () => true);
      const k: KindsConfig = { light: kinds.light, heavy: { ...kinds.heavy, requiresPath: dir } as KindsConfig["heavy"] };
      const app = build({ kinds: k, fetchImplementation: okFetch(), probeCli: probe });
      expect((await get(app)).body.kinds.heavy).toMatchObject({ reachable: true });
      rmSync(dir, { recursive: true, force: true });
      expect((await get(app)).body.kinds.heavy).toMatchObject({ reachable: false, reason: `needs ${dir}; it isn't there.` });
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("no kinds config -> kinds omitted", async () => {
    const r = await get(build({ fetchImplementation: okFetch() }));
    expect(r.status).toBe(200);
    expect("kinds" in r.body).toBe(false);
  });

  it("self key from loopback can read /v1/capabilities", async () => {
    const r = await (await serve(build({ kinds, allowSelf: true, fetchImplementation: okFetch(), probeCli: async () => true })))
      .get("/v1/capabilities")
      .set("Authorization", "Bearer self");
    expect(r.status).toBe(200);
    expect(r.body.kinds.light.type).toBe("openai-compatible");
  });
});
