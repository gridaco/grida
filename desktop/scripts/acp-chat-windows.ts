// GRIDA-SEC-004 — Only the active chat frame can request project file references.
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { randomUUID } from "node:crypto";
import type {
  AcpAction,
  AcpView,
  AcpIndex,
  AcpHandoff,
  ChatDestination,
} from "../src/acp-contract";
import {
  NATIVE_CHAT_MAX_ATTACHMENTS,
  type WorkspacePathMatch,
  type NativeChatWindowState,
} from "@grida/desktop-bridge";
import { NativeFileReference } from "../src/main/native-file-reference";

type Endpoint = { window: BrowserWindow; url: string };
type ChatWindow = Endpoint & {
  opening?: {
    resolve(): void;
    reject(reason: Error): void;
    timer: ReturnType<typeof setTimeout>;
  };
};
type Chat = {
  index?(refresh?: boolean): AcpIndex;
  readonly gridaSelected?: boolean;
  handoff?(target: AcpHandoff, admit?: () => void): Promise<AcpIndex>;
  readImage?(chatId: string, digest: string): Uint8Array;
  present(): AcpView;
  view(): AcpView;
  dispatch(action: AcpAction): Promise<void>;
};

function available({ window, url }: Endpoint) {
  return (
    !window.isDestroyed() &&
    !window.webContents.isDestroyed() &&
    window.webContents.getURL() === url &&
    window.webContents.mainFrame.url === url
  );
}

function from(event: IpcMainInvokeEvent, endpoint: Endpoint) {
  return (
    available(endpoint) &&
    event.sender === endpoint.window.webContents &&
    event.senderFrame !== null &&
    event.senderFrame === event.sender.mainFrame &&
    event.senderFrame.url === endpoint.url
  );
}

function focus(window: BrowserWindow) {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** A single AcpWorkspace outlives both renderers. Only its current presentation
 * may write. Pop-out never reopens a session or replays a draft or approval. */
export class AcpChatWindows {
  private popup?: ChatWindow;
  private disposed = false;
  private lookup?: AbortController;
  private switching = false;
  private suspended = false;
  private history?: string;
  private pendingFocus?: {
    target: NonNullable<AcpIndex["focus"]>;
    current(): boolean;
  };
  private picker?: Pick<AcpView, "chatId" | "agent">;

  constructor(
    private readonly workspace: Endpoint,
    private readonly chat: Chat,
    private readonly create: () => Endpoint,
    private readonly search: (
      query: string,
      signal: AbortSignal
    ) => Promise<WorkspacePathMatch[]>,
    private readonly directory: {
      check(): Promise<void>;
      indexChanged?(): void;
      copy(): void;
      scope: NativeFileReference.Scope;
      pickFiles(owner: BrowserWindow): Promise<string[]>;
    }
  ) {}

  requirePopup(event: IpcMainInvokeEvent) {
    this.requireLocal();
    const popup = this.popup;
    if (!popup || popup.opening || this.picker)
      throw new Error("Inactive chat window");
    this.check(event, popup);
  }

  ownsChatWindow(window: BrowserWindow) {
    return (
      !this.disposed &&
      !this.suspended &&
      this.popup?.window === window &&
      available(this.workspace) &&
      available(this.popup)
    );
  }

  private check(event: IpcMainInvokeEvent, endpoint: Endpoint) {
    if (
      this.disposed ||
      this.suspended ||
      !available(this.workspace) ||
      !from(event, endpoint)
    )
      throw new Error("Inactive chat window");
  }

  private placement(): NativeChatWindowState {
    const poppedOut = !!this.popup && !this.popup.opening;
    const channel = poppedOut && this.chat.view().film?.channel;
    return {
      poppedOut,
      canReturn: false,
      ...(channel && { capturedInputChannel: channel }),
    };
  }

  windowState(event: IpcMainInvokeEvent) {
    this.check(event, this.workspace);
    return this.placement();
  }

  /** Bind metadata to the original directory identity even after a folder
   * was replaced at the same path while the window stayed open. */
  async checkProject(admit: () => void) {
    admit();
    await this.directory.check();
    admit();
  }

  async index(event: IpcMainInvokeEvent) {
    await this.checkProject(() => this.check(event, this.workspace));
    this.check(event, this.workspace);
    if (!this.chat.index) throw new Error("Chat index unavailable");
    const index = this.chat.index(true);
    if (index.grida) this.history = JSON.stringify(index.chats);
    const pending = this.pendingFocus;
    return pending?.current() ? { ...index, focus: pending.target } : index;
  }

  /** The workspace and its pop-out never both present a local transcript. */
  viewing(chatId?: string) {
    if (this.disposed || this.suspended || !available(this.workspace))
      return false;
    const owner =
      this.popup && !this.popup.opening ? this.popup : this.workspace;
    return (
      available(owner) &&
      owner.window.isFocused() &&
      (!chatId ||
        (!this.chat.gridaSelected && this.chat.view().chatId === chatId))
    );
  }

  gridaActivity() {
    if (
      this.disposed ||
      this.suspended ||
      this.chat.gridaSelected ||
      !available(this.workspace)
    )
      return;
    this.workspace.window.webContents.send("acp:index-changed");
    if (this.popup && available(this.popup))
      this.popup.window.webContents.send("acp:index-changed");
  }

  /** Keep the request over initial load and index refresh races. Crossing
   * agents goes through the renderer's normal unsaved-work handoff. */
  attend(
    destination: ChatDestination,
    current: () => boolean,
    detached = false
  ) {
    if (
      this.disposed ||
      this.suspended ||
      !available(this.workspace) ||
      !current()
    )
      return;
    if (this.popup && destination.agent !== "grida" && destination.id) {
      this.focus();
      if (this.chat.view().chatId !== destination.id)
        void this.chat
          .dispatch({ type: "open", id: destination.id })
          .catch(() => {});
      return;
    }
    if (this.popup) {
      detached = !this.popup.opening;
      this.release(this.popup);
    }
    this.pendingFocus = {
      target: { ...destination, token: randomUUID(), detached },
      current,
    };
    this.focus();
    this.workspace.window.webContents.send("acp:index-changed");
  }
  async handoff(
    event: IpcMainInvokeEvent,
    target: AcpHandoff,
    check?: () => void
  ) {
    const admit = () => {
      this.check(event, this.workspace);
      if (this.popup || this.picker) throw new Error("Chat unavailable");
      check?.();
    };
    admit();
    if (!this.chat.handoff || this.switching)
      throw new Error("Chat unavailable");
    this.switching = true;
    this.lookup?.abort();
    try {
      const pending = this.pendingFocus;
      const result = await this.chat.handoff(target, admit);
      if (this.pendingFocus === pending) this.pendingFocus = undefined;
      return result;
    } finally {
      this.switching = false;
    }
  }

  private requireLocal() {
    if (this.chat.gridaSelected || this.switching)
      throw new Error("Inactive chat");
  }

  read(event: IpcMainInvokeEvent) {
    this.requireLocal();
    const popup = this.popup;
    if (
      !popup ||
      (popup.opening && event.sender === this.workspace.window.webContents)
    ) {
      this.check(event, this.workspace);
    } else {
      this.check(event, popup);
      // First read follows subscription in the new renderer. Delay the transfer
      // until it has loaded, and abort it if the workspace is revoked first.
      if (popup.opening) {
        const opening = popup.opening;
        popup.opening = undefined;
        clearTimeout(opening.timer);
        this.workspace.window.webContents.send(
          "acp:window-state",
          this.placement()
        );
        focus(popup.window);
        opening.resolve();
      }
    }
    return this.chat.present();
  }

  dispatch(event: IpcMainInvokeEvent, action: AcpAction) {
    this.requireLocal();
    if (this.popup?.opening) throw new Error("Chat is moving");
    this.check(event, this.popup ?? this.workspace);
    if (action?.type === "open" || action?.type === "new")
      this.pendingFocus = undefined;
    return this.chat.dispatch(action);
  }

  private checkChat(event: IpcMainInvokeEvent, chatId: string) {
    this.requireLocal();
    if (this.popup?.opening) throw new Error("Chat is moving");
    this.check(event, this.popup ?? this.workspace);
    if (this.chat.view().chatId !== chatId) throw new Error("Inactive chat");
  }

  readImage(event: IpcMainInvokeEvent, chatId: string, digest: string) {
    this.checkChat(event, chatId);
    if (typeof digest !== "string" || !this.chat.readImage)
      throw Error("Image unavailable");
    return this.chat.readImage(chatId, digest);
  }

  async copyWorkingDirectory(event: IpcMainInvokeEvent, chatId: string) {
    this.checkChat(event, chatId);
    await this.directory.check();
    this.checkChat(event, chatId);
    this.directory.copy();
  }

  /** Only Main chooses paths. Return references, never bytes or a new grant. */
  async pickFiles(event: IpcMainInvokeEvent, chatId: string) {
    this.checkChat(event, chatId);
    if (this.picker) throw new Error("A file picker is already open");
    const picker = { chatId, agent: this.chat.view().agent };
    this.picker = picker;
    const check = () => {
      this.checkChat(event, chatId);
      if (this.picker !== picker || this.chat.view().agent !== picker.agent)
        throw new Error("Inactive file picker");
    };
    try {
      await this.directory.check();
      check();
      const owner = this.popup ?? this.workspace;
      const paths = await this.directory.pickFiles(owner.window);
      check();
      await this.directory.check();
      check();
      const files = await projectFileReferences(this.directory.scope, paths);
      check();
      return files;
    } finally {
      if (this.picker === picker) this.picker = undefined;
    }
  }

  /** Search only names inside the captured workspace. A late result cannot
   * cross into a new window, chat or document, even on the same root. */
  async searchPaths(event: IpcMainInvokeEvent, chatId: string, query: string) {
    this.checkChat(event, chatId);
    if (
      typeof query !== "string" ||
      Buffer.byteLength(query) > 4096 ||
      !query.trim() ||
      /\p{Cc}/u.test(query)
    )
      throw new Error("Invalid search");
    this.lookup?.abort();
    const request = (this.lookup = new AbortController());
    try {
      const matches = await this.search(query, request.signal);
      request.signal.throwIfAborted();
      this.checkChat(event, chatId);
      return matches;
    } finally {
      if (this.lookup === request) this.lookup = undefined;
    }
  }

  publish(view: AcpView) {
    if (this.disposed || this.suspended || !available(this.workspace)) return;
    if (this.chat.gridaSelected) {
      // The native chat sees a refresh signal only, never the local transcript.
      const history = JSON.stringify(view.chats);
      if (this.history !== history) {
        this.history = history;
        this.workspace.window.webContents.send("acp:index-changed");
        this.directory.indexChanged?.();
      }
      return;
    }
    this.history = undefined;
    if (
      this.picker &&
      (this.picker.chatId !== view.chatId || this.picker.agent !== view.agent)
    )
      this.picker = undefined;
    const owner =
      this.popup && !this.popup.opening ? this.popup : this.workspace;
    if (available(owner)) owner.window.webContents.send("acp:view", view);
  }

  async popOut(event: IpcMainInvokeEvent, chatId: string) {
    this.requireLocal();
    this.check(event, this.workspace);
    if (this.chat.view().chatId !== chatId) throw new Error("Inactive chat");
    if (this.popup) {
      if (!this.popup.opening && available(this.popup))
        focus(this.popup.window);
      return;
    }
    this.lookup?.abort();
    this.picker = undefined;
    const popup: ChatWindow = this.create();
    this.popup = popup;
    const { window, url } = popup;
    const contents = window.webContents;
    const close = () => this.release(popup);
    const opened = new Promise<void>((resolve, reject) => {
      popup.opening = { resolve, reject, timer: setTimeout(close, 15_000) };
    });
    // This renderer has a single immutable route. It cannot create a guest,
    // navigate into a different Desktop surface or select a workspace.
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-redirect", (event) => event.preventDefault());
    contents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && details.url !== url) close();
    });
    contents.on("did-navigate-in-page", (_event, next, main) => {
      if (main && next !== url) close();
    });
    contents.once("render-process-gone", close);
    contents.on("did-fail-load", (_event, _code, _reason, _url, main) => {
      if (main) close();
    });
    window.once("closed", close);
    void window.loadURL(url).catch(close);
    return opened;
  }

  returnToMain(event: IpcMainInvokeEvent) {
    const popup = this.popup;
    if (!popup || popup.opening) throw new Error("Inactive chat window");
    this.check(event, popup);
    this.release(popup);
  }

  private release(popup: ChatWindow) {
    if (this.popup !== popup) return;
    this.lookup?.abort();
    this.picker = undefined;
    this.popup = undefined;
    if (popup.opening) {
      clearTimeout(popup.opening.timer);
      popup.opening.reject(new Error("Could not open the chat window."));
    }
    if (!popup.window.isDestroyed()) popup.window.destroy();
    if (this.disposed || this.suspended || !available(this.workspace)) return;
    // The latest draft may still be inside the host's publish debounce.
    this.workspace.window.webContents.send(
      "acp:window-state",
      this.placement()
    );
    this.publish(this.chat.view());
    focus(this.workspace.window);
  }

  focus() {
    if (this.disposed) return;
    const owner =
      this.popup && !this.popup.opening ? this.popup : this.workspace;
    if (available(owner)) focus(owner.window);
  }

  /** Keep an already opened popup in place during a same-project reload.
   * In-flight IPC and picker results still belong to the departing frame. */
  suspend() {
    this.pendingFocus = undefined;
    this.suspended = true;
    this.lookup?.abort();
    this.picker = undefined;
    if (this.popup?.opening) this.release(this.popup);
  }

  resume() {
    if (this.disposed || !this.suspended) return;
    this.suspended = false;
    if (this.popup) this.publish(this.chat.present());
  }

  dispose() {
    this.disposed = true;
    this.lookup?.abort();
    if (this.popup) this.release(this.popup);
  }
}

export async function projectFileReferences(
  scope: NativeFileReference.Scope,
  paths: string[]
) {
  if (!paths.length) return [];
  if (paths.length > NATIVE_CHAT_MAX_ATTACHMENTS)
    throw new Error("Too many files");
  const relative = await Promise.all(
    paths.map(async (path) => {
      const file = await NativeFileReference.resolve(path, scope);
      if (
        file.kind !== "file" ||
        !file.workspacePath ||
        /[\\\p{Cc}]/u.test(file.workspacePath) ||
        file.workspacePath
          .split("/")
          .some((part) => !part || part === "." || part === "..")
      )
        throw new Error("Choose files in this project");
      return file.workspacePath;
    })
  );
  return relative;
}
