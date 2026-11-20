import { z } from "zod";
import { KIND_NAME_PATTERN } from "./kinds/config.js";

const textPart = z.object({ type: z.literal("text"), text: z.string().min(1) });
const imagePart = z.object({
  type: z.literal("image"),
  mediaType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  data: z.string().min(1).max(7_000_000),
});
const chatMessage = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.union([z.string().min(1), z.array(z.union([textPart, imagePart])).min(1)]),
});

export const completeRequestSchema = z
  .object({
  system: z.string().optional(),
  user: z.string().min(1).optional(),
  messages: z.array(chatMessage).min(1).max(40).optional(),
  kind: z.string().regex(KIND_NAME_PATTERN, "kind must be lowercase letters, digits and dashes").optional(),
  mode: z.enum(["auto", "mock", "claude_only", "gemini_only", "openai_only", "router"]).optional(),
  task: z
    .enum(["coding", "architecture", "documentation", "security_review", "summarization", "general"])
    .optional(),
  policy: z.enum(["cost", "latency", "quality", "local_first", "balanced"]).optional(),
  jsonSchema: z.record(z.string(), z.any()).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  model: z.string().optional(),
  timeoutMs: z.number().int().min(1000).max(600000).optional(),
  keys: z
    .object({
      gemini: z.string().optional(),
      anthropic: z.string().optional(),
      openai: z.string().optional(),
      grok: z.string().optional(),
    })
    .optional(),
})
  .refine((b) => Boolean(b.user) !== Boolean(b.messages), "Send either user or messages, not both")
  .refine(
    (b) => !b.messages || b.messages[b.messages.length - 1].role === "user",
    "The last message must be the user's",
  )
  .refine((b) => !(b.kind && b.mode), "Send either kind or mode, not both")
  .refine(
    (b) => !b.kind || (!b.model && !b.task && !b.policy && !b.keys),
    "model, task, policy and keys cannot be sent with kind",
  );
