// GRIDA-SEC-004 — the local-agent entry uses the ordinary Desktop host.
import { registerLocalAgents } from "../../src/main";
import { startDesktopAgents } from "./desktop-agents";

registerLocalAgents(startDesktopAgents);
