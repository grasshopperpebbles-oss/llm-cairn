import type { CliTarget } from "../kinds/config.js";
import type { CliAdapter } from "./adapter.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { cursorAgentAdapter } from "./cursorAgent.js";

export const CLI_ADAPTERS: Record<CliTarget["cli"], CliAdapter> = {
  claude: claudeAdapter,
  "cursor-agent": cursorAgentAdapter,
  codex: codexAdapter,
};
