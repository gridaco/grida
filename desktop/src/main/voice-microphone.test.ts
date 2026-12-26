import type { Session, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { BUNDLED_RENDERER_BASE_URL as origin } from "./bundled-renderer-origin";
import { installVoiceMicrophonePolicy } from "./voice-microphone";

function policy(allowOtherPermissions?: boolean) {
  const session = {
    setPermissionCheckHandler: vi.fn<Session["setPermissionCheckHandler"]>(),
    setPermissionRequestHandler:
      vi.fn<Session["setPermissionRequestHandler"]>(),
  };
  const admitted = new Set<WebContents>();
  let configured = false;
  installVoiceMicrophonePolicy({
    session: session as unknown as Session,
    editorOrigin: origin,
    ready: () => configured,
    admitted: (sender) => admitted.has(sender),
    allowOtherPermissions,
  });
  const check = session.setPermissionCheckHandler.mock.calls[0][0]!;
  const request = session.setPermissionRequestHandler.mock.calls[0][0]!;
  function frame(route: string) {
    const url = origin + route;
    const sender = {
      mainFrame: { url },
      isDestroyed: () => false,
    } as unknown as WebContents;
    const details = { requestingUrl: url, isMainFrame: true };
    function ask(
      permission: "media" | "notifications",
      extra: Partial<Electron.MediaAccessPermissionRequest>
    ) {
      const reply = vi.fn<(allow: boolean) => void>();
      request(sender, permission, reply, { ...details, ...extra });
      expect(reply).toHaveBeenCalledOnce();
      return reply.mock.calls[0][0];
    }
    return {
      sender,
      canCheckAudio: (
        extra: Partial<Electron.PermissionCheckHandlerHandlerDetails> = {},
        source = origin
      ) =>
        check(sender, "media", source, {
          ...details,
          mediaType: "audio",
          ...extra,
        }),
      canRecord: (extra: Partial<Electron.MediaAccessPermissionRequest> = {}) =>
        ask("media", { mediaTypes: ["audio"], ...extra }),
      canCheckNotifications: () =>
        check(sender, "notifications", origin, details),
      canRequestNotifications: () => ask("notifications", {}),
    };
  }
  return {
    frame,
    admitted,
    configure: () => {
      configured = true;
    },
  };
}

describe("Desktop microphone policy", () => {
  it("requires current admission and configured Voice for both the workspace and detached chat", () => {
    const { frame, admitted, configure } = policy(false);
    const main = frame("/desktop/workspace?id=0123456789abcdef");
    const detached = frame(
      "/desktop/workspace?chat-window=1&launch=00000000-0000-4000-8000-000000000000&id=0123456789abcdef"
    );
    admitted.add(main.sender);
    expect(main.canCheckAudio()).toBe(false);
    expect(main.canRecord()).toBe(false);
    configure();
    expect(main.canCheckAudio()).toBe(true);
    expect(main.canRecord()).toBe(true);
    expect(detached.canRecord()).toBe(false);
    admitted.delete(main.sender);
    admitted.add(detached.sender);
    expect(main.canRecord()).toBe(false);
    expect(detached.canCheckAudio()).toBe(true);
    expect(detached.canRecord()).toBe(true);
  });

  it("rejects subframes, foreign origins, other paths and non-audio capture", () => {
    const { frame, admitted, configure } = policy(false);
    const main = frame("/desktop/workspace");
    admitted.add(main.sender);
    configure();
    for (const details of [
      { isMainFrame: false },
      { requestingUrl: "https://example.org/desktop/workspace" },
      { requestingUrl: origin + "/desktop/settings" },
    ]) {
      expect(main.canCheckAudio(details)).toBe(false);
      expect(main.canRecord(details)).toBe(false);
    }
    expect(main.canCheckAudio({}, "grida-app://other")).toBe(false);
    expect(main.canCheckAudio({ mediaType: "video" })).toBe(false);
    expect(main.canRecord({ mediaTypes: ["video"] })).toBe(false);
    expect(main.canRecord({ mediaTypes: ["audio", "video"] })).toBe(false);
    expect(main.canRecord({ mediaTypes: [] })).toBe(false);
    const tools = frame("/desktop/tools");
    admitted.add(tools.sender);
    expect(tools.canCheckAudio()).toBe(false);
    expect(tools.canRecord()).toBe(false);
  });

  it("permits a device check in admitted settings without granting recording", () => {
    const { frame, admitted, configure } = policy(false);
    const settings = frame("/desktop/settings");
    expect(settings.canCheckAudio()).toBe(false);
    admitted.add(settings.sender);
    expect(settings.canCheckAudio()).toBe(true);
    configure();
    expect(settings.canRecord()).toBe(false);
  });

  it("keeps the caller's policy for unrelated checks and requests", () => {
    const restricted = policy(false).frame("/desktop/workspace");
    expect(restricted.canCheckNotifications()).toBe(false);
    expect(restricted.canRequestNotifications()).toBe(false);
    const ordinary = policy().frame("/desktop/workspace");
    expect(ordinary.canCheckNotifications()).toBe(true);
    expect(ordinary.canRequestNotifications()).toBe(true);
  });
});
