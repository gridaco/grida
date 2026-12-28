// GRIDA-SEC-004 — The project owns editor input across window transfers.
import { useEffect } from "react";
import type { NativeChatEditorSurfaces } from "@/lib/agent-chat/native-chat-controller";
import type { AcpSelectionBridge } from "../src/acp-selection-contract";
import { useAcpSelection } from "./acp-selection";
import { localWorkbenchId } from "../../editor/scaffolds/desktop/workbench/chat-workbench-handoff";

/** Keep the workbench in its project window when the chat moves.
 * Local chat IDs are stable from creation, including for unsent drafts. */
export function bindAcpWorkbench(
  surfaces: NativeChatEditorSurfaces,
  bridge: AcpSelectionBridge
) {
  let active: string | undefined;
  let generation = 0;
  let mounted = true;
  const stop = bridge.workbench(async (request) => {
    if (!mounted) return false;
    const revision =
      request.type === "open" || request.type === "forget"
        ? generation
        : ++generation;
    const current = () => mounted && generation === revision;
    switch (request.type) {
      case "prepare":
        return (
          (await surfaces.beforeWorkbenchChange?.(current, {
            kind: "chat",
            id: localWorkbenchId(request.id),
          })) === true && current()
        );
      case "cancel":
        surfaces.cancelWorkbenchChange?.();
        return true;
      case "activate":
        if (!surfaces.activateWorkbench) return false;
        active = undefined;
        await surfaces.activateWorkbench(
          { kind: "chat", id: localWorkbenchId(request.id) },
          current
        );
        if (!current()) return false;
        active = request.id;
        return true;
      case "forget":
        if (active === request.id) return false;
        surfaces.forgetWorkbench?.(localWorkbenchId(request.id));
        return true;
      case "open": {
        const valid = () =>
          current() &&
          active === request.id &&
          Date.now() < request.expiresAtMs;
        if (!valid() || !surfaces.open) return false;
        await surfaces.open(request.path, valid);
        return valid();
      }
    }
  });
  return () => {
    mounted = false;
    stop();
  };
}

export function useAcpWorkbench(surfaces?: NativeChatEditorSurfaces) {
  useAcpSelection(surfaces?.editorSelection);
  useEffect(() => {
    const bridge = (window as Window & { gridaAcpEditor?: AcpSelectionBridge })
      .gridaAcpEditor;
    if (bridge && surfaces) return bindAcpWorkbench(surfaces, bridge);
  }, [surfaces]);
}
