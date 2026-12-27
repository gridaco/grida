// GRIDA-SEC-004 / GRIDA-SEC-008 — the native host owns model choice and credentials.
import type { registerIpcHandlers } from "./ipc-handlers";
import { NativeAgentProcess } from "./native-agent-process";
import { NativeChatSelections } from "./native-chat-selections";
import type { NativeDesktopAgent } from "./native-desktop-agent";

export async function openNativeChatSelections(
  native: NativeDesktopAgent,
  userDataPath: string
) {
  const chatSelections = await NativeChatSelections.open({
    userDataPath,
    choice: (workspaceId, profileId) =>
      native.selectionChoice(workspaceId, profileId),
    normalize: (workspaceId, selected) =>
      native.normalizeSubscriptionChoice(workspaceId, selected),
    initial: (workspaceId) => native.initialSelection(workspaceId),
    legacy: (workspaceId, value) => native.legacySelection(workspaceId, value),
    query: (workspaceId, sessionId, operation, body) =>
      native.selectionRequest(workspaceId, sessionId, operation, body),
  });
  void chatSelections
    .recover()
    .catch(() =>
      console.error("[grida] pending chat selection needs recovery")
    );
  return chatSelections;
}

/** Only Main selects the host. The caller owns window and project admission. */
export function nativeWorkspaceChatIpc(
  native: NativeDesktopAgent,
  resourcesPath: string
) {
  return {
    resolve_native_chat: (_window, workspaceId, profileId) =>
      native.currentForWindow(workspaceId, profileId),
    ensure_native_chat: (workspaceId, requireCurrent) =>
      native.ensure(workspaceId, requireCurrent),
    supports_automatic_approval_review: () =>
      NativeAgentProcess.supportsScopedApprovals(resourcesPath),
    native_chat_skills: (workspaceId) => native.skills(workspaceId),
    native_chat_profiles: native.selectableProfiles
      ? {
          list: (workspaceId) => native.profiles(workspaceId),
          isSavedSubscription: (workspaceId, profileId) =>
            native.isSavedSubscription(workspaceId, profileId),
          turnCapabilities: (workspaceId, profileId, model) =>
            native.turnCapabilities(workspaceId, profileId, model),
          select: (workspaceId, selection, requireCurrent) =>
            native.selectProfile(workspaceId, selection, requireCurrent),
          fallback: () => native.fallbackProfile(),
          welcome: () => native.welcomeProfiles(),
          welcomeSaved: (selection) =>
            native.welcomeSavedSubscriptionChoice(selection),
        }
      : undefined,
    native_chatgpt_oauth: native.chatgptOAuth,
  } satisfies Partial<Parameters<typeof registerIpcHandlers>[0]>;
}
