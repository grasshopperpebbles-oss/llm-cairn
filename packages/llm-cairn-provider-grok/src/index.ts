import OpenAI from "openai";
import type { LLMProvider, LLMRequest, LLMResponse, WebSearchRequest, WebSearchResponse } from "@grasshopperpebbles/llm-cairn";

export class GrokProvider implements LLMProvider {
  public readonly name = "grok" as const;
  private client: OpenAI;
  private model: string;

  constructor(args: { apiKey: string; model?: string; baseURL?: string }) {
    this.client = new OpenAI({
      apiKey: args.apiKey,
      baseURL: args.baseURL || process.env.XAI_BASE_URL || "https://api.x.ai/v1",
    });
    this.model = args.model || process.env.GROK_MODEL || "grok-4";
  }

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const wantsJson = Boolean(req.jsonSchema);
    const response: any = await this.client.responses.create({
      model: req.model ?? this.model,
      input: [
        ...(req.system ? [{ role: "system" as const, content: req.system }] : []),
        { role: "user" as const, content: req.user },
      ],
      ...(wantsJson
        ? { text: { format: { type: "json_schema", name: "output", schema: req.jsonSchema as any, strict: true } } }
        : {}),
      temperature: req.temperature,
    } as any);

    const rawUsage = response.usage;
    const inputTokens = rawUsage?.input_tokens;
    const outputTokens = rawUsage?.output_tokens;
    const usage =
      typeof inputTokens === "number" && typeof outputTokens === "number"
        ? { inputTokens, outputTokens }
        : undefined;
    return { text: extractText(response), model: response.model ?? (req.model ?? this.model), usage };
  }

  // xAI web-search compatibility must be confirmed from docs. Until confirmed
  // OpenAI-compatible, treat Grok as non-grounding so the router never sends it
  // an ungrounded research request.
  supportsWebSearch(): boolean {
    return false;
  }

  async webSearch(_req: WebSearchRequest): Promise<WebSearchResponse> {
    throw new Error("GrokProvider.webSearch is not enabled (confirm xAI web-search support before enabling).");
  }
}

function extractText(resp: any): string {
  const out = resp?.output ?? [];
  const chunks: string[] = [];
  for (const item of out) {
    for (const c of item?.content ?? []) {
      if (c?.type === "output_text" && typeof c.text === "string") chunks.push(c.text);
      if (c?.type === "text" && typeof c.text === "string") chunks.push(c.text);
    }
  }
  if (chunks.length) return chunks.join("").trim();
  return String(resp?.output_text ?? resp?.text ?? "").trim();
}
