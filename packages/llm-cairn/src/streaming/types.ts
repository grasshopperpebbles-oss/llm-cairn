import type { LLMProvider, ProviderName } from "../types.js";

export type ProviderStreamChunk =
  | { type: "delta"; text: string }
  | { type: "usage"; usage: { inputTokens?: number; outputTokens?: number } };

export type StreamUsage = { inputTokens?: number; outputTokens?: number };

export type StreamEvent =
  | {
      type: "response.start";
      requestId: string;
      provider: ProviderName;
      modelRef: string;
      providerModel: string;
    }
  | {
      type: "content.delta";
      sequence: number;
      text: string;
    }
  | {
      type: "usage";
      usage: StreamUsage;
    }
  | {
      type: "response.completed";
      finishReason: "stop" | "length" | "cancelled";
      usage: StreamUsage | null;
    }
  | {
      type: "response.error";
      error: { message: string; code: string; details?: unknown };
      partialOutput: boolean;
    };

export function supportsStream(
  provider: LLMProvider
): provider is LLMProvider & {
  stream: (req: import("../types.js").LLMRequest) => AsyncIterable<ProviderStreamChunk>;
} {
  return typeof (provider as { stream?: unknown }).stream === "function";
}
