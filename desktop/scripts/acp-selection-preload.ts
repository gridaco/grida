import { contextBridge, ipcRenderer } from "electron";
import type {
  AcpSelectionBridge,
  AcpWorkbenchRequest,
} from "../src/acp-selection-contract";

export function exposeAcpSelection() {
  const bridge: AcpSelectionBridge = {
    publish: (label) => ipcRenderer.send("acp:editor-label", label),
    workbench(handle) {
      const receive = async (
        _event: Electron.IpcRendererEvent,
        id: string,
        command: string,
        payload: AcpWorkbenchRequest
      ) => {
        if (command !== "workbench") return;
        let result = false;
        try {
          result = await handle(payload);
        } catch {
          // A dismissed or unmounted project cannot confirm this request.
        }
        ipcRenderer.send("acp:editor-reply", id, result);
      };
      ipcRenderer.on("acp:editor", receive);
      // Only the project preload subscribes. A popped-out chat never receives
      // an editor request or handles a workbench transition.
      ipcRenderer.send("acp:editor-reply", "workbench-ready");
      return () => {
        ipcRenderer.removeListener("acp:editor", receive);
      };
    },
    listen(handle) {
      const receive = (
        _event: Electron.IpcRendererEvent,
        id: string,
        command: Parameters<typeof handle>[0] | "workbench",
        payload: Parameters<typeof handle>[1]
      ) => {
        if (command === "workbench") return;
        const result = handle(command, payload);
        if (command !== "clear")
          ipcRenderer.send("acp:editor-reply", id, result ?? null);
      };
      ipcRenderer.on("acp:editor", receive);
      return () => {
        ipcRenderer.removeListener("acp:editor", receive);
      };
    },
  };
  contextBridge.exposeInMainWorld("gridaAcpEditor", bridge);
}
