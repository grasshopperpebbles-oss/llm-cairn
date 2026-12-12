/**
 * The CLI runner itself: the environment a spawned assistant CLI gets, timeout escalation and slot
 * release, and exit codes. Spawn is faked except in one test, which runs a local `node -e` child (no model).
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import type { spawn } from "node:child_process";
import {
  CLI_ENV_ALLOWLIST,
  CLI_ENV_DENYLIST,
  CLI_KILL_GRACE_MS,
  CliAbortedError,
  CliExitError,
  CliTimeoutError,
  cliChildEnv,
  makeRunCliProcess,
  runForOutput,
  runCliProcess,
} from "../lib/cli/adapter.js";
import { defaultProbeCli } from "../routes/capabilities.js";
import { runKind } from "../lib/kinds/runKind.js";
import type { CliTarget, KindsConfig } from "../lib/kinds/config.js";

/** Names a billed CLI would pick up. Set to fake values for these tests, then restored. */
const SECRET_ENV: Record<string, string> = {
  ANTHROPIC_API_KEY: "fake-ant",
  ANTHROPIC_AUTH_TOKEN: "fake-ant-token",
  ANTHROPIC_BASE_URL: "http://fake.invalid",
  OPENAI_API_KEY: "fake-oai",
  OPENAI_ORG_ID: "fake-org",
  CODEX_API_KEY: "fake-codex",
  CURSOR_API_KEY: "fake-cursor",
  GOOGLE_API_KEY: "fake-google",
  GEMINI_API_KEY: "fake-gemini",
  XAI_API_KEY: "fake-xai",
  OPENAI_COMPATIBLE_API_KEY: "fake-compatible",
  OPENAI_COMPATIBLE_BASE_URL: "http://fake.invalid/v1",
  LLM_CAIRN_API_KEYS: "fake-service-key-fake-service-key",
  LLM_CAIRN_BLOCK_LIVE_API: "0",
  GITHUB_TOKEN: "fake-gh",
  SOME_SECRET: "fake-secret",
  // Allowlisted prefix, denied suffix: the deny list must win.
  LC_FAKE_TOKEN: "fake-lc-token",
  LC_ALL: "en_US.UTF-8",
};
const KEYLIKE = (name: string) => CLI_ENV_DENYLIST.some((re) => re.test(name));

let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = {};
  for (const [k, v] of Object.entries(SECRET_ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  vi.useRealTimers();
});

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  signals: string[] = [];
  kill(signal: string) { this.signals.push(signal); return true; }
  /** Prints, then exits. */
  finish(code: number | null, stdout = "", stderr = "") {
    if (stdout) this.stdout.emit("data", stdout);
    if (stderr) this.stderr.emit("data", stderr);
    this.emit("close", code);
  }
}

function fakeSpawn() {
  const children: FakeChild[] = [];
  const calls: { command: string; args: string[]; options: { env?: NodeJS.ProcessEnv; cwd?: string } }[] = [];
  const impl = ((command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ command, args, options });
    const child = new FakeChild();
    children.push(child);
    return child;
  }) as unknown as typeof spawn;
  return { impl, children, calls };
}

describe("aborting a CLI run", () => {
  it("an aborted signal SIGTERMs the child and rejects CliAbortedError once it closes", async () => {
    vi.useFakeTimers();
    const s = fakeSpawn();
    const ac = new AbortController();
    const p = makeRunCliProcess(s.impl)("claude", ["-p"], "hi", 60_000, ac.signal);
    const settled = vi.fn();
    p.catch(settled);
    ac.abort();
    expect(s.children[0].signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled(); // slot stays held until the process is gone
    await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS);
    expect(s.children[0].signals).toEqual(["SIGTERM", "SIGKILL"]);
    s.children[0].finish(null);
    await expect(p).rejects.toBeInstanceOf(CliAbortedError);
  });

  it("a signal already aborted never spawns", async () => {
    const s = fakeSpawn();
    const ac = new AbortController();
    ac.abort();
    await expect(makeRunCliProcess(s.impl)("claude", ["-p"], "hi", 5000, ac.signal)).rejects.toBeInstanceOf(CliAbortedError);
    expect(s.children).toHaveLength(0);
  });
});

describe("CLI child environment", () => {
  it("the allowlist is the documented set", () => {
    expect([...CLI_ENV_ALLOWLIST.names].sort()).toEqual(["HOME", "LANG", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "USER", "__CF_USER_TEXT_ENCODING"].sort());
    expect(CLI_ENV_ALLOWLIST.prefixes).toEqual(["LC_"]);
  });

  it("cliChildEnv keeps only allowlisted names and never a key-like one", () => {
    const env = cliChildEnv({ ...process.env, PATH: "/bin", HOME: "/h", LANG: "C", LC_ALL: "C", NODE_OPTIONS: "--inspect" });
    expect(env).toMatchObject({ PATH: "/bin", HOME: "/h", LANG: "C", LC_ALL: "C" });
    expect(env.NODE_OPTIONS).toBeUndefined();
    for (const name of Object.keys(SECRET_ENV)) if (name !== "LC_ALL") expect(env).not.toHaveProperty(name);
    expect(Object.keys(env).filter(KEYLIKE)).toEqual([]);
  });

  it("runCliProcess spawns with the allowlisted env, not process.env", async () => {
    const s = fakeSpawn();
    const run = makeRunCliProcess(s.impl);
    const p = run("claude", ["-p"], "hi", 5000);
    s.children[0].finish(0, "out");
    await expect(p).resolves.toBe("out");
    const env = s.calls[0].options.env!;
    expect(env).toBeDefined();
    expect(env.PATH).toBe(process.env.PATH);
    for (const name of Object.keys(SECRET_ENV)) if (name !== "LC_ALL") expect(env).not.toHaveProperty(name);
    expect(Object.keys(env).filter(KEYLIKE)).toEqual([]);
  });

  it.each([["claude"], ["cursor-agent"], ["codex"]] as const)("the %s kind target spawns with the scrubbed env", async (cliName) => {
    const s = fakeSpawn();
    const target: CliTarget = { type: "cli", cli: cliName, timeoutMs: 5000, maxConcurrency: 2 };
    const p = runKind("heavy", { user: "go" }, { kinds: { light: target, heavy: target } as KindsConfig, selfMode: true, blockPaid: false, runCli: makeRunCliProcess(s.impl), envKeys: {}, defaultTimeoutMs: 5000 });
    await vi.waitFor(() => expect(s.children).toHaveLength(1));
    s.children[0].finish(0, cliName === "claude" ? JSON.stringify({ type: "result", result: "ok" }) : cliName === "cursor-agent" ? JSON.stringify({ result: "ok" }) : "ok");
    await expect(p).resolves.toMatchObject({ text: "ok" });
    expect(Object.keys(s.calls[0].options.env!).filter(KEYLIKE)).toEqual([]);
  });

  it("a real child (node -e) run through runCliProcess sees no key-like names", async () => {
    const out = await runCliProcess(process.execPath, ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env)))"], "", 10_000);
    const names = JSON.parse(out) as string[];
    expect(names).toContain("PATH");
    expect(names.filter(KEYLIKE)).toEqual([]);
    for (const name of Object.keys(SECRET_ENV)) if (name !== "LC_ALL") expect(names).not.toContain(name);
  });

  it("the capabilities CLI probe uses the same env", async () => {
    // `node --version` stands in for a CLI; the probe must still work with the scrubbed env.
    await expect(defaultProbeCli(process.execPath)).resolves.toBe(true);
  });
});

describe("stdin and exit detail", () => {
  it("ends stdin even when the stdin string is empty, so a CLI never waits on it", async () => {
    const s = fakeSpawn();
    const p = makeRunCliProcess(s.impl)("cursor-agent", ["-p"], "", 5000);
    s.children[0].finish(0, "out");
    await p;
    expect(s.children[0].stdin.end).toHaveBeenCalledTimes(1);
    expect(s.children[0].stdin.end).toHaveBeenCalledWith("");
  });

  it("a non-zero exit with empty stderr reports the first 300 chars of stdout, ANSI stripped", async () => {
    const s = fakeSpawn();
    const p = makeRunCliProcess(s.impl)("cursor-agent", [], "", 5000);
    s.children[0].finish(1, "\u001b[31mNot signed in\u001b[0m" + "x".repeat(400));
    const e = (await p.catch((err) => err)) as CliExitError;
    expect(e.message.startsWith("cursor-agent exited 1: Not signed in")).toBe(true);
    expect(e.message).not.toContain("\u001b");
    expect(e.message.length).toBeLessThanOrEqual("cursor-agent exited 1: ".length + 300);
  });

  it("a long stderr reports its last 300 chars, where the real error is (codex prints a banner first)", async () => {
    const s = fakeSpawn();
    const p = makeRunCliProcess(s.impl)("codex", [], "", 5000);
    s.children[0].finish(1, "", "BANNER " + "b".repeat(500) + "\nERROR: model not supported");
    const e = (await p.catch((err) => err)) as CliExitError;
    expect(e.message).toContain("ERROR: model not supported");
    expect(e.message).not.toContain("BANNER");
    expect(e.message.length).toBeLessThanOrEqual("codex exited 1: ".length + 300);
  });

  it("runForOutput keeps the stderr tail in exit.stderr", async () => {
    const e = new CliExitError("codex", 1, "", "BANNER " + "b".repeat(500) + "\nERROR: boom");
    const { exit } = await runForOutput(Promise.reject(e));
    expect(exit.stderr.endsWith("ERROR: boom")).toBe(true);
    expect(exit.stderr).not.toContain("BANNER");
  });

  it("runForOutput puts that detail into exit.stderr when stderr is empty", async () => {
    const e = new CliExitError("cursor-agent", 1, "\u001b[1mSign in\u001b[0m", "");
    const { exit } = await runForOutput(Promise.reject(e));
    expect(exit.stderr).toBe("Sign in");
  });
});

describe("timeouts", () => {
  it("sends SIGTERM, then SIGKILL after the grace, and rejects only when the child closes", async () => {
    vi.useFakeTimers();
    const s = fakeSpawn();
    const p = makeRunCliProcess(s.impl)("codex", [], "", 1000);
    let settled = false;
    p.catch(() => {}).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.children[0].signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS - 1);
    expect(s.children[0].signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.children[0].signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(settled).toBe(false);
    s.children[0].finish(null);
    await expect(p).rejects.toBeInstanceOf(CliTimeoutError);
  });

  it("a child that exits on SIGTERM gets no SIGKILL", async () => {
    vi.useFakeTimers();
    const s = fakeSpawn();
    const p = makeRunCliProcess(s.impl)("codex", [], "", 1000);
    const assertion = expect(p).rejects.toBeInstanceOf(CliTimeoutError);
    await vi.advanceTimersByTimeAsync(1000);
    s.children[0].finish(null);
    await assertion;
    await vi.advanceTimersByTimeAsync(CLI_KILL_GRACE_MS * 2);
    expect(s.children[0].signals).toEqual(["SIGTERM"]);
  });

  it("the kind's limiter slot stays taken until the timed-out child has exited", async () => {
    vi.useFakeTimers();
    const s = fakeSpawn();
    const target: CliTarget = { type: "cli", cli: "codex", timeoutMs: 1000, maxConcurrency: 1 };
    const deps = { kinds: { light: target, heavy: target } as KindsConfig, selfMode: true, blockPaid: false, runCli: makeRunCliProcess(s.impl), envKeys: {}, defaultTimeoutMs: 5000 };
    const first = runKind("heavy", { user: "one" }, deps);
    const firstDone = expect(first).rejects.toMatchObject({ code: "TARGET_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(0);
    const second = runKind("heavy", { user: "two", timeoutMs: 60_000 }, deps);
    await vi.advanceTimersByTimeAsync(1000 + CLI_KILL_GRACE_MS);
    // First child was signalled but has not exited: the second must not have started.
    expect(s.children).toHaveLength(1);
    s.children[0].finish(null);
    await firstDone;
    await vi.advanceTimersByTimeAsync(0);
    expect(s.children).toHaveLength(2);
    s.children[1].finish(0, "two-ok");
    await expect(second).resolves.toMatchObject({ text: "two-ok" });
  });
});

describe("exit codes", () => {
  it("exit 0 resolves with stdout", async () => {
    const s = fakeSpawn();
    const p = makeRunCliProcess(s.impl)("codex", [], "", 5000);
    s.children[0].finish(0, "answer");
    await expect(p).resolves.toBe("answer");
  });

  it("a non-zero exit rejects with CliExitError carrying code, stdout and stderr, even with stdout", async () => {
    const s = fakeSpawn();
    const p = makeRunCliProcess(s.impl)("codex", [], "", 5000);
    s.children[0].finish(2, "partial answ", "boom");
    const e = await p.catch((err) => err);
    expect(e).toBeInstanceOf(CliExitError);
    expect(e).toMatchObject({ code: 2, stdout: "partial answ", stderr: "boom" });
    expect(e.message).toBe("codex exited 2: boom");
  });

  it("codex kind: non-zero exit with partial stdout is an error, not a 200 answer", async () => {
    const s = fakeSpawn();
    const target: CliTarget = { type: "cli", cli: "codex", timeoutMs: 5000, maxConcurrency: 2 };
    const p = runKind("heavy", { user: "go" }, { kinds: { light: target, heavy: target } as KindsConfig, selfMode: true, blockPaid: false, runCli: makeRunCliProcess(s.impl), envKeys: {}, defaultTimeoutMs: 5000 });
    await vi.waitFor(() => expect(s.children).toHaveLength(1));
    s.children[0].finish(1, "partial answ", "stream error");
    await expect(p).rejects.toMatchObject({ status: 502, code: "PROVIDER_ERROR", message: expect.stringContaining("codex exited 1: stream error") });
  });

  it("claude kind: non-zero exit with a success result envelope is still the answer", async () => {
    const s = fakeSpawn();
    const target: CliTarget = { type: "cli", cli: "claude", timeoutMs: 5000, maxConcurrency: 2 };
    const p = runKind("heavy", { user: "go" }, { kinds: { light: target, heavy: target } as KindsConfig, selfMode: true, blockPaid: false, runCli: makeRunCliProcess(s.impl), envKeys: {}, defaultTimeoutMs: 5000 });
    await vi.waitFor(() => expect(s.children).toHaveLength(1));
    s.children[0].finish(1, JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "fine" }), "noise");
    await expect(p).resolves.toMatchObject({ text: "fine" });
  });

  it("claude kind: non-zero exit with no result envelope is an error naming the exit", async () => {
    const s = fakeSpawn();
    const target: CliTarget = { type: "cli", cli: "claude", timeoutMs: 5000, maxConcurrency: 2 };
    const p = runKind("heavy", { user: "go" }, { kinds: { light: target, heavy: target } as KindsConfig, selfMode: true, blockPaid: false, runCli: makeRunCliProcess(s.impl), envKeys: {}, defaultTimeoutMs: 5000 });
    await vi.waitFor(() => expect(s.children).toHaveLength(1));
    s.children[0].finish(1, "", "Not logged in");
    await expect(p).rejects.toMatchObject({ code: "PROVIDER_ERROR", message: expect.stringContaining("claude exited 1: Not logged in") });
  });
});
