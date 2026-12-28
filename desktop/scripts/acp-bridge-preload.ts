// GRIDA-SEC-004 — scope chat history and navigation to the current project window.
import { contextBridge, ipcRenderer } from "electron";
import type {
  AcpBridge,
  AcpView,
  AgentPreferencesBridge,
  ChatNavigation,
} from "../src/acp-contract";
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

/** Home and workspace can share a document. Check the live path on each
 * choice, including when a workspace has navigated back to Home. */
export function exposeAgentPreferences() {
  const url = new URL(location.href);
  if (!process.isMainFrame || !isBundledRendererUrl(url)) return;
  const chat = ["/desktop", "/desktop/welcome", "/desktop/workspace"].includes(
    url.pathname
  );
  if (
    !chat &&
    url.pathname !== "/desktop/settings" &&
    url.pathname !== "/desktop/onboarding"
  )
    return;
  const api: AgentPreferencesBridge = {
    get: () => ipcRenderer.invoke("acp:preferences:get"),
    set: async (agent) => {
      const current = new URL(location.href);
      if (
        !isBundledRendererUrl(current) ||
        current.pathname !== (chat ? "/desktop/workspace" : url.pathname)
      )
        throw new Error("Inactive settings");
      return ipcRenderer.invoke("acp:preferences:set", agent);
    },
    onChange: (listener) => listen("acp:preferences:changed", listener),
    open: () => ipcRenderer.invoke("acp:preferences:open"),
  };
  contextBridge.exposeInMainWorld("gridaAgentPreferences", api);
}

// Consumers can use a partial bridge in a gallery or an older shell. Both
// real preload roles must supply every service in their own authority.
type DesktopChatBridge = Required<Omit<AcpBridge, "window">> & {
  window: Required<NonNullable<AcpBridge["window"]>>;
};

function navigation(): Required<ChatNavigation> {
  return {
    index: () => ipcRenderer.invoke("acp:popup-index"),
    onIndexChange: (listener) => listen("acp:index-changed", () => listener()),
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

  const bridge: DesktopChatBridge = {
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
            onIndexChange: (listener) =>
              listen("acp:index-changed", () => listener()),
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
