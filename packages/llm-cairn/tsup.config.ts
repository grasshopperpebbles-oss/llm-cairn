import { defineConfig } from "tsup";

const providerExternals = [
  "@grasshopperpebbles/llm-cairn-provider-mock",
  "@grasshopperpebbles/llm-cairn-provider-anthropic",
  "@grasshopperpebbles/llm-cairn-provider-gemini",
  "@grasshopperpebbles/llm-cairn-provider-openai",
  "@grasshopperpebbles/llm-cairn-provider-grok",
  "@grasshopperpebbles/llm-cairn-provider-ollama",
  "@grasshopperpebbles/llm-cairn-provider-openai-compatible",
];

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm", "cjs"],
  platform: "node",
  target: "node20",
  dts: true,
  sourcemap: false,
  clean: true,
  splitting: false,
  external: [...providerExternals, "ajv", "ajv-formats", "nanoid"],
});
