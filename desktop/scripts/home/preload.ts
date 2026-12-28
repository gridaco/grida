// GRIDA-SEC-004 — a native chat popup can navigate and choose the default agent.
import "../../src/preload";
import { contextBridge, ipcRenderer } from "electron";
import type { AcpHomeBridge } from "../../src/acp-contract";
import {
  exposeAgentPreferences,
  exposeChat,
  exposeNativeNavigation,
} from "../acp-bridge-preload";
import { exposeAcpSelection } from "../acp-selection-preload";

if (!exposeNativeNavigation() && exposeChat("workspace", true)) {
  exposeAcpSelection();
  const home: AcpHomeBridge = {
    pickFiles: (id) => ipcRenderer.invoke("acp:home:files", id),
    preview: (id, agent) => ipcRenderer.invoke("acp:home:preview", id, agent),
    preferGrida: (id) => ipcRenderer.invoke("acp:home:grida", id),
    start: (id, agent, text, choices) =>
      ipcRenderer.invoke("acp:home:start", id, agent, text, choices),
  };
  contextBridge.exposeInMainWorld("gridaLocalAgents", home);
}

exposeAgentPreferences();
