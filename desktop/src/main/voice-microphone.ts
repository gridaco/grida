// GRIDA-SEC-004 — Main mediates microphone and workspace fullscreen access.
import type { Session, WebContents } from "electron";
import { ipc_admission } from "./ipc-admission";
import { ipc_sender } from "./ipc-sender";

export function installVoiceMicrophonePolicy({
  session,
  editorOrigin,
  admitted,
  ready,
  allowOtherPermissions = true,
}: {
  session: Session;
  editorOrigin: string;
  admitted(sender: WebContents): boolean;
  ready(): boolean;
  /** A dedicated renderer can deny other permissions except workspace fullscreen. */
  allowOtherPermissions?: boolean;
}) {
  function admittedPath(
    sender: WebContents | null,
    isMainFrame: boolean,
    requestingUrl: string | undefined
  ) {
    if (!sender || !isMainFrame || sender.isDestroyed() || !admitted(sender))
      return null;
    const url = sender.mainFrame.url;
    const pathname = ipc_sender.pathname(url);
    if (
      !ipc_sender.isAllowed(url, editorOrigin) ||
      (requestingUrl &&
        (!ipc_sender.isAllowed(requestingUrl, editorOrigin) ||
          ipc_sender.pathname(requestingUrl) !== pathname))
    )
      return null;
    return pathname;
  }

  function allowNonMedia(
    sender: WebContents | null,
    permission: string,
    details: { isMainFrame: boolean; requestingUrl?: string },
    origin?: string
  ) {
    // Explicit player fullscreen is independent of microphone configuration.
    // The restricted session still denies automatic-fullscreen.
    return (
      allowOtherPermissions ||
      (permission === "fullscreen" &&
        (origin === undefined ||
          ipc_sender.isSameOrigin(origin, editorOrigin)) &&
        admittedPath(sender, details.isMainFrame, details.requestingUrl) ===
          "/desktop/workspace")
    );
  }

  session.setPermissionCheckHandler((sender, permission, origin, details) => {
    if (permission !== "media")
      return allowNonMedia(sender, permission, details, origin);
    if (
      details.mediaType !== "audio" ||
      !ipc_sender.isSameOrigin(origin, editorOrigin)
    )
      return false;
    const pathname = admittedPath(
      sender,
      details.isMainFrame,
      details.requestingUrl
    );
    return (
      pathname === "/desktop/settings" ||
      (ipc_admission.isVoiceComposer(pathname) && ready())
    );
  });

  session.setPermissionRequestHandler((sender, permission, reply, details) => {
    if (permission !== "media")
      return reply(allowNonMedia(sender, permission, details));
    const pathname = admittedPath(
      sender,
      details.isMainFrame,
      details.requestingUrl
    );
    reply(
      "mediaTypes" in details &&
        details.mediaTypes?.length === 1 &&
        details.mediaTypes[0] === "audio" &&
        ipc_admission.isVoiceComposer(pathname) &&
        ready()
    );
  });
}
