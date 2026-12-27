// GRIDA-SEC-004 — a paired native popup gets navigation only.
import "../../src/preload";
import { contextBridge, ipcRenderer } from "electron";
import type { AcpHomeBridge } from "../../src/acp-contract";
import { exposeChat, exposeNativeNavigation } from "../acp-bridge-preload";
import { exposeAcpSelection } from "../acp-selection-preload";

if (!exposeNativeNavigation() && exposeChat("workspace", true)) {
  exposeAcpSelection();
  const home: AcpHomeBridge = {
    agents: () => ipcRenderer.invoke("acp:home:agents"),
    pickFiles: (id) => ipcRenderer.invoke("acp:home:files", id),
    preview: (id, agent) => ipcRenderer.invoke("acp:home:preview", id, agent),
    preferGrida: (id) => ipcRenderer.invoke("acp:home:grida", id),
    start: (id, agent, text, choices) =>
      ipcRenderer.invoke("acp:home:start", id, agent, text, choices),
  };
  contextBridge.exposeInMainWorld("gridaLocalAgents", home);
}
