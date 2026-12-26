import { contextBridge, ipcRenderer } from "electron";
import type { AcpSelectionBridge } from "../src/acp-selection-contract";

export function exposeAcpSelection() {
  const bridge: AcpSelectionBridge = {
    publish: (label) => ipcRenderer.send("acp:editor-label", label),
    listen(handle) {
      const receive = (
        _event: Electron.IpcRendererEvent,
        id: string,
        command: Parameters<typeof handle>[0],
        payload: Parameters<typeof handle>[1]
      ) => {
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
