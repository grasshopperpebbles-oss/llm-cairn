import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["**/*.test.ts", "**/*.spec.ts"],
    // .worktrees holds git worktrees (checkouts of this repo). Excluded so the suite
    // never also runs a stale copy of itself.
    exclude: ["node_modules", "dist", "**/node_modules/**", "**/.worktrees/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      exclude: [
        "node_modules/**",
        "dist/**",
        "**/.worktrees/**",
        "**/*.test.ts",
        "**/*.spec.ts",
        "vitest.config.ts",
      ],
    },
    testTimeout: 30000,
  },
  resolve: {
    alias: {
      "@grasshopperpebbles/llm-cairn": path.resolve(__dirname, "packages/llm-cairn/src"),
    },
  },
});
