/**
 * Health probe for an upstream llm-cairn (LLM_CAIRN_UPSTREAM_URL). The upstream counts as up when GET <url>/health
 * answers 200 with { ok: true, service: "llm-cairn" } within timeoutMs. The result is kept for cacheMs, so a busy
 * gateway probes at most once per period; concurrent callers share one probe in flight.
 */
export interface UpstreamProbeOptions {
  timeoutMs?: number;
  cacheMs?: number;
  fetchImpl?: typeof fetch;
}

export type UpstreamProbe = (() => Promise<boolean>) & {
  /** Record the upstream as down for the cache period (a forward could not connect). */
  markDown(): void;
};

export function makeUpstreamProbe(url: string, opts: UpstreamProbeOptions = {}): UpstreamProbe {
  const timeoutMs = opts.timeoutMs ?? 2000;
  const cacheMs = opts.cacheMs ?? 10_000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const healthUrl = `${url.replace(/\/+$/, "")}/health`;
  let cached: { up: boolean; at: number } | undefined;
  let inFlight: Promise<boolean> | undefined;

  async function check(): Promise<boolean> {
    try {
      const res = await fetchImpl(healthUrl, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return false;
      }
      const body = (await res.json()) as { ok?: unknown; service?: unknown } | null;
      return body?.ok === true && body?.service === "llm-cairn";
    } catch {
      return false;
    }
  }

  const probe = (async () => {
    if (cached && Date.now() - cached.at < cacheMs) return cached.up;
    if (!inFlight) {
      inFlight = check().then((up) => {
        cached = { up, at: Date.now() };
        inFlight = undefined;
        return up;
      });
    }
    return inFlight;
  }) as UpstreamProbe;
  probe.markDown = () => {
    cached = { up: false, at: Date.now() };
  };
  return probe;
}
