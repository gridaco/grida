// GRIDA-SEC-004 — only the development Forge entry includes local agents.
import { registerDevelopmentAgents } from "../../src/main";
import { startDesktopAgents } from "./desktop-agents";

registerDevelopmentAgents(startDesktopAgents);
