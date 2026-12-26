import { AcpChatPane } from "@/scaffolds/desktop/workbench/acp-chat-pane";
import type { AcpBridge } from "../src/acp-contract";

// Development entry only. The normal workspace still imports its native agent.
export function AgentPane() {
  const bridge = (window as Window & { gridaAcpDev?: AcpBridge }).gridaAcpDev;
  return bridge ? (
    <AcpChatPane bridge={bridge} />
  ) : (
    <p role="alert">Reopen the development workspace to connect.</p>
  );
}
