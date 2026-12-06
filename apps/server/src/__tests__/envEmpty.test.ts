import { describe, it, expect, vi, afterEach } from "vitest";

const runCliProcess = vi.fn(async () => "");
vi.mock("../lib/cli/adapter.js", async (orig) => ({ ...(await orig<typeof import("../lib/cli/adapter.js")>()), runCliProcess }));

afterEach(() => {
  vi.unstubAllEnvs();
  runCliProcess.mockClear();
});

describe("empty environment values count as unset", () => {
  it('CLAUDE_CLI_PATH="" falls back to the default binary name', async () => {
    vi.stubEnv("CLAUDE_CLI_PATH", "");
    const { runClaudeCli } = await import("../lib/claudeSelf.js");
    await runClaudeCli([], "", 1000);
    expect(runCliProcess).toHaveBeenCalledWith("claude", [], "", 1000, undefined);
  });

  it("CLAUDE_CLI_PATH set is used", async () => {
    vi.stubEnv("CLAUDE_CLI_PATH", "/opt/bin/claude");
    const { runClaudeCli } = await import("../lib/claudeSelf.js");
    await runClaudeCli([], "", 1000);
    expect(runCliProcess).toHaveBeenCalledWith("/opt/bin/claude", [], "", 1000, undefined);
  });
});
