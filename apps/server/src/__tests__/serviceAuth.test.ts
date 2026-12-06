import { describe, it, expect } from "vitest";
import express from "express";
import cors from "cors";
import { serve } from "./helpers/serve.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";

const TEST_KEY = "X".repeat(40); // 40 chars, well over the 32-char minimum

function makeApp(serviceKey: string | undefined) {
  const app = express();
  app.use(makeServiceAuth(serviceKey ? [{ key: serviceKey }] : []));
  app.get("/protected", (_req, res) => res.json({ ok: true }));
  return app;
}

describe("serviceAuth middleware", () => {
  it("returns 401 when service key not configured at all", async () => {
    const app = makeApp(undefined);
    const r = await (await serve(app)).get("/protected");
    expect(r.status).toBe(401);
  });

  it("returns the not-configured message for an empty key list", async () => {
    const r = await (await serve(makeApp(undefined))).get("/protected").set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(401);
    expect(r.body.error).toBe("Service authentication is not configured.");
  });

  it("returns 401 when no Authorization header", async () => {
    const app = makeApp(TEST_KEY);
    const r = await (await serve(app)).get("/protected");
    expect(r.status).toBe(401);
    expect(r.body).toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("accepts valid Authorization Bearer header", async () => {
    const app = makeApp(TEST_KEY);
    const r = await (await serve(app)).get("/protected").set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });

  it("accepts valid X-Service-Key header", async () => {
    const app = makeApp(TEST_KEY);
    const r = await (await serve(app)).get("/protected").set("X-Service-Key", TEST_KEY);
    expect(r.status).toBe(200);
  });

  it("rejects wrong key", async () => {
    const app = makeApp(TEST_KEY);
    const wrong = "Y".repeat(40);
    const r = await (await serve(app)).get("/protected").set("Authorization", `Bearer ${wrong}`);
    expect(r.status).toBe(401);
  });

  it("uses constant-time compare (does not early-exit on prefix match)", async () => {
    // Behavioral test: rejecting all-wrong and rejecting almost-right both return 401.
    const app = makeApp(TEST_KEY);
    const almost = TEST_KEY.slice(0, -1) + "Y";
    const wholly = "Y".repeat(40);
    const r1 = await (await serve(app)).get("/protected").set("Authorization", `Bearer ${almost}`);
    const r2 = await (await serve(app)).get("/protected").set("Authorization", `Bearer ${wholly}`);
    expect(r1.status).toBe(401);
    expect(r2.status).toBe(401);
  });
});

describe("serviceAuth self key", () => {
  function makeSelfApp(allowSelf: boolean) {
    const app = express();
    app.use(makeServiceAuth([{ key: TEST_KEY }], { allowSelf }));
    app.get("/protected", (_req, res) => res.json({ self: res.locals.selfMode === true, caller: res.locals.caller }));
    return app;
  }

  it("accepts 'self' from this machine when enabled and marks the request", async () => {
    const r = await (await serve(makeSelfApp(true))).get("/protected").set("Authorization", "Bearer self");
    expect(r.status).toBe(200);
    expect(r.body.self).toBe(true);
  });

  it("refuses 'self' when not enabled", async () => {
    const r = await (await serve(makeSelfApp(false))).get("/protected").set("Authorization", "Bearer self");
    expect(r.status).toBe(401);
  });

  it("does not mark a request made with the real key", async () => {
    const r = await (await serve(makeSelfApp(true))).get("/protected").set("Authorization", `Bearer ${TEST_KEY}`);
    expect(r.status).toBe(200);
    expect(r.body.self).toBe(false);
  });
});

describe("serviceAuth key list", () => {
  const NAMED = "N".repeat(40);
  const UNNAMED = "U".repeat(40);
  function makeListApp() {
    const app = express();
    app.use(makeServiceAuth([{ name: "worker-a", key: NAMED }, { key: UNNAMED }]));
    app.get("/protected", (_req, res) => res.json({ caller: res.locals.caller }));
    return app;
  }

  it("authenticates each key by Bearer and X-Service-Key and names the caller", async () => {
    const c = await serve(makeListApp());
    const a = await c.get("/protected").set("Authorization", `Bearer ${NAMED}`);
    expect(a.status).toBe(200);
    expect(a.body.caller).toBe("worker-a");
    const b = await c.get("/protected").set("X-Service-Key", UNNAMED);
    expect(b.status).toBe(200);
    expect(b.body.caller).toMatch(/^key-[0-9a-f]{8}$/);
    const a2 = await c.get("/protected").set("X-Service-Key", NAMED);
    expect(a2.body.caller).toBe("worker-a");
    const b2 = await c.get("/protected").set("Authorization", `Bearer ${UNNAMED}`);
    expect(b2.body.caller).toMatch(/^key-[0-9a-f]{8}$/);
  });

  it("rejects a wrong key with UNAUTHORIZED", async () => {
    const r = await (await serve(makeListApp())).get("/protected").set("Authorization", `Bearer ${"W".repeat(40)}`);
    expect(r.status).toBe(401);
    expect(r.body.code).toBe("UNAUTHORIZED");
  });
});

describe("serviceAuth self safety", () => {
  function selfApp(allowSelf: boolean) {
    const app = express();
    app.use(makeServiceAuth([{ key: TEST_KEY }], { allowSelf }));
    app.get("/protected", (_req, res) => res.json({ caller: res.locals.caller, self: res.locals.selfMode === true }));
    return app;
  }

  it("passes 'self' from loopback with caller 'self'", async () => {
    const r = await (await serve(selfApp(true))).get("/protected").set("Authorization", "Bearer self");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ caller: "self", self: true });
  });

  it.each([
    ["X-Forwarded-For", "1.2.3.4"],
    ["Forwarded", "for=1.2.3.4"],
    ["X-Real-IP", "1.2.3.4"],
    ["x-forwarded-for", ""],
    ["X-REAL-IP", ""],
    ["FORWARDED", ""],
  ])("refuses 'self' carrying %s: %j", async (name, value) => {
    const r = await (await serve(selfApp(true))).get("/protected").set("Authorization", "Bearer self").set(name, value);
    expect(r.status).toBe(401);
  });

  it("still accepts a real key that carries X-Forwarded-For", async () => {
    const r = await (await serve(selfApp(true))).get("/protected").set("Authorization", `Bearer ${TEST_KEY}`).set("X-Forwarded-For", "1.2.3.4");
    expect(r.status).toBe(200);
  });

  it("refuses 'self' when allowSelf is false", async () => {
    const r = await (await serve(selfApp(false))).get("/protected").set("Authorization", "Bearer self");
    expect(r.status).toBe(401);
  });
});

describe("serviceAuth self: browser and DNS-rebinding checks", () => {
  function selfApp() {
    const app = express();
    app.use(cors());
    app.use(makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true }));
    app.all("/protected", (_req, res) => res.json({ self: res.locals.selfMode === true }));
    return app;
  }
  const getSelf = async (headers: Record<string, string>) => {
    let req = (await serve(selfApp())).get("/protected").set("Authorization", "Bearer self");
    for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
    return req;
  };

  it("refuses 'self' with a non-loopback Origin even on a loopback socket", async () => {
    expect((await getSelf({ Origin: "https://evil.example" })).status).toBe(401);
    expect((await getSelf({ Origin: "http://localhost.evil.example" })).status).toBe(401);
    expect((await getSelf({ Origin: "null" })).status).toBe(401);
  });

  it("refuses 'self' when Sec-Fetch-Site is cross-site or same-site", async () => {
    expect((await getSelf({ "Sec-Fetch-Site": "cross-site" })).status).toBe(401);
    expect((await getSelf({ "Sec-Fetch-Site": "same-site" })).status).toBe(401);
  });

  it("accepts 'self' with Sec-Fetch-Site same-origin or none", async () => {
    expect((await getSelf({ "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    expect((await getSelf({ "Sec-Fetch-Site": "none" })).status).toBe(200);
  });

  it("refuses 'self' when the Host is not a loopback name (DNS rebinding)", async () => {
    expect((await getSelf({ Host: "evil.example:3000" })).status).toBe(401);
    expect((await getSelf({ Host: "localhost.evil.example" })).status).toBe(401);
  });

  it.each(["localhost:3000", "localhost", "127.0.0.1:3000", "[::1]:3000", "[::1]"])("accepts 'self' with Host %s and no Origin", async (host) => {
    expect((await getSelf({ Host: host })).status).toBe(200);
  });

  it.each(["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173", "https://localhost", "http://localhost"])(
    "accepts 'self' with loopback Origin %s",
    async (origin) => {
      expect((await getSelf({ Origin: origin })).status).toBe(200);
    },
  );

  it("still accepts a real key from any Origin and Host (CORS stays open)", async () => {
    const r = await (await serve(selfApp())).get("/protected").set("Authorization", `Bearer ${TEST_KEY}`).set("Origin", "https://app.example").set("Host", "gateway.example");
    expect(r.status).toBe(200);
    expect(r.headers["access-control-allow-origin"]).toBe("*");
  });

  it("answers a cross-origin preflight, but the actual self request is still refused", async () => {
    const server = await serve(selfApp());
    const pre = await server.options("/protected").set("Origin", "https://evil.example").set("Access-Control-Request-Method", "GET").set("Access-Control-Request-Headers", "authorization");
    expect(pre.status).toBe(204);
    const actual = await server.get("/protected").set("Authorization", "Bearer self").set("Origin", "https://evil.example");
    expect(actual.status).toBe(401);
  });
});

describe("serviceAuth self: extra Host names (LLM_CAIRN_SELF_HOSTS)", () => {
  function selfApp(selfHosts?: string[]) {
    const app = express();
    app.use(makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true, selfHosts }));
    app.get("/protected", (_req, res) => res.json({ self: res.locals.selfMode === true }));
    return app;
  }
  const getSelf = async (app: express.Express, host: string) => (await serve(app)).get("/protected").set("Authorization", "Bearer self").set("Host", host);

  it("unset: a container host name is refused, as before", async () => {
    expect((await getSelf(selfApp(), "host.containers.test:3000")).status).toBe(401);
    expect((await getSelf(selfApp([]), "host.containers.test:3000")).status).toBe(401);
  });

  it("set: a listed Host is accepted from a loopback socket, with or without a port, any case", async () => {
    const app = selfApp(["host.containers.test"]);
    expect((await getSelf(app, "host.containers.test:3000")).status).toBe(200);
    expect((await getSelf(app, "HOST.containers.test")).status).toBe(200);
    expect((await getSelf(app, "localhost:3000")).status).toBe(200);
  });

  it("set: a Host not on the list is still refused", async () => {
    const app = selfApp(["host.containers.test"]);
    expect((await getSelf(app, "evil.example:3000")).status).toBe(401);
    expect((await getSelf(app, "host.containers.test.evil.example")).status).toBe(401);
  });

  it("set: proxy headers and browser checks still refuse", async () => {
    const app = selfApp(["host.containers.test"]);
    const s = await serve(app);
    expect((await s.get("/protected").set("Authorization", "Bearer self").set("Host", "host.containers.test").set("X-Forwarded-For", "1.2.3.4")).status).toBe(401);
    expect((await s.get("/protected").set("Authorization", "Bearer self").set("Host", "host.containers.test").set("Origin", "http://host.containers.test")).status).toBe(401);
    expect((await s.get("/protected").set("Authorization", "Bearer self").set("Host", "host.containers.test").set("Sec-Fetch-Site", "cross-site")).status).toBe(401);
  });

  it("set: the socket must still be loopback", async () => {
    const req = { header: (n: string) => (n.toLowerCase() === "authorization" ? "Bearer self" : n.toLowerCase() === "host" ? "host.containers.test:3000" : undefined), headers: { host: "host.containers.test:3000", authorization: "Bearer self" }, socket: { remoteAddress: "192.168.65.1" } };
    let status = 0;
    const res = { locals: {} as Record<string, unknown>, status(c: number) { status = c; return this; }, json() { return this; } };
    let passed = false;
    makeServiceAuth([{ key: TEST_KEY }], { allowSelf: true, selfHosts: ["host.containers.test"] })(req as never, res as never, () => { passed = true; });
    expect(passed).toBe(false);
    expect(status).toBe(401);
  });
});
