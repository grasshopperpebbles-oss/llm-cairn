import { CliAbortedError } from "./adapter.js";
import { LimiterTimeoutError, makeLimiter } from "../kinds/limiter.js";

/** Thrown when every CLI slot stayed taken until the wait ran out. The call never ran. */
export class CliBusyError extends Error {
  constructor() {
    super("The gateway is busy; try again shortly");
    this.name = "CliBusyError";
  }
}

/** Runs `fn` once a CLI slot is free. Waits no longer than `deadlineMs` (absolute epoch ms) or the configured wait.
 * When `signal` aborts while waiting, `fn` never runs (CliAbortedError) and the slot passes on. */
export type CliSlots = <T>(deadlineMs: number, fn: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

/**
 * One limit shared by every path that starts a CLI process. `undefined` max means unlimited.
 * A wait past min(deadlineMs, now + waitMs) rejects with CliBusyError and never runs `fn`.
 */
export function makeCliSlots(max: number | undefined, waitMs: number): CliSlots {
  const limit = makeLimiter(max);
  return async function cliSlots<T>(deadlineMs: number, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let started = false;
    try {
      return await limit(Math.min(deadlineMs, Date.now() + waitMs), () => {
        if (signal?.aborted) throw new CliAbortedError();
        started = true;
        return fn();
      });
    } catch (e) {
      if (!started && e instanceof LimiterTimeoutError) throw new CliBusyError();
      throw e;
    }
  };
}
