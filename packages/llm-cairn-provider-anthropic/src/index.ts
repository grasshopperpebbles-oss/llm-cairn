import Anthropic from "@anthropic-ai/sdk";
import type { ChatImagePart, ChatTextPart, LLMProvider, LLMRequest, LLMResponse, WebSearchRequest, WebSearchResponse } from "@grasshopperpebbles/llm-cairn";

/** Claude 5 models refuse `temperature` with a 400 ("deprecated for this model"); earlier ones take it. */
function acceptsTemperature(model: string): boolean {
  return !/^claude-[a-z]+-(?:[5-9]|\d{2})/.test(model);
}

export class AnthropicProvider implements LLMProvider {
  public readonly name = "anthropic" as const;
  private client: Anthropic;
  private model: string;

  constructor(args: { apiKey: string; model?: string }) {
    this.client = new Anthropic({ apiKey: args.apiKey });
    this.model = args.model || process.env.ANTHROPIC_MODEL || "claude-sonnet-4-6";
  }

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const wantsJson = Boolean(req.jsonSchema);
    const system = [
      req.system ?? "",
      wantsJson
        ? "You must respond with a single JSON value only—no markdown fences, no commentary, no text before or after the JSON. The JSON must conform to the schema provided in the user message."
        : "",
    ]
      .filter(Boolean)
      .join("\n");
    const schemaText = wantsJson
      ? `\n\nJSON schema (conform exactly):\n${JSON.stringify(req.jsonSchema, null, 2)}`
      : "";
    const toBlock = (p: ChatTextPart | ChatImagePart) =>
      p.type === "text"
        ? { type: "text" as const, text: p.text }
        : { type: "image" as const, source: { type: "base64" as const, media_type: p.mediaType, data: p.data } };
    let messages: Array<{ role: "user" | "assistant"; content: any }>;
    if (req.messages?.length) {
      messages = req.messages.map((m) => ({
        role: m.role,
        content: typeof m.content === "string" ? m.content : m.content.map(toBlock),
      }));
      if (schemaText) {
        const last = messages[messages.length - 1];
        last.content =
          typeof last.content === "string"
            ? last.content + schemaText
            : [...last.content, { type: "text", text: schemaText.trimStart() }];
      }
    } else {
      messages = [{ role: "user", content: req.user + schemaText }];
    }

    const model = req.model ?? this.model;
    const resp = await this.client.messages.create({
      model,
      max_tokens: req.maxTokens ?? (wantsJson ? 8192 : 1400),
      ...(acceptsTemperature(model) ? { temperature: req.temperature ?? 0.2 } : {}),
      system,
      messages,
    });

    const text = resp.content
      .map((c) => (c.type === "text" ? c.text : ""))
      .join("")
      .trim();

    const usage =
      typeof resp.usage?.input_tokens === "number" && typeof resp.usage?.output_tokens === "number"
        ? { inputTokens: resp.usage.input_tokens, outputTokens: resp.usage.output_tokens }
        : undefined;

    return { text, model: resp.model, usage };
  }

  supportsWebSearch(): boolean {
    return true;
  }

  async webSearch(req: WebSearchRequest): Promise<WebSearchResponse> {
    const system = [
      req.system ?? "",
      "You have web_search available. Use it to gather current information, then respond with a single JSON value matching the provided schema. No markdown fences, no commentary.",
    ]
      .filter(Boolean)
      .join("\n");

    const user = `${req.user}\n\nJSON schema (conform exactly):\n${JSON.stringify(req.jsonSchema, null, 2)}`;

    const resp: any = await this.client.messages.create({
      model: req.model ?? this.model,
      max_tokens: 8192,
      system,
      messages: [{ role: "user", content: user }],
      tools: [
        {
          type: "web_search_20250305",
          name: "web_search",
          max_uses: req.maxSearchCalls ?? 5,
          ...(req.locale
            ? { user_location: { type: "approximate", country: req.locale.split("-")[1] } }
            : {}),
        } as any,
      ],
    });

    const text = (resp.content ?? [])
      .filter((c: any) => c.type === "text")
      .map((c: any) => c.text)
      .join("")
      .trim();

    const sources: WebSearchResponse["sources"] = [];
    for (const block of resp.content ?? []) {
      if (block.type === "web_search_tool_result") {
        for (const result of block.content ?? []) {
          if (result.type === "web_search_result") {
            sources.push({
              url: String(result.url ?? ""),
              title: String(result.title ?? result.url ?? ""),
              accessedAt: String(result.page_age ?? new Date().toISOString()),
            });
          }
        }
      }
    }

    const usage =
      typeof resp.usage?.input_tokens === "number" && typeof resp.usage?.output_tokens === "number"
        ? { inputTokens: resp.usage.input_tokens, outputTokens: resp.usage.output_tokens }
        : null;

    const searchCallsUsed = Number(resp.usage?.server_tool_use?.web_search_requests ?? 0);

    return {
      text,
      usage,
      model: resp.model ?? this.model,
      sources,
      searchCallsUsed,
    };
  }
}
