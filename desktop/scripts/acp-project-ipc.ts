// GRIDA-SEC-004 — share project and popup admission across Desktop launches.
import {
  BrowserWindow,
  ipcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import type { Workspace } from "@grida/daemon";
import type { createDesktopArchives } from "../src/main/native-desktop-archives";
import type { createDesktopChatCatalog } from "../src/main/native-desktop-chat-catalog";
import {
  hasNativeChatWindowHandoff,
  readNativeChatWindowState,
  returnNativeChatToMainWindow,
} from "../src/main/agent-notifications";
import { chatDestination, listGridaChats } from "./acp-navigation";
import type { AcpWorkspace } from "../src/main/acp-workspace";
import type { AcpChatWindows } from "./acp-chat-windows";

export type ChatProject = {
  id: string;
  url: string;
  window: BrowserWindow;
  chat: AcpWorkspace;
  windows: AcpChatWindows;
};

export function registerProjectChat(host: {
  ensure(event: IpcMainInvokeEvent): ChatProject | Promise<ChatProject>;
  resolve(event: IpcMainInvokeEvent): ChatProject;
  current(project: ChatProject): boolean;
  nativePopup(project: ChatProject, popup: BrowserWindow): boolean;
  editor(event: IpcMainEvent): AcpWorkspace | undefined;
  catalog: ReturnType<typeof createDesktopChatCatalog>;
  archives: ReturnType<typeof createDesktopArchives>;
  find(id: string): Promise<Workspace | null | undefined>;
}) {
  const windows = (event: IpcMainInvokeEvent) => host.resolve(event).windows;
  ipcMain.handle("acp:read-image", (event, chatId, digest) =>
    windows(event).readImage(event, chatId, digest)
  );
  ipcMain.handle("acp:index", async (event) => {
    const project = await host.ensure(event);
    return project.windows.index(event);
  });
  ipcMain.handle("acp:handoff", (event, target) =>
    windows(event).handoff(event, target, () => {
      const project = host.resolve(event);
      if (hasNativeChatWindowHandoff(project.window))
        throw new Error("Chat is moving");
    })
  );
  // Each popup keeps its own preload. Navigation returns only a validated
  // destination to the originating workspace, after its draft is safe.
  function navigation(event: IpcMainInvokeEvent, popupOnly = false) {
    const source = host.resolve(event);
    const { window } = source;
    const contents = window.webContents;
    const frame = contents.mainFrame;
    const popup = BrowserWindow.fromWebContents(event.sender);
    if (!source || !popup) throw new Error("Inactive workspace");
    const current = () => {
      if (
        !host.current(source) ||
        contents.mainFrame !== frame ||
        frame.detached ||
        frame.isDestroyed()
      )
        throw new Error("Inactive workspace");
    };
    const check = () => {
      current();
      if (!popupOnly && popup === window) {
        source.windows.windowState(event);
      } else if (source.chat.gridaSelected) {
        if (
          !host.nativePopup(source, popup) ||
          event.sender !== popup.webContents ||
          event.senderFrame !== event.sender.mainFrame
        )
          throw new Error("Inactive chat window");
      } else {
        source.windows.requirePopup(event);
      }
    };
    check();
    const list = async (archived = false) => {
      await source.windows.checkProject(check);
      const archives = host.archives;
      const workspace = archived ? await host.find(source.id) : null;
      check();
      if (archived && (!archives || !workspace))
        throw new Error("Chat archive unavailable");
      const rows = await listGridaChats(
        host.catalog?.list,
        source.id,
        check,
        archives && workspace
          ? (cursor) => archives.workspacePage(workspace, cursor, check)
          : undefined
      );
      await source.windows.checkProject(check);
      return rows;
    };
    return { source, frame, current, check, list };
  }
  ipcMain.handle("acp:popup-index", async (event) => {
    const { source, check } = navigation(event, true);
    await source.windows.checkProject(check);
    check();
    return source.chat.index(true);
  });
  ipcMain.handle("acp:history", (event, archived: unknown) =>
    navigation(event).list(archived === true)
  );
  ipcMain.handle("acp:choose", async (event, target: unknown) => {
    const { source, frame, current, check, list } = navigation(event, true);
    const { chat } = source;
    await source.windows.checkProject(check);
    const rows =
      !chat.gridaSelected &&
      target &&
      typeof target === "object" &&
      "id" in target &&
      target.id !== null
        ? await list("archived" in target && target.archived === true)
        : [];
    check();
    const intent = chatDestination(target, chat.index(true), rows);
    const choose = () => {
      try {
        current();
        frame.send("acp:choose", intent);
      } catch {
        /* The project closed. */
      }
    };
    if (chat.gridaSelected) {
      if (!readNativeChatWindowState(event).canReturn)
        throw new Error("Chat is moving");
      returnNativeChatToMainWindow(event, choose);
    } else {
      const view = chat.view();
      if (
        view.preparing ||
        (view.status !== "idle" && view.status !== "uncertain")
      )
        throw new Error("Chat is running");
      source.windows.returnToMain(event);
      choose();
    }
  });
  ipcMain.handle("acp:read", (event) => windows(event).read(event));
  ipcMain.handle("acp:copy-directory", (event, chatId) =>
    windows(event).copyWorkingDirectory(event, chatId)
  );
  ipcMain.handle("acp:pick-files", (event, chatId) =>
    windows(event).pickFiles(event, chatId)
  );
  ipcMain.handle("acp:search-paths", (event, chatId, query) =>
    windows(event).searchPaths(event, chatId, query)
  );
  ipcMain.handle("acp:dispatch", (event, action) =>
    windows(event).dispatch(event, action)
  );
  ipcMain.handle("acp:pop-out", (event, chatId) =>
    windows(event).popOut(event, chatId)
  );
  ipcMain.handle("acp:window-state", async (event) =>
    (await host.ensure(event)).windows.windowState(event)
  );
  ipcMain.handle("acp:return", (event) => windows(event).returnToMain(event));

  ipcMain.on("acp:editor-label", (event, label) => {
    if (event.senderFrame)
      host.editor(event)?.selection?.publish(event.senderFrame, label);
  });
  ipcMain.on("acp:editor-reply", (event, id, value) => {
    if (event.senderFrame)
      host.editor(event)?.selection?.reply(event.senderFrame, id, value);
  });
}
