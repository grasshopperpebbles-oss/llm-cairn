import type { LLMProvider, LLMRequest, LLMResponse, WebSearchRequest, WebSearchResponse } from "@grasshopperpebbles/llm-cairn";

export class OllamaProvider implements LLMProvider {
  public readonly name = "ollama" as const;
  private baseURL: string;
  private model: string;

  constructor(args: { baseURL?: string; model?: string }) {
    this.baseURL = (args.baseURL || process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
    this.model = args.model || process.env.OLLAMA_MODEL || "llama3.1";
  }

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const wantsJson = Boolean(req.jsonSchema);
    const system = wantsJson
      ? [req.system ?? "", "Respond with a single JSON value only. No markdown fences, no commentary."].filter(Boolean).join("\n")
      : req.system;
    const user = wantsJson
      ? `${req.user}\n\nJSON schema (conform exactly):\n${JSON.stringify(req.jsonSchema, null, 2)}`
      : req.user;

    const controller = new AbortController();
    const timeoutMs = req.timeoutMs ?? 30_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let resp: Response;
    try {
      resp = await fetch(`${this.baseURL}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: req.model ?? this.model,
          stream: false,
          ...(wantsJson ? { format: "json" } : {}),
          options: { temperature: req.temperature ?? 0.2 },
          messages: [
            ...(system ? [{ role: "system", content: system }] : []),
            { role: "user", content: user },
          ],
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      const err: any = new Error(`Ollama request failed: ${resp.status} ${text.slice(0, 300)}`);
      err.status = resp.status;
      throw err;
    }

    const data: any = await resp.json();
    const text = String(data?.message?.content ?? "").trim();
    const inputTokens = data?.prompt_eval_count;
    const outputTokens = data?.eval_count;
    const usage =
      typeof inputTokens === "number" && typeof outputTokens === "number"
        ? { inputTokens, outputTokens }
        : undefined;
    return { text, model: data?.model ?? (req.model ?? this.model), usage };
  }

  supportsWebSearch(): boolean {
    return false;
  }

  async webSearch(_req: WebSearchRequest): Promise<WebSearchResponse> {
    throw new Error("OllamaProvider does not support web search (local models are not grounded).");
  }
}
