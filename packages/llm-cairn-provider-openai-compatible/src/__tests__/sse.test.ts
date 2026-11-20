import { describe, it, expect } from "vitest";
import { parseSSE } from "../sse.js";

/** Feed the parser a byte stream split at arbitrary points, as a socket would. */
async function* bytes(...chunks: string[]): AsyncIterable<Uint8Array> {
  const enc = new TextEncoder();
  for (const c of chunks) yield enc.encode(c);
}

async function collect(it: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const v of it) out.push(v);
  return out;
}

describe("parseSSE", () => {
  it("yields the payload of each data: line", async () => {
    const got = await collect(parseSSE(bytes('data: {"a":1}\n\ndata: {"a":2}\n\n')));
    expect(got).toEqual(['{"a":1}', '{"a":2}']);
  });

  it("reassembles an event split across chunk boundaries", async () => {
    // The whole point of the parser: a delta can arrive in pieces, and a naive
    // per-chunk JSON.parse drops or corrupts it.
    const got = await collect(parseSSE(bytes('data: {"he', 'llo":"wo', 'rld"}\n\n')));
    expect(got).toEqual(['{"hello":"world"}']);
  });

  it("stops at [DONE] and does not yield it", async () => {
    const got = await collect(parseSSE(bytes('data: {"a":1}\n\ndata: [DONE]\n\ndata: {"a":2}\n\n')));
    expect(got).toEqual(['{"a":1}']);
  });

  it("ignores blank lines, comments, and non-data fields", async () => {
    const got = await collect(
      parseSSE(bytes(': keep-alive\n\nevent: message\ndata: {"a":1}\n\n\n\n')),
    );
    expect(got).toEqual(['{"a":1}']);
  });

  it("emits a final event that arrives without a trailing blank line", async () => {
    // Servers close the connection after the last event; some omit the terminator.
    const got = await collect(parseSSE(bytes('data: {"a":1}\n\ndata: {"a":2}\n')));
    expect(got).toEqual(['{"a":1}', '{"a":2}']);
  });

  it("tolerates CRLF line endings", async () => {
    const got = await collect(parseSSE(bytes('data: {"a":1}\r\n\r\n')));
    expect(got).toEqual(['{"a":1}']);
  });
});
