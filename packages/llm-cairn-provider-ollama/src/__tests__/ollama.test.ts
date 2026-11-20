import { describe, it, expect, vi, afterEach } from "vitest";
import { OllamaProvider } from "../index.js";

afterEach(() => vi.restoreAllMocks());

describe("OllamaProvider", () => {
  it('treats OLLAMA_MODEL="" and OLLAMA_BASE_URL="" as unset', async () => {
    vi.stubEnv("OLLAMA_MODEL", "");
    vi.stubEnv("OLLAMA_BASE_URL", "");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ message: { content: "x" } }), { status: 200 }));
    await new OllamaProvider({}).generate({ user: "hi" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("http://127.0.0.1:11434/api/chat");
    expect(JSON.parse((init as RequestInit).body as string).model).toBe("llama3.1");
    vi.unstubAllEnvs();
  });

  it("name is 'ollama' and does not support web search", () => {
    const p = new OllamaProvider({});
    expect(p.name).toBe("ollama");
    expect(p.supportsWebSearch()).toBe(false);
  });

  it("posts to /api/chat with the resolved model and stream:false", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({
        message: { content: "hello" }, model: "qwen2.5-coder",
        prompt_eval_count: 5, eval_count: 7,
      }), { status: 200 })
    );
    const p = new OllamaProvider({ baseURL: "http://127.0.0.1:11434", model: "llama3.1" });
    const r = await p.generate({ user: "hi", model: "qwen2.5-coder" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe("http://127.0.0.1:11434/api/chat");
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.model).toBe("qwen2.5-coder");
    expect(body.stream).toBe(false);
    expect(r.text).toBe("hello");
    expect(r.usage).toEqual({ inputTokens: 5, outputTokens: 7 });
  });

  it("sets format:'json' when a jsonSchema is requested", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ message: { content: "{}" }, model: "m" }), { status: 200 })
    );
    const p = new OllamaProvider({ model: "m" });
    await p.generate({ user: "hi", jsonSchema: { type: "object" } });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.format).toBe("json");
  });

  it("throws a non-2xx as an Error the orchestrator can map", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("boom", { status: 503 }));
    const p = new OllamaProvider({ model: "m" });
    await expect(p.generate({ user: "hi" })).rejects.toMatchObject({ status: 503 });
  });

  it("propagates connection failures (ECONNREFUSED)", async () => {
    const err: any = new Error("connect ECONNREFUSED 127.0.0.1:11434");
    err.code = "ECONNREFUSED";
    vi.spyOn(globalThis, "fetch").mockRejectedValue(err);
    const p = new OllamaProvider({ model: "m" });
    await expect(p.generate({ user: "hi" })).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});
