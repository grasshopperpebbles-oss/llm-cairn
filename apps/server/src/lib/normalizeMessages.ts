import type { ChatMessage } from "@grasshopperpebbles/llm-cairn";

const partsOf = (m: ChatMessage) =>
  typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content;

export function hasImages(messages: ChatMessage[] | undefined): boolean {
  return Boolean(messages?.some((m) => partsOf(m).some((p) => p.type === "image")));
}

/** "User: …\n\nAssistant: …"; an image part becomes "[image]". Used as `user` for providers that don't read `messages`. */
export function flattenMessages(messages: ChatMessage[]): string {
  return messages
    .map(
      (m) =>
        `${m.role === "user" ? "User" : "Assistant"}: ${partsOf(m)
          .map((p) => (p.type === "text" ? p.text : "[image]"))
          .join("\n")}`,
    )
    .join("\n\n");
}
