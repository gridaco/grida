import { useChatWindowState } from "@/scaffolds/desktop/workbench/use-native-chat-window-state";
import { useMemo } from "react";
import { AcpChatPane } from "@/scaffolds/desktop/workbench/acp-chat-pane";
import type { NativeChatEditorSurfaces } from "@/lib/agent-chat/native-chat-controller";
import type { AcpBridge } from "../src/acp-contract";
import { useAcpWorkbench } from "./acp-workbench";
import type { VideoCommentChat } from "./video-comment-chat";
import { AcpVideoInput } from "./acp-video-input";
import type { AcpChatController } from "@/scaffolds/desktop/workbench/acp-chat-controller";

const bridge = (window as Window & { gridaAcpDev?: AcpBridge }).gridaAcpDev;

export function useNativeChatWindowState(enabled = true) {
  return useChatWindowState(
    bridge?.window?.role === "workspace" ? bridge.window : undefined,
    enabled
  );
}

// Project surfaces stay mounted in the workbench while the chat moves.
export function AgentPane({
  showMainChat = true,
  bindCapturedInput,
  surfaceHost,
}: {
  showMainChat?: boolean;
  bindCapturedInput?: VideoCommentChat["bind"];
  surfaceHost?: NativeChatEditorSurfaces;
}) {
  useAcpWorkbench(surfaceHost);
  const bindController = useMemo(() => {
    if (!bridge || !bindCapturedInput) return;
    return (chat: AcpChatController) =>
      bindCapturedInput(new AcpVideoInput(chat, bridge));
  }, [bindCapturedInput]);
  if (!showMainChat) return null;
  return bridge?.window?.role === "workspace" ? (
    <AcpChatPane bridge={bridge} bindController={bindController} />
  ) : (
    <p role="alert">Reopen the development workspace to connect.</p>
  );
}
