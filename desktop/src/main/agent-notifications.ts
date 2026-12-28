/**
 * GRIDA-SEC-004 — route attention within the current authorized workspace.
 *
 * Main owns notification delivery even when no renderer is attached.
 * The shared policy chooses visibility and content. Each host supplies its
 * own grant checks and the route back to the original chat. Grida can
 * open a saved session directly. Local chat targets stay in Main.
 */

import {
  app,
  BrowserWindow,
  Notification,
  type IpcMainInvokeEvent,
  type WebContents,
  type WebContentsDidStartNavigationEventParams,
} from "electron";
import { randomUUID } from "node:crypto";
import type {
  NativeChatNotificationFocus,
  NativeChatWindowState,
} from "@grida/desktop-bridge";
import {
  agent_notifications,
  FALLBACK_TITLE,
} from "./agent-notifications-policy";
import type { ChatLifecycle } from "./chat-lifecycle";
import { IPC_CHANNELS } from "../bridge/contract";
import {
  CHAT_WINDOW_FILM_ENTRY,
  isNativeChatWindowUrl,
} from "../bridge/native-chat-window";
import { isVideoWorkspaceUrl } from "../bridge/video-comment";
import { open_workspace_window, workspaceWindowPath } from "../window";
import { BUNDLED_RENDERER_BASE_URL } from "./bundled-renderer-origin";
import { ipc_sender } from "./ipc-sender";
import type { NativeChatWindowTarget } from "./native-chat-ipc";
import { VideoChatHost } from "./video-chat-host";
import type {
  NativeChatLifecycle,
  NativeChatSession,
} from "./native-agent-chat";

type PendingFocus = Readonly<{
  workspaceId: string;
  intent: NativeChatNotificationFocus;
  current: () => boolean;
  release: () => void;
}>;
const pendingFocus = new WeakMap<WebContents, PendingFocus>();
const chatWindows = new Map<string, BrowserWindow>();
const openingChatWindows = new Map<string, Promise<boolean>>();
type ChatWindowExtension = {
  id: string;
  current: () => boolean;
};
const preparingChatWindows = new WeakMap<
  BrowserWindow,
  {
    origin: BrowserWindow;
    current: () => boolean;
    confirm: (draft?: "ready" | "refused") => void;
    extension?: ChatWindowExtension;
  }
>();
const CHAT_WINDOW_PRESENTATION_TIMEOUT_MS = 15_000;

type ChatWindowHandoff = {
  origin: BrowserWindow;
  popup: BrowserWindow;
  current: () => boolean;
  release: () => void;
  extension?: ChatWindowExtension;
  capturedInputChannel?: string;
  afterReturn?: () => void;
  draft?: {
    url: string;
    closing: boolean;
    closeAllowed: boolean;
    focusOrigin: boolean;
  };
};
const byOrigin = new WeakMap<BrowserWindow, ChatWindowHandoff>();
const byPopup = new WeakMap<BrowserWindow, ChatWindowHandoff>();
const returnedDrafts = new WeakMap<
  BrowserWindow,
  NonNullable<NativeChatWindowState["draftReturned"]>
>();

/** A popup may request its project list before acknowledging presentation. */
export function nativeChatOrigin(popup: BrowserWindow) {
  const pair = byPopup.get(popup) ?? preparingChatWindows.get(popup);
  return pair?.current() ? pair.origin : undefined;
}

export function hasNativeChatWindowHandoff(window: BrowserWindow): boolean {
  const { poppedOut, canReturn } = windowState(window);
  return poppedOut || canReturn || preparingChatWindows.has(window);
}

function workspaceFor(raw: string): string | undefined {
  const url = URL.parse(raw);
  if (
    url?.pathname !== "/desktop/workspace" ||
    !ipc_sender.isAllowed(raw, BUNDLED_RENDERER_BASE_URL)
  )
    return;
  const [id, duplicate] = url.searchParams.getAll("id");
  return id && duplicate === undefined ? id : undefined;
}

function ordinaryWorkspace(window: BrowserWindow): boolean {
  const url = URL.parse(window.webContents.getURL());
  return !!url && !isNativeChatWindowUrl(url) && !isVideoWorkspaceUrl(url);
}

function hasVisibleChat(window: BrowserWindow): boolean {
  const url = URL.parse(window.webContents.getURL());
  return (
    !!url &&
    !windowState(window).poppedOut &&
    (!isVideoWorkspaceUrl(url) || VideoChatHost.isChatVisible(window))
  );
}

function presentsChatWindow(
  window: BrowserWindow,
  workspaceId: string
): boolean {
  const raw = window.webContents.getURL();
  const url = URL.parse(raw);
  return (
    !!url && isNativeChatWindowUrl(url) && workspaceFor(raw) === workspaceId
  );
}

function liveMainFrame(sender: WebContents) {
  if (sender.isDestroyed() || sender.isLoadingMainFrame()) return;
  const frame = sender.mainFrame;
  if (!frame.isDestroyed() && !frame.detached) return frame;
}

/** Wake the pane's guarded take; the staged intent is the only payload. */
function wakeFocus(sender: WebContents, workspaceId: string): void {
  const frame = liveMainFrame(sender);
  if (!frame || workspaceFor(frame.url) !== workspaceId) return;
  try {
    frame.send(IPC_CHANNELS.AGENT_FOCUS_SESSION);
  } catch {
    // A navigation may replace the frame before the wake reaches it.
  }
}

function stageFocus(
  sender: WebContents,
  workspaceId: string,
  intent: NativeChatNotificationFocus,
  current: () => boolean
): void {
  pendingFocus.get(sender)?.release();
  const release = () => {
    if (pendingFocus.get(sender) === entry) pendingFocus.delete(sender);
    sender.off("did-start-navigation", starting);
    sender.off("did-navigate", navigated);
    sender.off("did-navigate-in-page", inPage);
    sender.off("render-process-gone", release);
    sender.off("destroyed", release);
  };
  const starting = ({
    isMainFrame,
    url,
  }: {
    isMainFrame: boolean;
    url: string;
  }) => {
    if (isMainFrame && workspaceFor(url) !== workspaceId) release();
  };
  const navigated = (_event: unknown, url: string) => {
    if (workspaceFor(url) !== workspaceId) release();
  };
  const inPage = (event: unknown, url: string, isMainFrame: boolean) => {
    if (isMainFrame) navigated(event, url);
  };
  const entry = { workspaceId, intent, current, release };
  pendingFocus.set(sender, entry);
  sender.on("did-start-navigation", starting);
  sender.on("did-navigate", navigated);
  sender.on("did-navigate-in-page", inPage);
  sender.once("render-process-gone", release);
  sender.once("destroyed", release);
}

/** The invoke's window role and URL are checked before the mailbox is read. */
export function takeNativeNotificationFocus({
  sender,
  senderFrame,
}: Pick<
  IpcMainInvokeEvent,
  "sender" | "senderFrame"
>): NativeChatNotificationFocus | null {
  const entry = pendingFocus.get(sender);
  if (!entry || !senderFrame || senderFrame !== liveMainFrame(sender))
    return null;
  const intent =
    workspaceFor(senderFrame.url) === entry.workspaceId && entry.current()
      ? entry.intent
      : null;
  entry.release();
  return intent;
}

function resolveWorkspaceWindow(
  workspaceId: string,
  navigation: AgentNotificationNavigation,
  matches: (window: BrowserWindow) => boolean = () => true
): BrowserWindow | null {
  return (
    BrowserWindow.getAllWindows().find((window) => {
      return (
        !window.isDestroyed() &&
        !preparingChatWindows.has(window) &&
        navigation.admits(window) &&
        workspaceFor(window.webContents.getURL()) === workspaceId &&
        matches(window)
      );
    }) ?? null
  );
}

export type AgentNotificationNavigation = {
  allowReopen: boolean;
  focusGrida: (
    window: BrowserWindow,
    sessionId: string,
    current: () => boolean
  ) => void;
  can_open: () => boolean;
  admits: (window: BrowserWindow) => boolean;
  register: (window: BrowserWindow) => boolean;
  focus_entry: () => void;
  chatPresentation: (
    sender: WebContents,
    session: NativeChatSession
  ) => boolean | undefined;
};

function requestWindow(event: IpcMainInvokeEvent) {
  const { sender, senderFrame } = event;
  if (!senderFrame || senderFrame !== liveMainFrame(sender)) return;
  const window = BrowserWindow.fromWebContents(sender);
  if (window?.webContents === sender) return window;
}

function windowState(window: BrowserWindow): NativeChatWindowState {
  const handoff = byOrigin.get(window);
  const popup = byPopup.get(window);
  const draftReturned = returnedDrafts.get(window);
  const poppedOut = handoff?.current() === true;
  const canReturn = popup?.current() === true;
  const pair = poppedOut ? handoff : canReturn ? popup : undefined;
  const capturedInputChannel = pair?.capturedInputChannel;
  return {
    poppedOut,
    canReturn,
    ...(capturedInputChannel && { capturedInputChannel }),
    ...(popup?.draft?.closing && { draftClosing: true as const }),
    ...(draftReturned && { draftReturned }),
  };
}

function publishWindowState(window: BrowserWindow) {
  if (window.isDestroyed()) return;
  const frame = liveMainFrame(window.webContents);
  if (!frame || !workspaceFor(frame.url)) return;
  try {
    frame.send(
      IPC_CHANNELS.NATIVE_CHAT_WINDOW_STATE_CHANGED,
      windowState(window)
    );
  } catch {
    // The popup or its source may navigate before the event arrives.
  }
}

export function readNativeChatWindowState(event: IpcMainInvokeEvent) {
  const window = requestWindow(event);
  return window ? windowState(window) : { poppedOut: false, canReturn: false };
}

export function confirmNativeChatWindowPresentation(event: IpcMainInvokeEvent) {
  const popup = requestWindow(event);
  if (popup) preparingChatWindows.get(popup)?.confirm();
}

/** Main-owned launch context for any chat created in a paired pop-out. */
export function nativeChatWindowExtension(
  event: IpcMainInvokeEvent,
  workspaceId: string
): string | undefined {
  const popup = requestWindow(event);
  const href = event.senderFrame?.url ?? "";
  const url = URL.parse(href);
  if (!popup || !url || !isNativeChatWindowUrl(url)) return;
  const extension =
    byPopup.get(popup)?.extension ?? preparingChatWindows.get(popup)?.extension;
  if (extension) {
    if (workspaceFor(href) !== workspaceId || !extension.current())
      throw new Error("native_chat_extension_scope_changed");
    return extension.id;
  }
  // A route marker can require the original handoff, but cannot supply it.
  if (new URLSearchParams(url.hash.slice(1)).has(CHAT_WINDOW_FILM_ENTRY))
    throw new Error("native_chat_extension_scope_changed");
}

export function nativeChatDraftWindowStatus(
  event: IpcMainInvokeEvent,
  status: unknown
) {
  const popup = requestWindow(event);
  const url = URL.parse(event.senderFrame?.url ?? "");
  if (!popup || !url || !isNativeChatWindowUrl(url))
    throw new Error("native_chat_window_unavailable");
  const prepare = preparingChatWindows.get(popup);
  if (prepare && (status === "ready" || status === "refused")) {
    prepare.confirm(status);
    return;
  }
  const handoff = byPopup.get(popup);
  const draft = handoff?.draft;
  if (
    !handoff ||
    !draft?.closing ||
    draft.url !== url.href ||
    !handoff.current() ||
    (status !== "returned" && status !== "refused")
  )
    throw new Error("native_chat_window_unavailable");
  draft.closing = false;
  if (status === "refused") {
    handoff.afterReturn = undefined;
    draft.focusOrigin = false;
    publishWindowState(popup);
  } else {
    draft.closeAllowed = true;
    setImmediate(() => {
      if (!popup.isDestroyed()) popup.close();
    });
  }
}

export function returnNativeChatToMainWindow(
  event: IpcMainInvokeEvent,
  afterReturn?: () => void
): void {
  const popup = requestWindow(event);
  const handoff = popup && byPopup.get(popup);
  const url = URL.parse(event.senderFrame?.url ?? "");
  if (!popup || !handoff?.current() || !url || !isNativeChatWindowUrl(url))
    throw new Error("native_chat_window_origin_unavailable");
  returnPopup(handoff, afterReturn);
}

/** Use the same draft-preserving return path for a Main-owned click. */
export function returnNativePopup(
  origin: BrowserWindow,
  afterReturn: () => void
) {
  const handoff = byOrigin.get(origin);
  if (!handoff?.current()) return afterReturn();
  returnPopup(handoff, afterReturn);
}

function returnPopup(handoff: ChatWindowHandoff, afterReturn?: () => void) {
  const { popup } = handoff;
  if (handoff.draft?.closing) return;
  handoff.afterReturn = afterReturn;
  if (handoff.draft) {
    handoff.draft.focusOrigin = true;
    popup.close();
    return;
  }
  popup.once("closed", () => {
    if (!handoff.current()) return;
    app.focus({ steal: true });
    if (handoff.origin.isMinimized()) handoff.origin.restore();
    handoff.origin.focus();
  });
  popup.close();
}

/** Open one separate chat window for the admitted workspace. */
export async function openNativeChatWindow(
  workspaceId: string,
  intent: NativeChatWindowTarget,
  navigation: AgentNotificationNavigation,
  event: IpcMainInvokeEvent,
  attachmentCurrent: () => boolean = () => true
): Promise<boolean> {
  const origin = requestWindow(event);
  const { sender, senderFrame } = event;
  const originUrl = URL.parse(senderFrame?.url ?? "");
  if (!origin || !senderFrame || !originUrl || isNativeChatWindowUrl(originUrl))
    return false;
  const isDraft = "draftId" in intent;
  const isVideo = isVideoWorkspaceUrl(originUrl);
  const film = isVideo ? VideoChatHost.chatProject(origin) : undefined;
  if (isVideo && film?.workspaceId !== workspaceId) return false;
  const videoScope = film?.scope;
  const draft = isDraft
    ? { id: intent.draftId, checkpoint: intent.checkpoint, scope: videoScope }
    : undefined;
  const sameScope = (raw: string) => {
    const url = URL.parse(raw);
    return (
      !!url &&
      workspaceFor(raw) === workspaceId &&
      !isNativeChatWindowUrl(url) &&
      isVideoWorkspaceUrl(url) === isVideo &&
      (!film || VideoChatHost.chatProject(origin)?.id === film.id)
    );
  };
  const source = new AbortController();
  const current = () =>
    !source.signal.aborted &&
    navigation.can_open() &&
    !origin.isDestroyed() &&
    navigation.admits(origin) &&
    senderFrame === liveMainFrame(sender) &&
    sameScope(senderFrame.url);
  if (!current()) return false;
  const stopWatchingOpening = ipc_sender.watchNavigation(
    sender,
    () => source.abort(),
    sameScope
  );

  const previous = openingChatWindows.get(workspaceId) ?? Promise.resolve();
  const opening: Promise<boolean> = previous
    .catch(() => {})
    .then(async () => {
      if (!current() || !attachmentCurrent()) return false;
      const target = {
        workspace_id: workspaceId,
        profile_id: intent.profileId,
        chat_film_entry: film?.entry,
        ...(isDraft
          ? { chat_draft: draft }
          : { session_id: intent.session.id }),
        chat_window: true,
      };
      const targetUrl = `${BUNDLED_RENDERER_BASE_URL}${workspaceWindowPath(target)}`;
      const existing = chatWindows.get(workspaceId);
      // A draft window must finish returning before a different chat replaces it.
      if (existing && byPopup.get(existing)?.draft) return false;
      const reused =
        !isDraft &&
        !film &&
        existing &&
        !existing.isDestroyed() &&
        navigation.admits(existing) &&
        presentsChatWindow(existing, workspaceId) &&
        !new URLSearchParams(
          new URL(existing.webContents.getURL()).hash.slice(1)
        ).has(CHAT_WINDOW_FILM_ENTRY) &&
        navigation.chatPresentation(existing.webContents, intent.session) ===
          true;
      const popup = reused
        ? existing
        : open_workspace_window({
            app,
            base_url: BUNDLED_RENDERER_BASE_URL,
            defer_navigation: true,
            ...target,
          });
      const popupCurrent = () =>
        current() &&
        !popup.isDestroyed() &&
        navigation.admits(popup) &&
        presentsChatWindow(popup, workspaceId) &&
        (!(draft || film) || popup.webContents.getURL() === targetUrl);
      const extension = film && { id: film.extensionId, current: popupCurrent };
      if (!reused) {
        const contents = popup.webContents;
        const ready = Promise.withResolvers<boolean>();
        const cancel = () => ready.resolve(false);
        const valid = () => popupCurrent() && attachmentCurrent();
        const confirm = (draftStatus?: "ready" | "refused") => {
          if (!valid()) return cancel();
          if (isDraft && draftStatus === "refused") return cancel();
          if (
            isDraft
              ? draftStatus === "ready"
              : !draftStatus &&
                navigation.chatPresentation(contents, intent.session) === true
          )
            ready.resolve(true);
        };
        // Keep the old window alive until the new renderer presents the chat.
        preparingChatWindows.set(popup, {
          origin,
          current,
          confirm,
          extension: extension && {
            id: extension.id,
            current: valid,
          },
        });
        const timeout = setTimeout(cancel, CHAT_WINDOW_PRESENTATION_TIMEOUT_MS);
        source.signal.addEventListener("abort", cancel, { once: true });
        popup.once("closed", cancel);
        contents.once("render-process-gone", cancel);
        try {
          if (!navigation.register(popup)) return false;
          void popup
            .loadURL(targetUrl)
            .then(() => confirm())
            .catch(cancel);
          if (!(await ready.promise) || !valid()) return false;
          chatWindows.set(workspaceId, popup);
        } catch {
          return false;
        } finally {
          clearTimeout(timeout);
          source.signal.removeEventListener("abort", cancel);
          popup.off("closed", cancel);
          if (!contents.isDestroyed())
            contents.off("render-process-gone", cancel);
          preparingChatWindows.delete(popup);
          if (chatWindows.get(workspaceId) !== popup && !popup.isDestroyed())
            popup.destroy();
        }
        popup.once("closed", () => {
          if (chatWindows.get(workspaceId) === popup)
            chatWindows.delete(workspaceId);
          byPopup.get(popup)?.release();
        });
        if (
          existing &&
          !existing.isDestroyed() &&
          navigation.admits(existing) &&
          presentsChatWindow(existing, workspaceId)
        )
          existing.destroy();
      }
      pendingFocus.get(popup.webContents)?.release();
      if (byPopup.get(popup)?.origin !== origin) {
        byOrigin.get(origin)?.release();
        byPopup.get(popup)?.release();
        const contents = popup.webContents;
        const publishPopupState = () => publishWindowState(popup);
        const release = () => {
          stopWatchingOrigin();
          contents.off("render-process-gone", release);
          contents.off("did-start-navigation", popupNavigating);
          contents.off("did-finish-load", publishPopupState);
          if (handoff.draft) popup.off("close", closeDraft);
          if (byOrigin.get(origin) === handoff) byOrigin.delete(origin);
          if (byPopup.get(popup) === handoff) byPopup.delete(popup);
          if (current()) {
            if (draft && handoff.draft) {
              returnedDrafts.set(origin, {
                id: randomUUID(),
                draftId: draft.id,
                scope: videoScope,
              });
              if (handoff.draft.closeAllowed && handoff.draft.focusOrigin) {
                app.focus({ steal: true });
                if (origin.isMinimized()) origin.restore();
                origin.focus();
              }
            }
            publishWindowState(origin);
            // Only a completed return can continue a pending navigation.
            if (
              popup.isDestroyed() &&
              (!handoff.draft || handoff.draft.closeAllowed)
            )
              handoff.afterReturn?.();
          }
          if (!popup.isDestroyed() && navigation.admits(popup))
            publishWindowState(popup);
        };
        const popupNavigating = ({
          isMainFrame,
          isSameDocument,
          url,
        }: WebContentsDidStartNavigationEventParams) => {
          if (!isMainFrame) return;
          const parsed = URL.parse(url);
          if (
            !parsed ||
            !isNativeChatWindowUrl(parsed) ||
            workspaceFor(url) !== workspaceId ||
            ((draft || film) && url !== targetUrl)
          )
            release();
          else if (film && !isSameDocument) {
            // A new renderer has no record of the old channel's attempted sends.
            handoff.capturedInputChannel = randomUUID();
            publishWindowState(origin);
          }
        };
        const stopWatchingOrigin = ipc_sender.watchNavigation(
          sender,
          release,
          sameScope
        );
        const handoff: ChatWindowHandoff = {
          origin,
          popup,
          current,
          release,
          extension,
          capturedInputChannel: film ? randomUUID() : undefined,
          ...(draft && {
            draft: {
              url: targetUrl,
              closing: false,
              closeAllowed: false,
              focusOrigin: false,
            },
          }),
        };
        const closeDraft = (event: Electron.Event) => {
          if (!handoff.draft || handoff.draft.closeAllowed || !current())
            return;
          event.preventDefault();
          if (handoff.draft.closing) return;
          handoff.draft.closing = true;
          publishWindowState(popup);
        };
        if (draft) popup.on("close", closeDraft);
        returnedDrafts.delete(origin);
        byOrigin.set(origin, handoff);
        byPopup.set(popup, handoff);
        contents.once("render-process-gone", release);
        contents.on("did-start-navigation", popupNavigating);
        if (film) contents.on("did-finish-load", publishPopupState);
        publishWindowState(origin);
      }
      publishWindowState(popup);
      app.focus({ steal: true });
      if (popup.isMinimized()) popup.restore();
      popup.show();
      popup.focus();
      return true;
    });
  openingChatWindows.set(workspaceId, opening);
  try {
    return await opening;
  } finally {
    stopWatchingOpening();
    if (openingChatWindows.get(workspaceId) === opening)
      openingChatWindows.delete(workspaceId);
  }
}

/**
 * Bring the user to the chat (RFC `events` §click-to-attend).
 * Re-resolves the window at click time — it may have opened or closed
 * since the notification was shown.
 */
function attendSession(
  event: NativeChatLifecycle,
  workspaceId: string,
  navigation: AgentNotificationNavigation,
  current: () => boolean,
  profileId?: string
) {
  const question = event.kind === "question_asked" ? event : undefined;
  const presented = question ?? (event.kind === "settled" ? event : undefined);
  const owning =
    presented &&
    ((window: BrowserWindow) =>
      (question !== undefined || !ordinaryWorkspace(window)) &&
      navigation.chatPresentation(window.webContents, presented.session) !==
        undefined);
  focusNativeChat(
    workspaceId,
    {
      sessionId: event.sessionId,
      ...(profileId && { profileId }),
      ...(question?.side && { side: true as const }),
    },
    navigation,
    current,
    owning
  );
}

/** Open a Main-resolved chat target, reusing an admitted workspace window. */
export function focusNativeChat(
  workspaceId: string,
  intent: NativeChatNotificationFocus,
  navigation: AgentNotificationNavigation,
  current: () => boolean = () => true,
  owning?: (window: BrowserWindow) => boolean
): boolean {
  if (!navigation.can_open()) {
    navigation.focus_entry();
    return false;
  }
  if (!current()) return false;
  // Keep the original workspace parked while its draft is editable in a popup.
  const canAttend = (window: BrowserWindow) =>
    intent.side || !byOrigin.get(window)?.draft;
  const target =
    (owning &&
      resolveWorkspaceWindow(
        workspaceId,
        navigation,
        (window) =>
          canAttend(window) && hasVisibleChat(window) && owning(window)
      )) ??
    (owning &&
      resolveWorkspaceWindow(
        workspaceId,
        navigation,
        (window) => canAttend(window) && owning(window)
      )) ??
    (intent.side
      ? null
      : resolveWorkspaceWindow(
          workspaceId,
          navigation,
          (window) =>
            canAttend(window) &&
            (ordinaryWorkspace(window) ||
              (!navigation.allowReopen && VideoChatHost.isChatVisible(window)))
        ));
  if (!target && (intent.side || !navigation.allowReopen)) return false;
  // macOS can leave the app in the background after BrowserWindow.focus().
  app.focus({ steal: true });
  if (target) {
    if (target.isMinimized()) target.restore();
    target.focus();
    const admitted = () =>
      !target.isDestroyed() &&
      navigation.can_open() &&
      navigation.admits(target) &&
      workspaceFor(target.webContents.getURL()) === workspaceId &&
      (!intent.side || owning?.(target) === true);
    if (!admitted() || !current()) return false;
    if (!intent.side) byOrigin.get(target)?.release();
    stageFocus(
      target.webContents,
      workspaceId,
      intent,
      () => admitted() && current()
    );
    wakeFocus(target.webContents, workspaceId);
    if (!intent.side) {
      const sender = target.webContents;
      navigation.focusGrida(
        target,
        intent.sessionId,
        () =>
          admitted() && current() && pendingFocus.get(sender)?.intent === intent
      );
    }
    return true;
  }
  const window = open_workspace_window({
    app,
    base_url: BUNDLED_RENDERER_BASE_URL,
    workspace_id: workspaceId,
    session_id: intent.sessionId,
    ...(intent.profileId && { profile_id: intent.profileId }),
  });
  return navigation.register(window);
}

/** A host resolves its own grants and presentation. Delivery always goes
 * through the same suppression, authorization and preview checks. */
export async function notifyChat(
  event: ChatLifecycle.Event,
  target: {
    title: string;
    current(): boolean;
    authorized(): boolean | Promise<boolean>;
    background(scope: "workspace" | "chat"): boolean;
    attend(): void;
  }
): Promise<void> {
  const decision = agent_notifications.decide(event, target.title);
  if (!decision || !Notification.isSupported()) return;
  const eligible = () => target.current() && target.background(decision.scope);
  if (!eligible()) return;
  const access = target.authorized();
  if (typeof access === "boolean") {
    if (!access) return;
  } else if (!(await access) || !eligible()) return;
  let preview: ChatLifecycle.Preview | undefined;
  if (decision.readPreview) {
    preview = await decision.readPreview().catch(() => undefined);
    if (!eligible()) return;
  }
  showNotification(decision.content(preview), target.attend);
}

export function notifyNativeChat(
  workspaceId: string,
  event: NativeChatLifecycle,
  navigation: AgentNotificationNavigation,
  current: () => boolean,
  profileId?: string
): Promise<void> {
  return notifyChat(event, {
    title: FALLBACK_TITLE,
    current: () => current() && navigation.can_open(),
    authorized: navigation.can_open,
    background: (scope) => {
      if (scope === "workspace")
        return !resolveWorkspaceWindow(
          workspaceId,
          navigation,
          (w) => w.isFocused() && hasVisibleChat(w)
        );
      if (!("session" in event)) return false;
      const presentation = (window: BrowserWindow) =>
        navigation.chatPresentation(window.webContents, event.session);
      const side = event.kind === "question_asked" && event.side;
      if (
        side &&
        !resolveWorkspaceWindow(
          workspaceId,
          navigation,
          (w) => presentation(w) !== undefined
        )
      )
        return false;
      return !resolveWorkspaceWindow(
        workspaceId,
        navigation,
        (w) =>
          w.isFocused() &&
          (side || hasVisibleChat(w)) &&
          presentation(w) === true
      );
    },
    attend: () => {
      if (current())
        attendSession(event, workspaceId, navigation, current, profileId);
    },
  });
}

function showNotification(
  decision: agent_notifications.Content,
  attend: () => void
): void {
  const notification = new Notification({
    title: decision.title,
    body: decision.body,
  });
  notification.on("click", attend);
  // macOS rejects notifications silently when the app's identity isn't
  // authorized (UNErrorDomain 1 — e.g. ad-hoc-signed dev builds, or the
  // user disabled the app in Notification Center). Without this listener
  // the whole pipeline looks healthy while nothing ever appears.
  notification.on("failed", (_event, error) => {
    console.warn(`[agent-notifications] OS rejected notification: ${error}`);
  });
  notification.show();
}
