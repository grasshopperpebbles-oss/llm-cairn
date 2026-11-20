import { once } from "node:events";
import type { Response } from "express";

function clientGone(res: Response): boolean {
  return res.destroyed || res.writableEnded || res.socket?.destroyed === true;
}

/** Writes one SSE frame. Returns false if the client is gone so callers can stop. */
export async function writeSseEvent(
  res: Response,
  eventName: string,
  data: unknown
): Promise<boolean> {
  if (clientGone(res)) return false;
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  if (res.write(frame)) return !clientGone(res);
  if (clientGone(res)) return false;
  await Promise.race([once(res, "drain"), once(res, "close"), once(res, "error")]);
  return !clientGone(res);
}
