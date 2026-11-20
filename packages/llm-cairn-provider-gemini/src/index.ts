import { GoogleGenAI } from "@google/genai";
import type { LLMProvider, LLMRequest, LLMResponse, WebSearchRequest, WebSearchResponse } from "@grasshopperpebbles/llm-cairn";

export class GeminiProvider implements LLMProvider {
  public readonly name = "gemini" as const;
  private client: GoogleGenAI;
  private model: string;

  constructor(args: { apiKey: string; model?: string }) {
    this.client = new GoogleGenAI({ apiKey: args.apiKey });
    this.model = args.model || process.env.GEMINI_MODEL || "gemini-2.5-flash";
  }

  async generate(req: LLMRequest): Promise<LLMResponse> {
    const wantsJson = Boolean(req.jsonSchema);
    const prompt = req.system ? `${req.system}\n\n${req.user}` : req.user;

    // `config`, not `generationConfig`. The SDK's GenerateContentParameters has no
    // `generationConfig` field, so anything passed under that name is silently
    // dropped. Keep this call typed so the compiler catches it.
    const resp: any = await this.client.models.generateContent({
      model: req.model ?? this.model,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        temperature: req.temperature ?? 0.2,
        ...(wantsJson
          ? { responseMimeType: "application/json", responseSchema: req.jsonSchema as any }
          : {}),
      },
    });

    const text =
      resp?.text ??
      resp?.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ??
      "";

    const promptTokens = resp?.usageMetadata?.promptTokenCount;
    const candidatesTokens = resp?.usageMetadata?.candidatesTokenCount;
    const usage =
      typeof promptTokens === "number" && typeof candidatesTokens === "number"
        ? { inputTokens: promptTokens, outputTokens: candidatesTokens }
        : undefined;

    return { text: String(text).trim(), model: req.model ?? this.model, usage };
  }

  supportsWebSearch(): boolean {
    return true;
  }

  async webSearch(req: WebSearchRequest): Promise<WebSearchResponse> {
    const system = [
      req.system ?? "",
      "Use Google Search grounding to gather current information. Respond with a single JSON value matching the schema. No markdown fences, no commentary.",
    ]
      .filter(Boolean)
      .join("\n");

    const userText = `${req.user}\n\nJSON schema (conform exactly):\n${JSON.stringify(req.jsonSchema, null, 2)}`;
    const prompt = system ? `${system}\n\n${userText}` : userText;

    const resp: any = await this.client.models.generateContent({
      model: req.model ?? this.model,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        tools: [{ googleSearch: {} }],
      },
    });

    const text =
      resp?.text ??
      resp?.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ??
      "";

    const sources: WebSearchResponse["sources"] = [];
    const chunks = resp?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    for (const chunk of chunks) {
      if (chunk?.web?.uri) {
        sources.push({
          url: String(chunk.web.uri),
          title: String(chunk.web.title ?? chunk.web.uri),
          accessedAt: new Date().toISOString(),
        });
      }
    }

    const promptTokens = resp?.usageMetadata?.promptTokenCount;
    const candidatesTokens = resp?.usageMetadata?.candidatesTokenCount;
    const usage =
      typeof promptTokens === "number" && typeof candidatesTokens === "number"
        ? { inputTokens: promptTokens, outputTokens: candidatesTokens }
        : null;

    return {
      text: String(text).trim(),
      usage,
      model: req.model ?? this.model,
      sources,
      searchCallsUsed: sources.length,
    };
  }
}
