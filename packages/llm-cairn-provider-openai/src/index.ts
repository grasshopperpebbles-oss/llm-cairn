import OpenAI from "openai";
import type { LLMProvider, LLMRequest, LLMResponse, ProviderStreamChunk, WebSearchRequest, WebSearchResponse } from "@grasshopperpebbles/llm-cairn";

export class OpenAIProvider implements LLMProvider {
  public readonly name = "openai" as const;
  private client: OpenAI; private model: string;
  constructor(args:{ apiKey:string; model?:string }){ this.client=new OpenAI({ apiKey: args.apiKey }); this.model=args.model || process.env.OPENAI_MODEL || "gpt-4.1-mini"; }
  async generate(req: LLMRequest): Promise<LLMResponse> {
    const wantsJson = Boolean(req.jsonSchema);
    const response = await this.client.responses.create({
      model: req.model ?? this.model,
      input: [
        ...(req.system ? [{ role: "system" as const, content: req.system }] : []),
        { role: "user" as const, content: req.user }
      ],
      ...(wantsJson ? { text: { format: { type: "json_schema", name: "output", schema: req.jsonSchema as any, strict: true } } } : {}),
      temperature: req.temperature
    } as any);
    const rawUsage = (response as any).usage;
    const inputTokens = rawUsage?.input_tokens;
    const outputTokens = rawUsage?.output_tokens;
    const usage =
      typeof inputTokens === "number" && typeof outputTokens === "number"
        ? { inputTokens, outputTokens }
        : undefined;
    return { text: extractText(response), model: (response as any).model ?? this.model, usage };
  }

  /**
   * Streaming over the Responses API.
   *
   * The SDK parses SSE itself and hands back typed events, so unlike
   * llm-cairn-provider-openai-compatible there is no wire parsing here -- only the mapping
   * from OpenAI's event vocabulary to the engine's two chunk types. Events other than
   * a text delta or the terminal usage report are deliberately ignored rather than
   * forwarded: the engine's vocabulary is the contract, not OpenAI's.
   *
   * JSON requests are not special-cased. The orchestrator buffers deltas and validates
   * against `jsonSchema` before it completes.
   */
  async *stream(req: LLMRequest): AsyncIterable<ProviderStreamChunk> {
    const wantsJson = Boolean(req.jsonSchema);
    const events: any = await this.client.responses.create({
      model: req.model ?? this.model,
      input: [
        ...(req.system ? [{ role: "system" as const, content: req.system }] : []),
        { role: "user" as const, content: req.user }
      ],
      ...(wantsJson ? { text: { format: { type: "json_schema", name: "output", schema: req.jsonSchema as any, strict: true } } } : {}),
      temperature: req.temperature,
      stream: true
    } as any);

    for await (const event of events) {
      if (req.signal?.aborted) return;

      if (event?.type === "response.output_text.delta") {
        const text = event.delta;
        if (typeof text === "string" && text.length > 0) {
          yield { type: "delta", text };
        }
        continue;
      }

      if (event?.type === "response.completed") {
        const inputTokens = event.response?.usage?.input_tokens;
        const outputTokens = event.response?.usage?.output_tokens;
        if (typeof inputTokens === "number" && typeof outputTokens === "number") {
          yield { type: "usage", usage: { inputTokens, outputTokens } };
        }
      }
    }
  }

  supportsWebSearch(): boolean {
    return true;
  }

  async webSearch(req: WebSearchRequest): Promise<WebSearchResponse> {
    const system = [
      req.system ?? "",
      "Use web_search_preview to gather current information. Respond with a single JSON value matching the schema. No markdown fences, no commentary.",
    ].filter(Boolean).join("\n");

    const user = `${req.user}\n\nJSON schema (conform exactly):\n${JSON.stringify(req.jsonSchema, null, 2)}`;

    const response: any = await this.client.responses.create({
      model: req.model ?? "gpt-4o",
      input: [
        { role: "system" as const, content: system },
        { role: "user" as const, content: user },
      ],
      tools: [{ type: "web_search_preview" } as any],
      max_output_tokens: 8192,
    } as any);

    const text = extractText(response);
    const usage =
      typeof response.usage?.input_tokens === "number" && typeof response.usage?.output_tokens === "number"
        ? { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens }
        : null;

    const sources: WebSearchResponse["sources"] = [];
    for (const ann of response.annotations ?? []) {
      if (ann?.type === "url_citation" && ann.url) {
        sources.push({
          url: String(ann.url),
          title: String(ann.title ?? ann.url),
          accessedAt: new Date().toISOString(),
        });
      }
    }

    return {
      text,
      usage,
      model: response.model ?? req.model ?? "gpt-4o",
      sources,
      searchCallsUsed: sources.length,
    };
  }
}
function extractText(resp:any): string {
  const out = resp?.output ?? [];
  const chunks:string[]=[];
  for (const item of out){ for (const c of (item?.content ?? [])){ if (c?.type==="output_text" && typeof c.text==="string") chunks.push(c.text); if (c?.type==="text" && typeof c.text==="string") chunks.push(c.text); } }
  if (chunks.length) return chunks.join("").trim();
  return String(resp?.output_text ?? resp?.text ?? "").trim();
}
