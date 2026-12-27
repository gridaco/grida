// GRIDA-SEC-004 — one registered directory and one owner per chat host.
import { BrowserWindow, clipboard, dialog } from "electron";
import path from "node:path";
import { workspaceWindowPath } from "../src/window";
import { BUNDLED_RENDERER_BASE_URL } from "../src/main/bundled-renderer-origin";
import { AcpWorkspace, type HomeChat } from "../src/main/acp-workspace";
import { AcpSelectionHost } from "../src/main/acp-selection-host";
import { AcpExtensions } from "../src/main/acp-extensions";
import { ClientError } from "../src/main/acp-client";
import type { DesktopBrowserTools } from "../src/main/desktop-browser-tools";
import type { WorkspaceFileWorkers } from "../src/main/workspace-file-worker";
import type { WorkspaceMediaGrant } from "../src/main/workspace-media-registry";
import { AcpChatWindows } from "./acp-chat-windows";
import type { ChatProject } from "./acp-project-ipc";

export async function chooseProjectFiles(owner: BrowserWindow) {
  const result = await dialog.showOpenDialog(owner, {
    title: "Choose project files",
    properties: ["openFile", "multiSelections"],
  });
  return result.canceled ? [] : result.filePaths;
}

export function createChatProject({
  window,
  url,
  displayName,
  grant,
  file,
  bundle,
  workers,
  video,
  current,
  availability,
  home,
  followUp,
  browserTools,
  resolveGrant,
}: {
  window: BrowserWindow;
  url: string;
  displayName: string;
  file: string;
  bundle: string;
  grant: WorkspaceMediaGrant;
  workers: WorkspaceFileWorkers;
  video?: { projectId: string; entry: string };
  availability: { starting(): boolean };
  home?: HomeChat;
  followUp: () => "queue" | "steer";
  current: () => boolean;
  browserTools: () => DesktopBrowserTools | undefined;
  resolveGrant: () => Promise<WorkspaceMediaGrant>;
}): ChatProject {
  const contents = window.webContents;
  const id = grant.workspaceId;
  const selection: AcpSelectionHost = new AcpSelectionHost(
    contents,
    url,
    () => current(),
    () => chat.selectionChanged()
  );
  const check = async () => {
    const next = await resolveGrant().catch(() => {
      throw new ClientError("Reopen the workspace before continuing.");
    });
    if (
      !current() ||
      contents.isDestroyed() ||
      contents.getURL() !== url ||
      next.root !== grant.root ||
      next.identity.device !== grant.identity.device ||
      next.identity.inode !== grant.identity.inode ||
      next.identity.birthTimeNs !== grant.identity.birthTimeNs
    )
      throw new ClientError("Reopen the workspace before continuing.");
  };
  const chat: AcpWorkspace = new AcpWorkspace({
    grida: availability,
    home,
    followUp,
    selection: video ? undefined : selection,
    film: video,
    extensions: () =>
      AcpExtensions.prepare(bundle, grant.root, { videos: !!video }),
    browser: video
      ? undefined
      : () =>
          browserTools()?.lease(contents, contents.mainFrame, () => {
            if (
              !current() ||
              contents.isDestroyed() ||
              contents.getURL() !== url
            )
              throw new Error("Inactive workspace");
          }),
    root: grant.root,
    displayName,
    bundle: bundle,
    file,
    check,
    publish: (view) => {
      if (current()) windows.publish(view);
    },
  });

  const windows = new AcpChatWindows(
    { window, url },
    chat,
    () => {
      const target =
        BUNDLED_RENDERER_BASE_URL +
        workspaceWindowPath({
          workspace_id: id,
          chat_window: true,
        });
      const popup = new BrowserWindow({
        title: "Grida Chat",
        width: 720,
        height: 720,
        minWidth: 320,
        minHeight: 600,
        maximizable: false,
        fullscreenable: false,
        show: false,
        titleBarStyle: "hidden",
        trafficLightPosition: { x: 14, y: 16 },
        webPreferences: {
          session: contents.session,
          preload: path.join(bundle, "chat-preload.js"),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          webviewTag: false,
        },
      });
      popup.center();
      return { window: popup, url: target };
    },
    async (query, signal) => {
      await check();
      signal.throwIfAborted();
      const matches = await workers.searchPaths(grant, query, signal);
      await check();
      return matches;
    },
    {
      check,
      copy: () => clipboard.writeText(grant.root),
      scope: { cwd: grant.root, protectedPaths: grant.protected },
      pickFiles: chooseProjectFiles,
    }
  );
  return { window, id: id, chat, url, windows };
}
