import { describe, it, expect } from "vitest";
import { parseModelJson, redactSecrets, stripJsonFence } from "../validation/parseModelJson.js";

describe("parseModelJson", () => {
  it("parses plain JSON object", () => {
    const r = parseModelJson('{"a":1}');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual({ a: 1 });
  });

  it("parses JSON inside markdown fence", () => {
    const r = parseModelJson('```json\n{"title":"x"}\n```');
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.value as any).title).toBe("x");
  });

  it("extracts JSON from leading prose", () => {
    const r = parseModelJson('Here is the result:\n\n{"title":"ok"}');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect((r.value as any).title).toBe("ok");
      expect(r.extracted).toBe(true);
    }
  });

  it("classifies non-JSON prose", () => {
    const r = parseModelJson("Sure! I can help with that.");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("NON_JSON_TEXT");
  });

  it("classifies truncated JSON", () => {
    const r = parseModelJson('{"article_sections":[{"heading":"A","body":"');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe("TRUNCATED_JSON");
  });

  it("redactSecrets masks api keys", () => {
    expect(redactSecrets("key sk-ant-api03-abc123xyz rest")).toContain("[REDACTED]");
    expect(redactSecrets("key sk-ant-api03-abc123xyz rest")).not.toContain("sk-ant-api03");
  });
});

describe("stripJsonFence", () => {
  it("handles json code fence without trailing newline", () => {
    expect(stripJsonFence('```json\n{"a":1}```')).toBe('{"a":1}');
  });
});
