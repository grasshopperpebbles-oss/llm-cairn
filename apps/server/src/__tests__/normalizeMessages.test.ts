import { describe, it, expect } from "vitest";
import { flattenMessages, hasImages } from "../lib/normalizeMessages.js";

const img = { type: "image" as const, mediaType: "image/jpeg" as const, data: "AAAA" };

describe("normalizeMessages", () => {
  it("flattens a thread to labelled turns, images as [image]", () => {
    expect(flattenMessages([
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
      { role: "user", content: [img, { type: "text", text: "Text for this" }] },
    ])).toBe("User: Hi\n\nAssistant: Hello\n\nUser: [image]\nText for this");
  });
  it("finds images", () => {
    expect(hasImages([{ role: "user", content: "x" }])).toBe(false);
    expect(hasImages([{ role: "user", content: [img] }])).toBe(true);
    expect(hasImages(undefined)).toBe(false);
  });
});
