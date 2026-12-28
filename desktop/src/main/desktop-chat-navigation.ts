// GRIDA-SEC-004 — every chat destination must stay inside its launch's
// workspace admission, including delayed notification clicks.
import type { IpcMainInvokeEvent, WebContents } from "electron";
import {
  focusNativeChat,
  notifyNativeChat,
  openNativeChatWindow,
  type AgentNotificationNavigation,
} from "./agent-notifications";
import type { NativeChatIpc, NativeChatWindowTarget } from "./native-chat-ipc";
import type { DesktopChatLifecycle } from "./native-desktop-agent";

type Admission = Omit<
  AgentNotificationNavigation,
  "chatPresentation" | "allowReopen"
> &
  (
    | { allowReopen: true }
    | {
        allowReopen: false;
        accepts(workspaceId: string, popupSender?: WebContents): boolean;
      }
  );

/** Main composes the agent before IPC. Bind presentation once, before any
 * renderer starts, and use the same navigation for every way into a chat. */
export function createDesktopChatNavigation(admission: Admission) {
  let navigation: AgentNotificationNavigation | undefined;
  const accepts = (id: string, sender?: WebContents) =>
    admission.allowReopen || admission.accepts(id, sender);
  const onLifecycle: DesktopChatLifecycle = (id, event, current, profileId) => {
    if (!navigation) throw new Error("native_chat_navigation_unbound");
    if (!accepts(id)) return;
    return notifyNativeChat(
      id,
      event,
      navigation,
      () => accepts(id) && current(),
      profileId
    );
  };
  function bind(ipc: Pick<NativeChatIpc, "chatPresentation">) {
    if (navigation) throw new Error("native_chat_navigation_already_bound");
    const bound: AgentNotificationNavigation = {
      ...admission,
      chatPresentation: ipc.chatPresentation.bind(ipc),
    };
    navigation = bound;
    const focus = (id: string, sessionId: string, current = () => true) =>
      accepts(id) &&
      current() &&
      focusNativeChat(id, { sessionId }, bound, () => accepts(id) && current());
    return {
      openRestored: focus,
      openReference: (id: string, sessionId: string, current: () => boolean) =>
        bound.can_open() && focus(id, sessionId, current),
      openWindow: (
        id: string,
        target: NativeChatWindowTarget,
        event: IpcMainInvokeEvent,
        current: () => boolean
      ) =>
        accepts(id, event.sender)
          ? openNativeChatWindow(
              id,
              target,
              bound,
              event,
              () => accepts(id, event.sender) && current()
            )
          : Promise.resolve(false),
    };
  }
  return { onLifecycle, bind };
}

export type DesktopChatNavigation = ReturnType<
  typeof createDesktopChatNavigation
>;
