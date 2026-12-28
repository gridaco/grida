import { useEffect } from "react";
import type { NativeChatEditorSurfaces } from "@/lib/agent-chat/native-chat-controller";
import type { AcpSelectionBridge } from "../src/acp-selection-contract";

export function useAcpSelection(
  selection: NativeChatEditorSurfaces["editorSelection"]
) {
  useEffect(() => {
    const bridge = (window as Window & { gridaAcpEditor?: AcpSelectionBridge })
      .gridaAcpEditor;
    if (!selection || !bridge) return;
    const publish = () => bridge.publish(selection.readLabel());
    const unsubscribe = selection.subscribe(publish);
    const unlisten = bridge.listen((command, request) => {
      if (command === "clear") {
        selection.clear();
        return;
      }
      if (command === "capture") {
        const subject = selection.readSubject();
        const targetId = subject && selection.capture();
        return targetId && subject ? { subject, targetId } : undefined;
      }
      if (command === "invoke" && request) return selection.invoke(request);
    });
    publish();
    return () => {
      unsubscribe();
      unlisten();
      bridge.publish();
    };
  }, [selection]);
}
