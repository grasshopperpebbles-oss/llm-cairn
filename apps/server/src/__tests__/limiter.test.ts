import { describe, it, expect, vi, afterEach } from "vitest";
import { makeLimiter, LimiterTimeoutError } from "../lib/kinds/limiter.js";
import * as E from "../lib/kinds/errors.js";

afterEach(() => vi.useRealTimers());

const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

describe("makeLimiter", () => {
  it("third call waits while two run", async () => {
    const limit = makeLimiter(2);
    const g = gate();
    const started: number[] = [];
    const job = (n: number) => limit(Date.now() + 60_000, async () => { started.push(n); await g.p; return n; });
    const all = [job(1), job(2), job(3)];
    await Promise.resolve(); await Promise.resolve();
    expect(started).toEqual([1, 2]);
    g.open();
    expect(await Promise.all(all)).toEqual([1, 2, 3]);
    expect(started).toEqual([1, 2, 3]);
  });

  it("queued call past its deadline rejects with LimiterTimeoutError and never runs fn", async () => {
    vi.useFakeTimers();
    const limit = makeLimiter(1);
    const g = gate();
    const first = limit(Date.now() + 60_000, () => g.p);
    const fn = vi.fn(async () => "late");
    const queued = limit(Date.now() + 1_000, fn);
    const assertion = expect(queued).rejects.toBeInstanceOf(LimiterTimeoutError);
    await vi.advanceTimersByTimeAsync(1_001);
    await assertion;
    g.open();
    await first;
    expect(fn).not.toHaveBeenCalled();
  });

  it("undefined max means unlimited", async () => {
    const limit = makeLimiter(undefined);
    const g = gate();
    let running = 0;
    const jobs = Array.from({ length: 10 }, () => limit(Date.now() + 60_000, async () => { running++; await g.p; }));
    await Promise.resolve();
    expect(running).toBe(10);
    g.open();
    await Promise.all(jobs);
  });
});

describe("KindError builders", () => {
  it("produce the documented error messages", () => {
    const t = E.timedOut("heavy", 240, "the claude CLI");
    expect([t.status, t.code, t.message]).toEqual([504, "TARGET_TIMEOUT", "Heavy job timed out after 240 s on the claude CLI."]);
    const n = E.cliNotFound("heavy", "claude");
    expect([n.status, n.code, n.message]).toEqual([502, "TARGET_UNREACHABLE", "Heavy jobs go to the claude CLI, which is not installed or not on PATH."]);
    const u = E.unreachable("light", "local-model at http://lm-host.local:1234/v1", "Start LM Studio on that host.");
    expect([u.status, u.code, u.message]).toEqual([502, "TARGET_UNREACHABLE", "Light jobs go to local-model at http://lm-host.local:1234/v1, which did not answer. Start LM Studio on that host."]);
    const m = E.modelUnavailable("light", "local-model", "LM Studio at http://h:1234/v1");
    expect([m.status, m.code]).toEqual([502, "TARGET_MODEL_UNAVAILABLE"]);
    expect(m.message).toContain("has no model local-model");
    expect([E.providerError("heavy", "the claude CLI", "Not logged in").code, E.providerError("heavy", "the claude CLI", "x").status]).toEqual(["PROVIDER_ERROR", 502]);
    expect(E.providerError("heavy", "the claude CLI", "Not logged in").message).toContain("Not logged in");
    expect([E.badJson("light", "local-model").status, E.badJson("light", "local-model").code]).toEqual([502, "BAD_JSON"]);
    expect([E.imagesUnsupported("heavy", "the cursor-agent CLI").status, E.imagesUnsupported("heavy", "x").code]).toEqual([400, "IMAGES_UNSUPPORTED"]);
    expect([E.selfOnly("heavy", "claude").status, E.selfOnly("heavy", "claude").code]).toEqual([403, "SELF_ONLY_TARGET"]);
    const p = E.promptTooLarge("heavy", "cursor-agent", 100000);
    expect([p.status, p.code]).toEqual([400, "PROMPT_TOO_LARGE_FOR_TARGET"]);
    expect(p.message).toContain("100000");
    expect(t).toBeInstanceOf(E.KindError);
  });
});
