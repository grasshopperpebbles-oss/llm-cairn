export type JsonParseFailureKind =
  | "EMPTY_RESPONSE"
  | "NON_JSON_TEXT"
  | "JSON_PARSE_ERROR"
  | "TRUNCATED_JSON"
  | "NO_JSON_OBJECT";

export type ParseModelJsonSuccess = { ok: true; value: unknown; extracted: boolean };
export type ParseModelJsonFailure = {
  ok: false;
  kind: JsonParseFailureKind;
  message: string;
  rawPreview: string;
  parseError?: string;
};
export type ParseModelJsonResult = ParseModelJsonSuccess | ParseModelJsonFailure;

const SECRET_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9]{8,}\b/g,
  /\bAIza[A-Za-z0-9_-]{8,}\b/g,
];

/** Redact likely API keys before logging or returning previews. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

export function previewText(text: string, maxLen = 800): string {
  const t = redactSecrets(text).replace(/\s+/g, " ").trim();
  if (t.length <= maxLen) return t;
  return `${t.slice(0, maxLen)}… (${t.length} chars total)`;
}

/** Strip markdown code fences (full block or leading ```json). */
export function stripJsonFence(text: string): string {
  let t = text.trim();
  const full = t.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i);
  if (full) return full[1].trim();
  const lead = t.match(/^```(?:json)?\s*\n?([\s\S]+)$/i);
  if (lead) t = lead[1].trim();
  if (t.endsWith("```")) t = t.slice(0, -3).trim();
  return t;
}

/** Extract first balanced JSON object or array from mixed prose + JSON. */
export function extractFirstJsonSubstring(text: string): string | null {
  const startObj = text.indexOf("{");
  const startArr = text.indexOf("[");
  let start = -1;
  if (startObj === -1) start = startArr;
  else if (startArr === -1) start = startObj;
  else start = Math.min(startObj, startArr);
  if (start === -1) return null;

  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === open) depth++;
    if (c === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export function parseModelJson(rawText: string): ParseModelJsonResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      kind: "EMPTY_RESPONSE",
      message: "Model returned empty text.",
      rawPreview: "",
    };
  }

  const candidates = [stripJsonFence(trimmed), trimmed];
  const extracted = extractFirstJsonSubstring(stripJsonFence(trimmed));
  if (extracted) candidates.push(extracted);

  let lastParseError: string | undefined;
  for (const candidate of [...new Set(candidates)]) {
    if (!candidate) continue;
    try {
      const value = JSON.parse(candidate);
      return {
        ok: true,
        value,
        extracted: candidate !== trimmed && candidate !== stripJsonFence(trimmed),
      };
    } catch (e: unknown) {
      lastParseError = e instanceof Error ? e.message : String(e);
    }
  }

  const stripped = stripJsonFence(trimmed);
  const hasBrace = stripped.includes("{") || stripped.includes("[");
  const unclosed = hasBrace && extractFirstJsonSubstring(stripped) === null;

  if (unclosed) {
    return {
      ok: false,
      kind: "TRUNCATED_JSON",
      message: "Model output looks like truncated JSON (unclosed object/array). Try raising maxTokens.",
      rawPreview: previewText(trimmed),
      parseError: lastParseError,
    };
  }

  if (!hasBrace) {
    return {
      ok: false,
      kind: "NON_JSON_TEXT",
      message: "Model returned prose or non-JSON text (no JSON object/array found).",
      rawPreview: previewText(trimmed),
      parseError: lastParseError,
    };
  }

  return {
    ok: false,
    kind: "JSON_PARSE_ERROR",
    message: "Model returned text containing JSON-like content that could not be parsed.",
    rawPreview: previewText(trimmed),
    parseError: lastParseError,
  };
}
