import { describe, it, expect } from "vitest";
import { makeCliSlots, CliBusyError } from "../lib/cli/cliSlots.js";

const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const far = () => Date.now() + 60_000;

describe("makeCliSlots", () => {
  it("with max 2 a third call waits until one finishes", async () => {
    const slots = makeCliSlots(2, 5000);
    const a = gate(), b = gate();
    const log: string[] = [];
    const run = (n: string, g?: ReturnType<typeof gate>) => slots(far(), async () => { log.push(`start ${n}`); await g?.p; return n; });
    const p1 = run("1", a), p2 = run("2", b), p3 = run("3");
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual(["start 1", "start 2"]);
    a.open();
    expect(await p3).toBe("3");
    expect(log).toEqual(["start 1", "start 2", "start 3"]);
    b.open();
    await Promise.all([p1, p2]);
  });

  it("a call that can't get a slot within waitMs rejects with CliBusyError and never runs fn", async () => {
    const slots = makeCliSlots(1, 20);
    const g = gate();
    const held = slots(far(), () => g.p);
    let ran = false;
    await expect(slots(far(), async () => { ran = true; })).rejects.toBeInstanceOf(CliBusyError);
    expect(ran).toBe(false);
    g.open();
    await held;
  });

  it("unset max is unlimited", async () => {
    const slots = makeCliSlots(undefined, 20);
    const g = gate();
    const all = Array.from({ length: 5 }, () => slots(far(), () => g.p.then(() => 1)));
    g.open();
    expect(await Promise.all(all)).toEqual([1, 1, 1, 1, 1]);
  });
});
