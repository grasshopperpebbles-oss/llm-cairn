import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm", "cjs"],
  platform: "node",
  target: "node20",
  dts: true,
  sourcemap: false,
  clean: true,
  splitting: false,
  external: [
  "@grasshopperpebbles/llm-cairn",
  "@anthropic-ai/sdk"
  ],
});
