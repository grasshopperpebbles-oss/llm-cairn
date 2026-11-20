import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import supertest from "supertest";
import { afterEach } from "vitest";

/**
 * Use this instead of supertest's `request(app)`.
 *
 * `request(app)` calls `app.listen(0)`, which binds the wildcard address, then sends to 127.0.0.1. macOS lets a
 * wildcard bind take a port another process already holds on 127.0.0.1 (an editor or other local tool may hold such ports), and the
 * 127.0.0.1 request then goes to that process. Binding 127.0.0.1
 * itself cannot share such a port, so the kernel picks a free one.
 *
 * Servers opened in a test are closed after it.
 */
const open = new Set<Server>();

afterEach(async () => {
  const servers = [...open];
  open.clear();
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); })));
});

export async function serve(app: RequestListener) {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  open.add(server);
  return supertest(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
}
