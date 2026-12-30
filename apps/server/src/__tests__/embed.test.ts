import { describe, it, expect, vi } from "vitest";
import express from "express";
import { serve } from "./helpers/serve.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeEmbedRoute } from "../routes/embed.js";
import { makeLiveApiGuard } from "../middleware/liveApiGuard.js";
import type { KindsConfig, OpenAICompatibleTarget, CliTarget, ProviderTarget } from "../lib/kinds/config.js";

const KEY = "k".repeat(32);
const BASE = "http://embed-host.test:1234/v1";
const oc = (over: Partial<OpenAICompatibleTarget> = {}): OpenAICompatibleTarget => ({ type: "openai-compatible", baseUrl: BASE, model: "nomic-embed", timeoutMs: 5000, ...over });
const cli: CliTarget = { type: "cli", cli: "claude", timeoutMs: 5000, maxConcurrency: 2 };
const provider: ProviderTarget = { type: "provider", provider: "anthropic", model: "claude-sonnet-5-5", timeoutMs: 5000 };

function app(kinds: KindsConfig | undefined, fetchImpl: typeof fetch, allowLive = true) {
  const a = express();
  a.use(express.json({ limit: "8mb" }));
  a.use("/v1/embed", makeServiceAuth([{ key: KEY }], { allowSelf: true }), makeLiveApiGuard(allowLive, { kinds, judgeKinds: true }));
  a.post("/v1/embed", makeEmbedRoute({ kinds, fetchImpl }));
  return a;
}
const upstream = (impl: (url: string, init: RequestInit) => Promise<Response>) => vi.fn(impl as any) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
const embeddings = (vectors: number[][], extra: object = {}) =>
  new Response(JSON.stringify({ model: "nomic-embed-v1.5", data: vectors.map((embedding, index) => ({ object: "embedding", embedding, index })), ...extra }), { status: 200 });
const post = async (a: express.Express, body: unknown, auth: string | null = KEY) => {
  const req = (await serve(a)).post("/v1/embed");
  return (auth ? req.set("Authorization", `Bearer ${auth}`) : req).send(body as object);
};
const kinds: KindsConfig = { light: oc(), heavy: cli, embed: oc(), "dev-cli": cli, paid: provider };

describe("POST /v1/embed", () => {
  it("returns vectors in input order with model and dimensions, and calls {baseUrl}/embeddings", async () => {
    const f = upstream(async () => embeddings([[1, 2, 3], [4, 5, 6]]));
    const r = await post(app(kinds, f), { kind: "embed", input: ["a", "b"] });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ model: "nomic-embed-v1.5", dimensions: 3, vectors: [[1, 2, 3], [4, 5, 6]] });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = (f as any).mock.calls[0];
    expect(url).toBe(`${BASE}/embeddings`);
    expect(JSON.parse(init.body)).toEqual({ model: "nomic-embed", input: ["a", "b"] });
  });

  it("puts vectors back in input order when the server answers out of order", async () => {
    const f = upstream(async () => new Response(JSON.stringify({ data: [{ embedding: [2, 2], index: 1 }, { embedding: [1, 1], index: 0 }] }), { status: 200 }));
    const r = await post(app(kinds, f), { kind: "embed", input: ["first", "second"] });
    expect(r.status).toBe(200);
    expect(r.body.vectors).toEqual([[1, 1], [2, 2]]);
    expect(r.body.model).toBe("nomic-embed");
  });

  it("sends the target apiKey as a bearer token", async () => {
    const f = upstream(async () => embeddings([[1]]));
    await post(app({ ...kinds, embed: oc({ apiKey: "sk-test" }) }, f), { kind: "embed", input: ["a"] });
    expect(((f as any).mock.calls[0][1].headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
  });

  it("a cli target is 400 KIND_CANNOT_EMBED and nothing is called", async () => {
    const f = upstream(async () => embeddings([[1]]));
    const r = await post(app(kinds, f), { kind: "dev-cli", input: ["a"] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("KIND_CANNOT_EMBED");
    expect(f).not.toHaveBeenCalled();
  });

  it("a provider target is 400 KIND_CANNOT_EMBED", async () => {
    const f = upstream(async () => embeddings([[1]]));
    const r = await post(app(kinds, f), { kind: "paid", input: ["a"] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("KIND_CANNOT_EMBED");
  });

  it("a kind missing from the kinds file is 503 KINDS_NOT_CONFIGURED", async () => {
    const r = await post(app(kinds, upstream(async () => embeddings([[1]]))), { kind: "nope", input: ["a"] });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("KINDS_NOT_CONFIGURED");
  });

  it("no kinds file at all is 503 KINDS_NOT_CONFIGURED", async () => {
    const r = await post(app(undefined, upstream(async () => embeddings([[1]]))), { kind: "embed", input: ["a"] });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("KINDS_NOT_CONFIGURED");
  });

  it("upstream 500 is 502 PROVIDER_ERROR", async () => {
    const r = await post(app(kinds, upstream(async () => new Response("boom", { status: 500 }))), { kind: "embed", input: ["a"] });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("PROVIDER_ERROR");
  });

  it("upstream 404 is 502 TARGET_MODEL_UNAVAILABLE", async () => {
    const r = await post(app(kinds, upstream(async () => new Response("no", { status: 404 }))), { kind: "embed", input: ["a"] });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("TARGET_MODEL_UNAVAILABLE");
  });

  it("a connection refused is 502 TARGET_UNREACHABLE", async () => {
    const f = upstream(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); });
    const r = await post(app(kinds, f), { kind: "embed", input: ["a"] });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("TARGET_UNREACHABLE");
  });

  it("an upstream that does not answer within the kind's timeoutMs is 504 TARGET_TIMEOUT", async () => {
    const f = upstream((_url, init) => new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason))));
    const r = await post(app({ ...kinds, embed: oc({ timeoutMs: 50 }) }, f), { kind: "embed", input: ["a"] });
    expect(r.status).toBe(504);
    expect(r.body.code).toBe("TARGET_TIMEOUT");
  });

  it("a wrong count of embeddings is 502", async () => {
    const r = await post(app(kinds, upstream(async () => embeddings([[1, 2]]))), { kind: "embed", input: ["a", "b"] });
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("PROVIDER_ERROR");
  });

  it("maxConcurrency 1 runs two requests one after the other", async () => {
    let running = 0;
    let peak = 0;
    const f = upstream(async () => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 30));
      running--;
      return embeddings([[1]]);
    });
    const a = app({ ...kinds, embed: oc({ maxConcurrency: 1 }) }, f);
    const [x, y] = await Promise.all([post(a, { kind: "embed", input: ["a"] }), post(a, { kind: "embed", input: ["b"] })]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(peak).toBe(1);
  });

  it("a paid target is 403 LIVE_API_BLOCKED when the guard is on", async () => {
    const f = upstream(async () => embeddings([[1]]));
    const r = await post(app({ ...kinds, embed: oc({ apiKey: "sk" }) }, f, false), { kind: "embed", input: ["a"] });
    expect(r.status).toBe(403);
    expect(f).not.toHaveBeenCalled();
  });

  describe("request validation (400 INVALID_REQUEST)", () => {
    const f = () => upstream(async () => embeddings([[1]]));
    it.each([
      ["empty input array", { kind: "embed", input: [] }],
      ["an empty string", { kind: "embed", input: ["a", ""] }],
      ["more than 64 strings", { kind: "embed", input: Array.from({ length: 65 }, () => "x") }],
      ["input is not an array", { kind: "embed", input: "a" }],
      ["no kind", { input: ["a"] }],
      ["a bad kind name", { kind: "Embed!", input: ["a"] }],
      ["one string over the cap", { kind: "embed", input: ["x".repeat(32_001)] }],
      ["total over the cap", { kind: "embed", input: Array.from({ length: 9 }, () => "x".repeat(30_000)) }],
    ])("%s", async (_name, body) => {
      const fn = f();
      const r = await post(app(kinds, fn), body);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe("INVALID_REQUEST");
      expect(fn).not.toHaveBeenCalled();
    });
    it("accepts exactly 64 strings", async () => {
      const r = await post(app(kinds, upstream(async () => embeddings(Array.from({ length: 64 }, () => [1])))), { kind: "embed", input: Array.from({ length: 64 }, () => "x") });
      expect(r.status).toBe(200);
    });
  });

  describe("auth", () => {
    it("no key is 401", async () => {
      const f = upstream(async () => embeddings([[1]]));
      const r = await post(app(kinds, f), { kind: "embed", input: ["a"] }, null);
      expect(r.status).toBe(401);
      expect(f).not.toHaveBeenCalled();
    });
    it("a wrong key is 401", async () => {
      const r = await post(app(kinds, upstream(async () => embeddings([[1]]))), { kind: "embed", input: ["a"] }, "x".repeat(32));
      expect(r.status).toBe(401);
    });
    it("the self key works", async () => {
      const r = await post(app(kinds, upstream(async () => embeddings([[1]]))), { kind: "embed", input: ["a"] }, "self");
      expect(r.status).toBe(200);
    });
  });
});
