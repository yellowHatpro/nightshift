import type { Agent } from "./agent.js";
import { claudeCode } from "./claude.js";
import { codex } from "./codex.js";
import { openCode } from "./opencode.js";
import { pi } from "./pi.js";

/** The names for `nightshift runner --agent`. */
export const AGENTS: Record<string, Agent> = { claude: claudeCode, codex, opencode: openCode, pi };
