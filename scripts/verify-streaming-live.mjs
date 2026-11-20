#!/usr/bin/env node
/**
 * Live streaming check for the OpenAI and openai-compatible providers. Unit tests
 * drive a fake socket; this script drives a real endpoint. Run it on a machine that
 * has a local runtime or an OpenAI key.
 *
 *   pnpm build && node scripts/verify-streaming-live.mjs
 *
 * Reads config from .env, or the environment:
 *   OPENAI_COMPATIBLE_BASE_URL / _MODEL   e.g. http://127.0.0.1:11434/v1 (Ollama)
 *                                              http://127.0.0.1:1234/v1  (LM Studio)
 *   OPENAI_API_KEY / OPENAI_MODEL          optional; skipped when absent
 *
 * Each provider is checked for four things, because "it returned text" does not
 * distinguish streaming from a buffered response:
 *   1. more than one delta arrives          -- it is chunked at all
 *   2. the first delta lands well before the last  -- it is PROGRESSIVE, not one
 *      buffered write at the end, which is the failure this script exists to catch
 *   3. the concatenation is non-empty text
 *   4. token usage is reported -- which only happens if the request asked for it,
 *      so this check covers the request shape as well as the response
 */
import { readFileSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { root } from "./workspace-packages.mjs";

const envPath = join(root, ".env");
const fileEnv = existsSync(envPath)
  ? Object.fromEntries(
      readFileSync(envPath, "utf8")
        .split("\n")
        .filter((l) => l.includes("=") && !l.trim().startsWith("#"))
        .map((l) => {
          const i = l.indexOf("=");
          return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
        }),
    )
  : {};
const env = (k) => process.env[k] || fileEnv[k] || "";

const load = (pkg) => import(pathToFileURL(join(root, "packages", pkg, "dist", "index.js")).href);

let failures = 0;
let checked = 0;
const pass = (m) => console.log(`  PASS  ${m}`);
const fail = (m) => {
  console.log(`  FAIL  ${m}`);
  failures++;
};

async function checkStream(label, provider, req) {
  console.log(`\n${label}`);
  checked++;
  const started = Date.now();
  const deltas = [];
  let firstAt = null;
  let usage = null;

  try {
    for await (const chunk of provider.stream(req)) {
      if (chunk.type === "delta") {
        if (firstAt === null) firstAt = Date.now() - started;
        deltas.push(chunk.text);
      } else if (chunk.type === "usage") {
        usage = chunk.usage;
      }
    }
  } catch (e) {
    fail(`threw: ${String(e?.message ?? e).slice(0, 200)}`);
    return;
  }

  const total = Date.now() - started;
  const text = deltas.join("");

  if (deltas.length > 1) pass(`${deltas.length} delta chunks`);
  else fail(`only ${deltas.length} delta chunk(s) -- not chunked`);

  if (firstAt !== null && total - firstAt > 20) {
    pass(`progressive: first delta at ${firstAt}ms, last at ${total}ms`);
  } else {
    fail(`arrived all at once (first ${firstAt}ms, last ${total}ms) -- buffered, not streamed`);
  }

  if (text.trim().length > 0) pass(`text: ${JSON.stringify(text.slice(0, 60))}`);
  else fail("empty text");

  // Usage is required: a server reports it only when the request asks
  // (stream_options.include_usage), so a missing usage chunk means the request
  // builder regressed.
  if (usage && typeof usage.inputTokens === "number" && typeof usage.outputTokens === "number") {
    pass(`usage: ${JSON.stringify(usage)}`);
  } else {
    fail(
      `no usage chunk -- the stream carried no token counts. ` +
      `Check that the request sends stream_options:{include_usage:true} ` +
      `(streamUsage is not disabled), and that this server honours it.`,
    );
  }
}

const PROMPT = { user: "Count from 1 to 20, separated by spaces. Numbers only." };

const compatBase = env("OPENAI_COMPATIBLE_BASE_URL");
const compatModel = env("OPENAI_COMPATIBLE_MODEL");
if (compatBase && compatModel) {
  const { OpenAICompatibleProvider } = await load("llm-cairn-provider-openai-compatible");
  await checkStream(
    `openai-compatible -> ${compatBase} (${compatModel})`,
    new OpenAICompatibleProvider({ baseURL: compatBase, model: compatModel }),
    PROMPT,
  );
} else {
  console.log("\nopenai-compatible: SKIPPED (set OPENAI_COMPATIBLE_BASE_URL and _MODEL)");
}

if (env("OPENAI_API_KEY")) {
  const { OpenAIProvider } = await load("llm-cairn-provider-openai");
  await checkStream(
    "openai -> Responses API",
    new OpenAIProvider({ apiKey: env("OPENAI_API_KEY"), model: env("OPENAI_MODEL") || undefined }),
    PROMPT,
  );
} else {
  console.log("\nopenai: SKIPPED (no OPENAI_API_KEY)");
}

// Never report OK having checked nothing. A script that passes when it was given no
// endpoint is the same failure as a gate that packs a provider and never inspects it.
if (checked === 0) {
  console.log("\nNOTHING VERIFIED -- no provider was configured, so this proves nothing.");
  console.log("Configure OPENAI_COMPATIBLE_BASE_URL + _MODEL (and/or OPENAI_API_KEY) and re-run.");
  process.exit(2);
}

console.log(`\n${failures === 0 ? `LIVE_STREAMING_OK (${checked} provider(s) verified)` : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
