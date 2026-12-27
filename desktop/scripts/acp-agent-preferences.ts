// GRIDA-SEC-004 / GRIDA-SEC-005 — preference access in the two development entries.
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import type { AgentPreferenceSnapshot, ChatAgent } from "../src/acp-contract";
import { AcpWorkspace } from "../src/main/acp-workspace";
import { isBundledRendererUrl } from "../src/main/bundled-renderer-origin";
import type { DesktopPreferences } from "../src/main/desktop-preferences";

type Role = "main" | "popup" | "settings" | "onboarding";

export function registerAgentPreferences(host: {
  preferences: DesktopPreferences;
  bundle: string;
  directory: string;
  role(window: BrowserWindow): Role | undefined;
  open(): void | Promise<void>;
}) {
  if (app.isPackaged) throw new Error("Local development only");

  function surface(owner: BrowserWindow) {
    if (owner.isDestroyed() || owner.webContents.isDestroyed()) return;
    const contents = owner.webContents;
    const url = URL.parse(contents.getURL());
    if (
      !url ||
      !isBundledRendererUrl(url) ||
      url.href !== contents.mainFrame.url
    )
      return;
    const role = host.role(owner);
    switch (url.pathname) {
      case "/desktop/settings":
        if (
          (role === "main" || role === "settings") &&
          url.hash === "#agents" &&
          !url.search
        )
          return "settings";
        break;
      case "/desktop/onboarding":
        if (role === "onboarding") return "onboarding";
        break;
      case "/desktop/workspace":
        if (role === "popup" || role === "main") return "chat";
        break;
      case "/desktop":
      case "/desktop/welcome":
        if (role === "main") return "chat";
    }
  }

  function source(event: IpcMainInvokeEvent) {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (
      owner &&
      owner.webContents === event.sender &&
      !event.sender.isDestroyed() &&
      event.senderFrame === event.sender.mainFrame &&
      event.senderFrame &&
      !event.senderFrame.detached &&
      !event.senderFrame.isDestroyed()
    )
      return surface(owner);
  }
  const choices = (): AgentPreferenceSnapshot["agents"] => [
    { agent: "grida", available: true },
    ...AcpWorkspace.discover(host.bundle, host.directory),
  ];
  ipcMain.handle("acp:preferences:get", (event): AgentPreferenceSnapshot => {
    if (!source(event)) throw new Error("Inactive window");
    return { agent: host.preferences.getDefaultChatAgent(), agents: choices() };
  });
  ipcMain.handle("acp:preferences:set", async (event, agent: ChatAgent) => {
    const page = source(event);
    if (page !== "settings" && page !== "onboarding")
      throw new Error("Inactive settings");
    await host.preferences.setDefaultChatAgent(agent, () => {
      if (source(event) !== page) throw new Error("Inactive settings");
      if (!choices().some((entry) => entry.agent === agent && entry.available))
        throw new Error("Agent unavailable");
    });
    for (const owner of BrowserWindow.getAllWindows())
      if (surface(owner)) owner.webContents.send("acp:preferences:changed");
  });
  ipcMain.handle("acp:preferences:open", (event) => {
    if (source(event) !== "chat") throw new Error("Inactive chat");
    return host.open();
  });
}
