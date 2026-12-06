import type { Request, Response } from "express";
import { readServerVersion } from "../lib/version.js";

export function makeHealthRoute(version: string = readServerVersion()) {
  return (_req: Request, res: Response) => res.json({ ok: true, service: "llm-cairn", version });
}
