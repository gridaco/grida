import { contextBridge, ipcRenderer } from "electron";
import type { AcpBridge, AcpView } from "../src/acp-contract";
import { composerVoiceBridge } from "../src/bridge/composer-voice";
import { IPC_CHANNELS } from "../src/bridge/contract";
import { isBundledRendererUrl } from "../src/main/bundled-renderer-origin";

function listen<T>(channel: string, callback: (value: T) => void) {
  const listener = (_: unknown, value: T) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

/** Keep Electron objects and raw IPC out of both isolated worlds. */
export function exposeChat(role: "workspace" | "chat") {
  const url = new URL(location.href);
  if (
    !process.isMainFrame ||
    !isBundledRendererUrl(url) ||
    url.pathname !== "/desktop/workspace" ||
    url.hash
  )
    return false;
  const valid =
    role === "workspace"
      ? /^\?(?:video=1&project=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}&)?id=[0-9a-f]{16}$/.test(
          url.search
        )
      : /^\?chat-window=1&launch=[0-9a-f-]{36}&id=[0-9a-f]{16}$/.test(
          url.search
        );
  if (!valid) return false;

  const bridge: AcpBridge = {
    read: () => ipcRenderer.invoke("acp:read"),
    readImage: (chatId, digest) =>
      ipcRenderer.invoke("acp:read-image", chatId, digest),
    copyWorkingDirectory: (chatId) =>
      ipcRenderer.invoke("acp:copy-directory", chatId),
    pickFiles: (chatId) => ipcRenderer.invoke("acp:pick-files", chatId),
    searchPaths: (chatId, query) =>
      ipcRenderer.invoke("acp:search-paths", chatId, query),
    dispatch: (action) => ipcRenderer.invoke("acp:dispatch", action),
    subscribe: (callback) => listen<AcpView>("acp:view", callback),
    window:
      role === "workspace"
        ? {
            role,
            popOut: (chatId) => ipcRenderer.invoke("acp:pop-out", chatId),
            getWindowState: () => ipcRenderer.invoke("acp:window-state"),
            onWindowStateChange: (callback) =>
              listen("acp:window-state", callback),
          }
        : {
            role,
            voice: {
              ...composerVoiceBridge(),
              openSettings: () =>
                ipcRenderer.invoke(IPC_CHANNELS.WINDOW_OPEN_SETTINGS, "voice"),
            },
            returnToMainWindow: () => ipcRenderer.invoke("acp:return"),
          },
  };
  contextBridge.exposeInMainWorld("gridaAcpDev", bridge);
  return true;
}
