import { useMemo } from "react";
import { AcpChatPane } from "@/scaffolds/desktop/workbench/acp-chat-pane";
import {
  GridaAgentPane,
  type AgentPaneProps,
} from "@/scaffolds/desktop/workbench/agent-pane";
import { ChatAgents } from "@/scaffolds/desktop/workbench/chat-agents";
import { useWorkspaceAgents } from "@/scaffolds/desktop/workbench/use-workspace-agents";
import type { AcpBridge } from "../src/acp-contract";
import { useAcpWorkbench } from "./acp-workbench";
import { AcpVideoInput } from "./acp-video-input";
import type { AcpChatController } from "@/scaffolds/desktop/workbench/acp-chat-controller";

const bridge = (window as Window & { gridaAcpDev?: AcpBridge }).gridaAcpDev;
export function WorkspaceAgentPane(props: AgentPaneProps) {
  const { bindCapturedInput, showMainChat = true } = props;
  const { host, session, error } = useWorkspaceAgents(props, bridge);
  const local = host?.index.grida === false;
  useAcpWorkbench(local ? props.surfaceHost : undefined);
  const bindController = useMemo(() => {
    if (!bridge || !bindCapturedInput) return;
    return (chat: AcpChatController) =>
      bindCapturedInput(new AcpVideoInput(chat, bridge));
  }, [bindCapturedInput]);

  if (!host || !bridge) {
    if (!error) return null;
    // Ordinary Desktop can still open native conversations in a project
    // where the local adapter or a second history writer is unavailable.
    if ("gridaLocalAgents" in window)
      return (
        <div className="flex h-full min-h-0 flex-col">
          {showMainChat && (
            <p
              role="status"
              className="px-3 py-1 text-xs text-muted-foreground"
            >
              Only Grida is available. Retrying local chats…
            </p>
          )}
          <GridaAgentPane {...props} className="min-h-0 flex-1" nativeOnly />
        </div>
      );
    return (
      <p role="alert" className="p-4 text-sm text-muted-foreground">
        Couldn’t open chat. Reopen the project if the folder has moved.
      </p>
    );
  }
  return (
    <ChatAgents value={host}>
      {local ? (
        showMainChat && (
          <AcpChatPane
            bridge={bridge}
            workspace={props.workspace}
            bindController={bindController}
          />
        )
      ) : (
        <GridaAgentPane
          {...props}
          initialSession={
            session === undefined ? props.initialSession : session
          }
          nativeOnly
        />
      )}
    </ChatAgents>
  );
}
