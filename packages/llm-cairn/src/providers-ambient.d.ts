// Ambient declarations for optional peer-dependency provider packages.
// These exist so the engine compiles without requiring providers to be
// built first (the providers depend on the engine — circular at compile
// time otherwise). At runtime, workspace links / npm resolution provide
// the real modules.

declare module "@grasshopperpebbles/llm-cairn-provider-mock" {
  export class MockProvider {
    readonly name: "mock";
    constructor();
    generate(req: unknown): Promise<unknown>;
    webSearch(req: unknown): Promise<unknown>;
    supportsWebSearch(): boolean;
  }
}

declare module "@grasshopperpebbles/llm-cairn-provider-anthropic" {
  export class AnthropicProvider {
    readonly name: "anthropic";
    constructor(args: { apiKey: string; model?: string });
    generate(req: unknown): Promise<unknown>;
    webSearch(req: unknown): Promise<unknown>;
    supportsWebSearch(): boolean;
  }
}

declare module "@grasshopperpebbles/llm-cairn-provider-gemini" {
  export class GeminiProvider {
    readonly name: "gemini";
    constructor(args: { apiKey: string; model?: string });
    generate(req: unknown): Promise<unknown>;
    webSearch(req: unknown): Promise<unknown>;
    supportsWebSearch(): boolean;
  }
}

declare module "@grasshopperpebbles/llm-cairn-provider-openai" {
  export class OpenAIProvider {
    readonly name: "openai";
    constructor(args: { apiKey: string; model?: string });
    generate(req: unknown): Promise<unknown>;
    webSearch(req: unknown): Promise<unknown>;
    supportsWebSearch(): boolean;
  }
}

declare module "@grasshopperpebbles/llm-cairn-provider-grok" {
  export class GrokProvider {
    readonly name: "grok";
    constructor(args: { apiKey: string; model?: string; baseURL?: string });
    generate(req: unknown): Promise<unknown>;
    webSearch(req: unknown): Promise<unknown>;
    supportsWebSearch(): boolean;
  }
}

declare module "@grasshopperpebbles/llm-cairn-provider-ollama" {
  export class OllamaProvider {
    readonly name: "ollama";
    constructor(args: { baseURL?: string; model?: string });
    generate(req: unknown): Promise<unknown>;
    webSearch(req: unknown): Promise<unknown>;
    supportsWebSearch(): boolean;
  }
}

declare module "@grasshopperpebbles/llm-cairn-provider-openai-compatible" {
  export class OpenAICompatibleProvider {
    readonly name: "openai-compatible";
    constructor(args: { baseURL?: string; model?: string; apiKey?: string; timeoutMs?: number; jsonMode?: "json_schema" | "json_object" | "prompt" });
    generate(req: unknown): Promise<unknown>;
    webSearch(req: unknown): Promise<unknown>;
    supportsWebSearch(): boolean;
  }
}
