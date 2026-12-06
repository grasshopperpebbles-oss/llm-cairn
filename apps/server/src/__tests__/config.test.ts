import { describe, it, expect } from "vitest";
import { legacyEnvWarning, loadGatewayConfig, parseApiKeys, parseFlag, GatewayConfigError } from "../config.js";

const K1 = "a1".repeat(20);
const K2 = "b2".repeat(20);

describe("parseApiKeys repeated keys", () => {
  it.each([
    ["two names", `a:${K1},b:${K1}`],
    ["named and bare", `a:${K1},${K1}`],
    ["bare twice", `${K1},${K1}`],
  ])("rejects the same key under %s without echoing it", (_n, raw) => {
    let err: unknown;
    try { parseApiKeys(raw); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(GatewayConfigError);
    expect((err as Error).message).toMatch(/repeats the key in entry 1/);
    expect((err as Error).message).not.toContain(K1);
  });
});

describe("parseApiKeys", () => {
  it("trims whitespace, skips empty entries, and reads name:key", () => {
    expect(parseApiKeys(` ${K1} , worker-a:${K2} ,`)).toEqual([{ key: K1 }, { name: "worker-a", key: K2 }]);
  });

  it("returns [] for unset or blank input", () => {
    expect(parseApiKeys(undefined)).toEqual([]);
    expect(parseApiKeys("  , ,")).toEqual([]);
  });

  it("splits on the first colon only, so a key may contain a colon", () => {
    const key = `${"x".repeat(20)}:${"y".repeat(20)}`;
    expect(parseApiKeys(`svc:${key}`)).toEqual([{ name: "svc", key }]);
  });

  it("treats ab:cd... as named when the prefix is a valid name", () => {
    const rest = "c".repeat(40);
    expect(parseApiKeys(`ab:${rest}`)).toEqual([{ name: "ab", key: rest }]);
  });

  it("treats a token whose prefix is not a valid name as a bare key", () => {
    const token = `Zx+9:${"q".repeat(40)}`;
    expect(parseApiKeys(token)).toEqual([{ key: token }]);
  });

  it("rejects a key under 32 characters without echoing it", () => {
    const short = "short-secret-value";
    let err: unknown;
    try { parseApiKeys(`ok:${short}`); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(GatewayConfigError);
    const msg = (err as Error).message;
    expect(msg).toContain("LLM_CAIRN_API_KEYS");
    expect(msg).toContain("32");
    expect(msg).not.toContain(short);
  });

  it("rejects duplicate names, naming the duplicate", () => {
    expect(() => parseApiKeys(`dup:${K1},dup:${K2}`)).toThrowError(/dup/);
    expect(() => parseApiKeys(`dup:${K1},dup:${K2}`)).toThrowError(GatewayConfigError);
  });
});

describe("parseFlag", () => {
  it.each(["1", "true", "yes", "on", "TRUE", "Yes"])("accepts %s as true", (v) => {
    expect(parseFlag("X", v, false)).toBe(true);
  });
  it.each(["0", "false", "no", "off", "OFF"])("accepts %s as false", (v) => {
    expect(parseFlag("X", v, true)).toBe(false);
  });
  it("uses the fallback when unset or blank", () => {
    expect(parseFlag("X", undefined, true)).toBe(true);
    expect(parseFlag("X", "", false)).toBe(false);
  });
  it("rejects anything else, naming the variable", () => {
    expect(() => parseFlag("LLM_CAIRN_SELF", "maybe", true)).toThrowError(/LLM_CAIRN_SELF/);
    expect(() => parseFlag("LLM_CAIRN_SELF", "maybe", true)).toThrowError(GatewayConfigError);
  });
});

describe("loadGatewayConfig", () => {
  it("fails when no keys are set, naming LLM_CAIRN_API_KEYS", () => {
    expect(() => loadGatewayConfig({})).toThrowError(/LLM_CAIRN_API_KEYS/);
    expect(() => loadGatewayConfig({})).toThrowError(GatewayConfigError);
  });

  it("names both variables for an upgrader with only LLM_ENGINE_SERVICE_KEY", () => {
    const old = "x".repeat(40);
    let err: unknown;
    try { loadGatewayConfig({ LLM_ENGINE_SERVICE_KEY: old }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(GatewayConfigError);
    const msg = (err as Error).message;
    expect(msg).toContain("LLM_ENGINE_SERVICE_KEY");
    expect(msg).toContain("LLM_CAIRN_API_KEYS");
    expect(msg).not.toContain(old);
  });

  it("does not read the old key when the new one is set", () => {
    const cfg = loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_ENGINE_SERVICE_KEY: "z".repeat(40) });
    expect(cfg.apiKeys).toEqual([{ key: K1 }]);
  });

  it("defaults: self on, guard off, 60s self timeout, port 3000", () => {
    expect(loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1 })).toEqual({
      apiKeys: [{ key: K1 }], blockLiveApi: false, self: true, selfTimeoutMs: 60000, maxCli: undefined, cliWaitMs: 60000, defaultTimeoutMs: 30000, port: 3000,
      host: undefined, upstreamUrl: undefined, selfHosts: [],
    });
  });

  it("LLM_CAIRN_HOST is read", () => {
    expect(loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1 }).host).toBeUndefined();
    expect(loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_HOST: "127.0.0.1" }).host).toBe("127.0.0.1");
    expect(loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_HOST: "  " }).host).toBeUndefined();
  });

  it("LLM_CAIRN_UPSTREAM_URL is read, unset or blank means off", () => {
    const base = { LLM_CAIRN_API_KEYS: K1 };
    expect(loadGatewayConfig(base).upstreamUrl).toBeUndefined();
    expect(loadGatewayConfig({ ...base, LLM_CAIRN_UPSTREAM_URL: "  " }).upstreamUrl).toBeUndefined();
    expect(loadGatewayConfig({ ...base, LLM_CAIRN_UPSTREAM_URL: " http://10.0.0.5:3000/ " }).upstreamUrl).toBe("http://10.0.0.5:3000");
  });

  it("rejects an LLM_CAIRN_UPSTREAM_URL that is not http(s), naming the variable", () => {
    expect(() => loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_UPSTREAM_URL: "not a url" })).toThrowError(/LLM_CAIRN_UPSTREAM_URL/);
    expect(() => loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_UPSTREAM_URL: "ftp://x" })).toThrowError(GatewayConfigError);
  });

  it("rejects an LLM_CAIRN_UPSTREAM_URL with credentials, a query or a fragment, without printing it", () => {
    for (const bad of ["http://user:secretpw@10.0.0.5:3000", "http://user@10.0.0.5:3000", "http://10.0.0.5:3000/?a=1", "http://10.0.0.5:3000/#x"]) {
      let err: unknown;
      try { loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_UPSTREAM_URL: bad }); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(GatewayConfigError);
      expect((err as Error).message).toMatch(/LLM_CAIRN_UPSTREAM_URL/);
      expect((err as Error).message).not.toContain("secretpw");
    }
  });

  it("keeps an LLM_CAIRN_UPSTREAM_URL path, trailing slashes dropped", () => {
    expect(loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_UPSTREAM_URL: "https://gw.example/llm/" }).upstreamUrl).toBe("https://gw.example/llm");
  });

  it("LLM_CAIRN_SELF_HOSTS is read as lowercase host names; unset or blank means none", () => {
    const base = { LLM_CAIRN_API_KEYS: K1 };
    expect(loadGatewayConfig(base).selfHosts).toEqual([]);
    expect(loadGatewayConfig({ ...base, LLM_CAIRN_SELF_HOSTS: " " }).selfHosts).toEqual([]);
    expect(loadGatewayConfig({ ...base, LLM_CAIRN_SELF_HOSTS: " Host.Containers.Test , ,gateway.internal" }).selfHosts).toEqual(["host.containers.test", "gateway.internal"]);
  });

  it.each(["host.containers.test:3000", "http://host.containers.test", "a b", "x/y"])("rejects LLM_CAIRN_SELF_HOSTS entry %j", (bad) => {
    expect(() => loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_SELF_HOSTS: bad })).toThrowError(/LLM_CAIRN_SELF_HOSTS/);
  });

  it("LLM_CAIRN_SELF=0 turns self off", () => {
    expect(loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_SELF: "0" }).self).toBe(false);
  });

  it("LLM_CAIRN_BLOCK_LIVE_API=1 turns the guard on", () => {
    expect(loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_BLOCK_LIVE_API: "1" }).blockLiveApi).toBe(true);
  });

  it("reads port and self timeout", () => {
    const cfg = loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, PORT: "4100", LLM_CAIRN_SELF_TIMEOUT_MS: "5000" });
    expect(cfg.port).toBe(4100);
    expect(cfg.selfTimeoutMs).toBe(5000);
  });

  it("LLM_CAIRN_MAX_CLI and LLM_CAIRN_CLI_WAIT_MS are read, 0 means unlimited", () => {
    const base = { LLM_CAIRN_API_KEYS: K1 };
    expect(loadGatewayConfig(base)).toMatchObject({ maxCli: undefined, cliWaitMs: 60000 });
    expect(loadGatewayConfig({ ...base, LLM_CAIRN_MAX_CLI: "2", LLM_CAIRN_CLI_WAIT_MS: "1500" })).toMatchObject({ maxCli: 2, cliWaitMs: 1500 });
    expect(loadGatewayConfig({ ...base, LLM_CAIRN_MAX_CLI: "0" }).maxCli).toBeUndefined();
    expect(() => loadGatewayConfig({ ...base, LLM_CAIRN_MAX_CLI: "x" })).toThrowError(/LLM_CAIRN_MAX_CLI/);
  });

  it("rejects a non-numeric port or timeout, naming the variable", () => {
    expect(() => loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, PORT: "abc" })).toThrowError(/PORT/);
    expect(() => loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_SELF_TIMEOUT_MS: "-1" })).toThrowError(/LLM_CAIRN_SELF_TIMEOUT_MS/);
  });

  it("reads DEFAULT_TIMEOUT_MS, treats empty as unset, and validates it like PORT", () => {
    expect(loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, DEFAULT_TIMEOUT_MS: "5000" }).defaultTimeoutMs).toBe(5000);
    expect(loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, DEFAULT_TIMEOUT_MS: "" }).defaultTimeoutMs).toBe(30000);
    for (const v of ["abc", "0", "-1", "1e3"]) {
      expect(() => loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, DEFAULT_TIMEOUT_MS: v })).toThrowError(/DEFAULT_TIMEOUT_MS/);
    }
  });

  it("a bad flag fails startup naming the variable", () => {
    expect(() => loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_BLOCK_LIVE_API: "maybe" })).toThrowError(/LLM_CAIRN_BLOCK_LIVE_API/);
  });

  it.each(["0x10", "1e3", "70000", "0", "-1", "3000.5", "80 80"])("rejects PORT %s, naming PORT", (v) => {
    expect(() => loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, PORT: v })).toThrowError(/PORT/);
  });

  it.each(["0x10", "1e3", "0", "-5"])("rejects LLM_CAIRN_SELF_TIMEOUT_MS %s", (v) => {
    expect(() => loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, LLM_CAIRN_SELF_TIMEOUT_MS: v })).toThrowError(/LLM_CAIRN_SELF_TIMEOUT_MS/);
  });

  it("accepts PORT 1 and 65535, and trims whitespace", () => {
    expect(loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, PORT: " 65535 " }).port).toBe(65535);
    expect(loadGatewayConfig({ LLM_CAIRN_API_KEYS: K1, PORT: "1" }).port).toBe(1);
  });
});

describe("legacy variable warning", () => {
  it("is undefined when no legacy variable is present", () => {
    expect(legacyEnvWarning({ LLM_CAIRN_API_KEYS: K1, PATH: "/bin" })).toBeUndefined();
  });

  it("names each legacy variable and its replacement, in one line, never a value", () => {
    const secret = "do-not-print-this-value";
    const line = legacyEnvWarning({ LLM_ENGINE_ALLOW_SELF: secret, LLM_ENGINE_ALLOW_LIVE_API: "1", LLM_ENGINE_SERVICE_KEY: secret, LLM_ENGINE_OTHER: "x", LLM_CAIRN_SELF: "1" })!;
    expect(line.startsWith("[config] WARNING")).toBe(true);
    expect(line).not.toContain("\n");
    expect(line).toContain("LLM_ENGINE_ALLOW_SELF (use LLM_CAIRN_SELF)");
    expect(line).toContain("LLM_ENGINE_ALLOW_LIVE_API (use LLM_CAIRN_BLOCK_LIVE_API");
    expect(line).toContain("LLM_ENGINE_SERVICE_KEY (use LLM_CAIRN_API_KEYS)");
    expect(line).toContain("LLM_ENGINE_OTHER (no replacement)");
    expect(line).not.toContain(secret);
    expect(line).not.toContain("x)");
  });
});
