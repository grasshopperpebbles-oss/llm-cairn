import { describe, it, expect } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { serve } from "./helpers/serve.js";

const listen = (s: Server, port: number, host?: string) =>
  new Promise<void>((resolve, reject) => { s.once("error", reject); s.listen(port, host, () => resolve()); });

describe("serve (test HTTP helper)", () => {
  it("answers from the app it was given, bound to 127.0.0.1", async () => {
    const app = express();
    app.get("/who", (_req, res) => { res.json({ me: true }); });
    const agent = await serve(app);
    const r = await agent.get("/who");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ me: true });
    expect(r.request.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/who$/);
  });

  it("relies on a 127.0.0.1 bind refusing a port another server already holds there", async () => {
    // supertest's request(app) binds the wildcard address, which macOS lets share a port another process holds on
    // 127.0.0.1; its 127.0.0.1 request then reaches that process. A loopback bind cannot share.
    const decoy = createServer((_q, r) => { r.statusCode = 404; r.end(); });
    await listen(decoy, 0, "127.0.0.1");
    const port = (decoy.address() as AddressInfo).port;
    try {
      await expect(listen(createServer(), port, "127.0.0.1")).rejects.toMatchObject({ code: "EADDRINUSE" });
    } finally {
      decoy.close();
    }
  });
});
