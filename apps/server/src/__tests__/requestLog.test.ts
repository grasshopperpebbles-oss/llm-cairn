import { describe, it, expect, vi } from "vitest";
import express from "express";
import { serve } from "./helpers/serve.js";
import { makeServiceAuth } from "../middleware/serviceAuth.js";
import { makeRequestLog } from "../middleware/requestLog.js";
import { makeLiveApiGuard } from "../middleware/liveApiGuard.js";

const KEY = "s".repeat(40);

function appWith(lines: string[]) {
  const app = express();
  app.use(express.json());
  app.use(makeServiceAuth([{ name: "reports", key: KEY }]), makeRequestLog((l) => lines.push(l)), makeLiveApiGuard(false));
  app.post("/v1/complete", (_req, res) => res.json({ ok: true }));
  return app;
}

describe("request log", () => {
  it("logs method, path without query, status, caller and duration, and never the key", async () => {
    const lines: string[] = [];
    const r = await (await serve(appWith(lines))).post("/v1/complete?x=secret").set("Authorization", `Bearer ${KEY}`).send({ mode: "mock", user: "hi" });
    expect(r.status).toBe(200);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toMatch(/^\[request\] POST \/v1\/complete 200 caller=reports \d+ms$/);
    expect(lines.join("")).not.toContain(KEY);
    expect(lines.join("")).not.toContain("secret");
  });

  it("does not log requests refused by auth, and names the caller in the blocked line", async () => {
    const lines: string[] = [];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = appWith(lines);
    const server = await serve(app);
    await server.post("/v1/complete").send({});
    expect(lines).toHaveLength(0);
    const blocked = await server.post("/v1/complete").set("Authorization", `Bearer ${KEY}`).send({ user: "hi" });
    expect(blocked.status).toBe(403);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toContain(" 403 caller=reports ");
    expect(err).toHaveBeenCalledWith(expect.stringContaining("caller=reports"));
    expect(String(err.mock.calls[0]![0])).not.toContain(KEY);
    err.mockRestore();
  });
});
