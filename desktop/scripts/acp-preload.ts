// Only bundled into the standalone development workspace.
import "../src/preload";
import { contextBridge, ipcRenderer } from "electron";
import type { AcpBridge } from "../src/acp-contract";
import { isBundledRendererUrl } from "../src/main/bundled-renderer-origin";

const url = new URL(location.href);
if (
  process.isMainFrame &&
  isBundledRendererUrl(url) &&
  url.pathname === "/desktop/workspace" &&
  /^[0-9a-f]{16}$/.test(url.searchParams.get("id") ?? "")
) {
  const bridge: AcpBridge = {
    read: () => ipcRenderer.invoke("acp:read"),
    dispatch: (action) => ipcRenderer.invoke("acp:dispatch", action),
    subscribe(callback) {
      const listener = (_: unknown, value: Parameters<typeof callback>[0]) =>
        callback(value);
      ipcRenderer.on("acp:view", listener);
      return () => {
        ipcRenderer.removeListener("acp:view", listener);
      };
    },
  };
  contextBridge.exposeInMainWorld("gridaAcpDev", bridge);
}
