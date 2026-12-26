import { useEffect, useState } from "react";
import { AcpChatPane } from "@/scaffolds/desktop/workbench/acp-chat-pane";
import type { NativeChatEditorSurfaces } from "@/lib/agent-chat/native-chat-controller";
import type { AcpBridge } from "../src/acp-contract";
import { useAcpSelection } from "./acp-selection";

const bridge = (window as Window & { gridaAcpDev?: AcpBridge }).gridaAcpDev;

// The dev build substitutes only the workbench's placement hook. This preserves
// its normal resize handles, title bar and project layout while chat is away.
export function useNativeChatWindowState() {
  const [poppedOut, setPoppedOut] = useState(false);
  useEffect(() => {
    const placement = bridge?.window;
    if (placement?.role !== "workspace") return;
    let initial = true;
    const unsubscribe = placement.onPoppedOut((next) => {
      initial = false;
      setPoppedOut(next);
    });
    void placement
      .poppedOut()
      .then((next) => {
        if (initial) setPoppedOut(next);
      })
      .catch(() => {});
    return () => {
      initial = false;
      unsubscribe();
    };
  }, []);
  return { poppedOut };
}

// Project surfaces stay mounted in the workbench while the chat moves.
export function AgentPane({
  showMainChat = true,
  onProjectOnly,
  surfaceHost,
}: {
  showMainChat?: boolean;
  onProjectOnly?: () => void;
  surfaceHost?: NativeChatEditorSurfaces;
}) {
  useEffect(() => {
    onProjectOnly?.();
  }, [onProjectOnly]);
  useAcpSelection(surfaceHost?.editorSelection);
  if (!showMainChat) return null;
  return bridge?.window?.role === "workspace" ? (
    <AcpChatPane bridge={bridge} />
  ) : (
    <p role="alert">Reopen the development workspace to connect.</p>
  );
}
