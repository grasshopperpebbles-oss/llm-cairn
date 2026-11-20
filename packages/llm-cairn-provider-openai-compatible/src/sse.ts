/**
 * Minimal Server-Sent Events reader for the OpenAI Chat Completions stream format.
 *
 * Local here on purpose. `llm-cairn-provider-openai` and `llm-cairn-provider-grok` both go through
 * the OpenAI SDK's Responses API, which parses SSE itself, so this is the only package
 * that speaks the wire directly. Move it somewhere shared when a second consumer exists
 * -- Ollama's compatibility endpoint would be the first.
 *
 * Yields the payload of each `data:` line. Stops at `[DONE]`.
 */
export async function* parseSSE(stream: AsyncIterable<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";

  // A block is complete at a blank line. Anything short of that stays buffered:
  // a delta can and does arrive split mid-token across TCP chunks.
  function* drain(block: string): Generator<string> {
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue; // comment / keep-alive
      if (!line.startsWith("data:")) continue; // event:, id:, retry:
      data.push(line.slice(5).trimStart());
    }
    if (data.length > 0) yield data.join("\n");
  }

  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    buffer = buffer.replace(/\r\n/g, "\n");

    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      for (const payload of drain(block)) {
        if (payload === "[DONE]") return;
        yield payload;
      }
    }
  }

  // Some servers close without a final blank line.
  for (const payload of drain(buffer)) {
    if (payload === "[DONE]") return;
    yield payload;
  }
}
