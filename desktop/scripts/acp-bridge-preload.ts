// GRIDA-SEC-004 — scope chat history and navigation to the current project window.
import { contextBridge, ipcRenderer } from "electron";
import type { AcpBridge, AcpView, ChatNavigation } from "../src/acp-contract";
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

function navigation(): ChatNavigation {
  return {
    index: () => ipcRenderer.invoke("acp:popup-index"),
    listGrida: (archived) => ipcRenderer.invoke("acp:history", archived),
    choose: (target) => ipcRenderer.invoke("acp:choose", target),
  };
}

/** The native popup has no local chat, agent, filesystem or editor API here. */
export function exposeNativeNavigation() {
  const url = new URL(location.href);
  if (
    !process.isMainFrame ||
    !isBundledRendererUrl(url) ||
    url.pathname !== "/desktop/workspace" ||
    !/^\?chat-window=1&launch=[0-9a-f-]{36}&id=[0-9a-f]{16}(?:&session=[^&]+)?$/.test(
      url.search
    )
  )
    return false;
  contextBridge.exposeInMainWorld("gridaChatNavigation", navigation());
  return true;
}

/** Keep Electron objects and raw IPC out of both isolated worlds. */
export function exposeChat(role: "workspace" | "chat", desktop = false) {
  const url = new URL(location.href);
  if (
    !process.isMainFrame ||
    !isBundledRendererUrl(url) ||
    (desktop
      ? !["/desktop", "/desktop/welcome", "/desktop/workspace"].includes(
          url.pathname
        ) || url.searchParams.has("chat-window")
      : url.pathname !== "/desktop/workspace" || !!url.hash)
  )
    return false;
  const valid = desktop
    ? role === "workspace"
    : role === "workspace"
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
            index: () => ipcRenderer.invoke("acp:index"),
            onChoose: (listener) => listen("acp:choose", listener),
            listGrida: (archived) =>
              ipcRenderer.invoke("acp:history", archived),
            handoff: (target) => ipcRenderer.invoke("acp:handoff", target),
            popOut: (chatId) => ipcRenderer.invoke("acp:pop-out", chatId),
            getWindowState: () => ipcRenderer.invoke("acp:window-state"),
            onWindowStateChange: (callback) =>
              listen("acp:window-state", callback),
          }
        : {
            role,
            navigation: navigation(),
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
