export class LimiterTimeoutError extends Error {
  constructor() {
    super("Timed out waiting for a free slot");
    this.name = "LimiterTimeoutError";
  }
}

interface Waiter { start: () => void; timer: ReturnType<typeof setTimeout> }

/**
 * Caps concurrent runs. A call that cannot get a slot before `deadlineMs` (absolute epoch ms) rejects with
 * LimiterTimeoutError and never runs. `undefined` max means unlimited.
 */
export type Limiter = {
  <T>(deadlineMs: number, fn: () => Promise<T>): Promise<T>;
  /** Takes a slot until the returned function runs. A stream holds the slot until the client is done. */
  occupy(deadlineMs: number): Promise<() => void>;
};

export function makeLimiter(max: number | undefined): Limiter {
  let running = 0;
  const queue: Waiter[] = [];

  const release = () => {
    running--;
    const next = queue.shift();
    if (next) { clearTimeout(next.timer); running++; next.start(); }
  };

  const take = (deadlineMs: number) => {
    if (max === undefined || running < max) {
      running++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        start: resolve,
        timer: setTimeout(() => {
          const i = queue.indexOf(waiter);
          if (i >= 0) queue.splice(i, 1);
          reject(new LimiterTimeoutError());
        }, Math.max(0, deadlineMs - Date.now())),
      };
      queue.push(waiter);
    }).then(() => { /* start() already incremented via the release handoff */ });
  };

  const limit = (async function limit<T>(deadlineMs: number, fn: () => Promise<T>): Promise<T> {
    await take(deadlineMs);
    try {
      return await fn();
    } finally {
      release();
    }
  }) as Limiter;

  limit.occupy = async (deadlineMs: number) => {
    await take(deadlineMs);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  };
  return limit;
}
