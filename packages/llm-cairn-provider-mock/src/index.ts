import { createHash } from "node:crypto";
import type {
  LLMProvider,
  LLMRequest,
  LLMResponse,
  ProviderStreamChunk,
  WebSearchRequest,
  WebSearchResponse,
} from "@grasshopperpebbles/llm-cairn";

const MODEL = "mock-1.0";

function hashInputs(req: LLMRequest): string {
  const material = JSON.stringify({
    system: req.system ?? "",
    user: req.user,
    temperature: req.temperature ?? 0.2,
    jsonSchema: req.jsonSchema ?? null,
  });
  return createHash("sha256").update(material).digest("hex");
}

function seededInt(seed: string, offset: number, min: number, max: number): number {
  const slice = seed.slice(offset, offset + 8);
  const n = parseInt(slice, 16);
  if (Number.isNaN(n)) return min;
  return min + (n % Math.max(1, max - min + 1));
}

function seededPick<T>(seed: string, offset: number, items: T[]): T {
  return items[seededInt(seed, offset, 0, items.length - 1)];
}

// Bounds the recursion. With seedOffset separated from depth (below), 15 is
// enough headroom for deeply nested schemas (for example, an array of objects
// whose items contain objects).
const MAX_SCHEMA_DEPTH = 15;

// Schema-driven JSON generator for mock outputs.
//
// `depth` bounds recursion only — DO NOT mix it with seed-variation. A
// previous implementation incremented depth by `key.length` for required
// keys and by `i` for array items. That trick varied sibling outputs but
// also caused the depth limit to fire on any required key longer than
// ~9 chars (e.g. "candidates", "first_long_score", "second_long_score"),
// silently returning `null` for the whole subtree.
//
// `seedOffset` carries sibling variation independently. Each sibling at
// the same recursion level gets a distinct slice of the seed without
// affecting the depth budget.
function generateForSchema(
  schema: any,
  seed: string,
  depth = 0,
  seedOffset = 0,
): unknown {
  if (depth > MAX_SCHEMA_DEPTH) return null;
  // Wrap to keep the offset within the seed (sha256 hex = 64 chars).
  const off = (depth * 4 + seedOffset) % Math.max(1, seed.length - 8);
  if (!schema || typeof schema !== "object") return null;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return seededPick(seed, off, schema.enum);
  }
  switch (schema.type) {
    case "string": {
      const min = schema.minLength ?? 4;
      const max = schema.maxLength ?? 24;
      const targetLen = seededInt(seed, off, min, Math.max(min, max));
      const out = seed.slice(off, off + Math.max(8, targetLen)).replace(/[^a-z]/gi, "x");
      return out.padEnd(targetLen, "a").slice(0, targetLen);
    }
    case "integer":
    case "number": {
      const min = schema.minimum ?? 0;
      const max = schema.maximum ?? 100;
      return seededInt(seed, off, min, max);
    }
    case "boolean":
      return seededInt(seed, off, 0, 1) === 1;
    case "array": {
      const min = schema.minItems ?? 1;
      const max = schema.maxItems ?? 3;
      const len = seededInt(seed, off, min, max);
      return Array.from({ length: len }, (_, i) =>
        generateForSchema(
          schema.items ?? { type: "string" },
          seed,
          depth + 1,
          seedOffset + (i + 1) * 8,
        ),
      );
    }
    case "object":
    default: {
      const props: Record<string, unknown> = {};
      const required: string[] = Array.isArray(schema.required) ? schema.required : [];
      const propSchemas: Record<string, any> = schema.properties ?? {};
      let i = 0;
      for (const key of required) {
        if (propSchemas[key]) {
          props[key] = generateForSchema(
            propSchemas[key],
            seed,
            depth + 1,
            seedOffset + (i + 1) * 8,
          );
          i += 1;
        }
      }
      return props;
    }
  }
}

export class MockProvider implements LLMProvider {
  public readonly name = "mock" as const;

  private buildMockOutput(req: LLMRequest): {
    text: string;
    usage: { inputTokens: number; outputTokens: number };
    model: string;
  } {
    const seed = hashInputs(req);
    let text: string;
    if (req.jsonSchema) {
      const obj = generateForSchema(req.jsonSchema as any, seed);
      text = JSON.stringify(obj);
    } else {
      const sample = req.user.slice(0, 80);
      text = `Mock response for prompt: ${sample} [${seed.slice(0, 8)}]`;
    }
    const inputTokens = Math.ceil((req.user.length + (req.system?.length ?? 0)) / 4);
    const outputTokens = Math.ceil(text.length / 4);
    return {
      text,
      usage: { inputTokens, outputTokens },
      model: MODEL,
    };
  }

  async generate(req: LLMRequest): Promise<LLMResponse> {
    return this.buildMockOutput(req);
  }

  async *stream(req: LLMRequest): AsyncIterable<ProviderStreamChunk> {
    const { text, usage } = this.buildMockOutput(req);
    const size = 12;
    for (let i = 0; i < text.length; i += size) {
      if (req.signal?.aborted) return;
      yield { type: "delta", text: text.slice(i, i + size) };
    }
    if (req.signal?.aborted) return;
    yield { type: "usage", usage };
  }

  supportsWebSearch(): boolean {
    return true;
  }

  async webSearch(req: WebSearchRequest): Promise<WebSearchResponse> {
    const seed = hashInputs({
      system: req.system,
      user: req.user,
      jsonSchema: req.jsonSchema,
    } as any);
    const obj = generateForSchema(req.jsonSchema as any, seed);
    const text = JSON.stringify(obj);
    const inputTokens = Math.ceil((req.user.length + (req.system?.length ?? 0)) / 4);
    const outputTokens = Math.ceil(text.length / 4);
    return {
      text,
      usage: { inputTokens, outputTokens },
      model: "mock-search-1.0",
      sources: [
        {
          url: `https://example.com/mock/${seed.slice(0, 8)}`,
          title: `Mock source for: ${req.user.slice(0, 60)}`,
          accessedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      searchCallsUsed: 1,
    };
  }
}
