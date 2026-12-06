import { describe, it, expect } from "vitest";
import express from "express";
import { readFileSync } from "node:fs";
import { serve } from "./helpers/serve.js";
import { makeHealthRoute } from "../routes/health.js";
import { readServerVersion } from "../lib/version.js";

const pkgVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version as string;

describe("GET /health", () => {
  it("returns 200 with ok:true and the server package version", async () => {
    const app = express();
    app.get("/health", makeHealthRoute());
    const r = await (await serve(app)).get("/health");
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.version).toBe(pkgVersion);
    expect(r.body.version).toBe("0.1.0");
  });

  it("returns ok, service llm-cairn and the version", async () => {
    const app = express();
    app.get("/health", makeHealthRoute());
    const r = await (await serve(app)).get("/health");
    expect(r.body).toEqual({ ok: true, service: "llm-cairn", version: pkgVersion });
  });

  it("readServerVersion matches apps/server/package.json", () => {
    expect(readServerVersion()).toBe(pkgVersion);
  });

  it("does not require auth", async () => {
    const app = express();
    app.get("/health", makeHealthRoute("x"));
    const r = await (await serve(app)).get("/health");
    expect(r.status).toBe(200);
  });
});
