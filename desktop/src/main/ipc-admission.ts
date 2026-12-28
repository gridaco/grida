// GRIDA-SEC-004 / GRIDA-SEC-005 / GRIDA-SEC-008 — native role-scoped IPC capability policy.
import {
  IPC_CHANNELS,
  isDesktopHomePath,
  type IpcChannel,
} from "../bridge/contract";

export type DesktopIpcRole =
  | "sign-in"
  | "onboarding"
  | "main"
  | "voice-composer"
  | "voice-settings"
  | "model-settings"
  | "follow-up-settings";

const MODEL_SETTINGS_CHANNELS = new Set<IpcChannel>([
  IPC_CHANNELS.SERVICE_HANDSHAKE,
  IPC_CHANNELS.SERVICE_HAS_KEY,
  IPC_CHANNELS.SERVICE_SET_KEY,
  IPC_CHANNELS.SERVICE_DELETE_KEY,
  IPC_CHANNELS.SERVICE_LIST_ENDPOINTS,
  IPC_CHANNELS.SERVICE_ENDPOINT_LOCATION,
  IPC_CHANNELS.PROVIDER_ENDPOINT_SET,
  IPC_CHANNELS.PROVIDER_ENDPOINT_DELETE,
  IPC_CHANNELS.PROVIDER_ENDPOINT_PROBE,
  IPC_CHANNELS.PROVIDER_ENDPOINT_AUTHORIZATION,
  IPC_CHANNELS.PROVIDER_ENDPOINT_UPDATE_MODELS,
  IPC_CHANNELS.CHATGPT_CONNECT,
  IPC_CHANNELS.CHATGPT_CANCEL,
  IPC_CHANNELS.CHATGPT_STATUS,
  IPC_CHANNELS.CHATGPT_SIGN_OUT,
  IPC_CHANNELS.CHATGPT_CONNECTION_STATE,
  IPC_CHANNELS.CHATGPT_CONNECTION_CHANGED,
]);

const SIGN_IN_CHANNELS = new Set<IpcChannel>([
  // The contained sign-in page asks the fixed same-origin start route for its
  // browser URL, then needs exactly one native capability to open that URL.
  IPC_CHANNELS.SHELL_OPEN_EXTERNAL,
  IPC_CHANNELS.ACCOUNT_START_SIGN_IN,
  // The shared compact title bar reads history once. It does not need mutation.
  IPC_CHANNELS.WINDOW_NAVIGATION_STATE,
]);

const ONBOARDING_CHANNELS = new Set<IpcChannel>([
  // ChatGPT subscription setup is an optional onboarding step.
  IPC_CHANNELS.CHATGPT_CONNECT,
  IPC_CHANNELS.CHATGPT_CANCEL,
  IPC_CHANNELS.CHATGPT_STATUS,
  IPC_CHANNELS.CHATGPT_SIGN_OUT,
  IPC_CHANNELS.CHATGPT_CONNECTION_STATE,
  IPC_CHANNELS.CHATGPT_CONNECTION_CHANGED,
  // Purpose-scoped main-owned workspace setup.
  IPC_CHANNELS.ONBOARDING_WORKSPACE_DEFAULT,
  IPC_CHANNELS.ONBOARDING_WORKSPACE_CHOOSE,
  // This is the sole role-changing capability exposed during onboarding.
  IPC_CHANNELS.WINDOW_COMPLETE_ONBOARDING,
]);

const TOOLS_ONLY_CHANNELS = new Set<IpcChannel>([
  IPC_CHANNELS.MEDIA_LIST,
  IPC_CHANNELS.MEDIA_READ,
  IPC_CHANNELS.MEDIA_SAVE_COPY,
  IPC_CHANNELS.MEDIA_REVEAL,
  IPC_CHANNELS.MEDIA_OPEN_FOLDER,
]);

const PROJECT_CONFIGURATION_CHANNELS = new Set<IpcChannel>([
  IPC_CHANNELS.NATIVE_CHAT_SELECT_PROFILE,
  IPC_CHANNELS.NATIVE_CHAT_HOOKS,
  IPC_CHANNELS.NATIVE_CHAT_IMPORT_HOOK,
  IPC_CHANNELS.NATIVE_CHAT_REMOVE_HOOK,
]);

const WORKBENCH_LIBRARY_CHANNELS = new Set<IpcChannel>([
  IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_LIBRARY_SELECTION,
  IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_LIBRARY_REFERENCES,
  IPC_CHANNELS.NATIVE_CHAT_SUBMIT_LIBRARY_SELECTION,
  IPC_CHANNELS.NATIVE_CHAT_LIBRARY_SELECTIONS,
  IPC_CHANNELS.NATIVE_CHAT_ANSWER_LIBRARY_SELECTION,
]);

/**
 * Closed IPC allowlist for non-main entry roles.
 *
 * Main owns the complete Desktop bridge. Sign-in and onboarding receive only
 * the channels their current contained surface invokes; booting, transitions,
 * stale auxiliaries, and signed-out former Settings windows resolve to no role
 * in {@link DesktopEntryWindow.ipcRoleFor} and never reach this policy.
 */
export namespace ipc_admission {
  export function isVoiceComposer(pathname: string | null): boolean {
    return (
      pathname === "/desktop/welcome" ||
      pathname === "/desktop/workspace" ||
      pathname === "/desktop/file"
    );
  }

  export function allows({
    role,
    channel,
    pathname,
    selectedDocument = false,
    nestedDeck = false,
  }: {
    role: DesktopIpcRole;
    channel: IpcChannel;
    pathname: string;
    selectedDocument?: boolean;
    nestedDeck?: boolean;
  }): boolean {
    switch (role) {
      // Standalone chat and its settings sections have no general Desktop authority.
      case "model-settings":
        return (
          !nestedDeck &&
          !selectedDocument &&
          pathname === "/desktop/settings" &&
          MODEL_SETTINGS_CHANNELS.has(channel)
        );
      case "follow-up-settings":
        return (
          !nestedDeck &&
          !selectedDocument &&
          pathname === "/desktop/settings" &&
          (channel === IPC_CHANNELS.PERSONALIZATION_GET ||
            channel === IPC_CHANNELS.PERSONALIZATION_SET ||
            channel === IPC_CHANNELS.PERSONALIZATION_CHANGED)
        );
      case "voice-composer":
      case "voice-settings": {
        const composer = role === "voice-composer";
        if (
          nestedDeck ||
          selectedDocument ||
          pathname !== (composer ? "/desktop/workspace" : "/desktop/settings")
        )
          return false;
        if (
          channel === IPC_CHANNELS.VOICE_SETTINGS_GET ||
          channel === IPC_CHANNELS.VOICE_SETTINGS_CHANGED
        )
          return true;
        return composer
          ? channel === IPC_CHANNELS.VOICE_TRANSCRIBE ||
              channel === IPC_CHANNELS.VOICE_CANCEL ||
              channel === IPC_CHANNELS.WINDOW_OPEN_SETTINGS
          : channel === IPC_CHANNELS.VOICE_SETTINGS_UPDATE ||
              channel === IPC_CHANNELS.VOICE_KEY_SAVE ||
              channel === IPC_CHANNELS.VOICE_KEY_REMOVE;
      }
      case "main":
        if (channel === IPC_CHANNELS.ACCOUNT_START_SIGN_IN) return false;
        if (
          channel === IPC_CHANNELS.CHATGPT_CONNECTION_STATE ||
          channel === IPC_CHANNELS.CHATGPT_CONNECTION_CHANGED
        )
          return (
            isDesktopHomePath(pathname) ||
            pathname === "/desktop/settings" ||
            pathname === "/desktop/workspace" ||
            pathname === "/desktop/file"
          );
        if (channel === IPC_CHANNELS.ACCOUNT_OPEN)
          return (
            pathname === "/desktop/welcome" || pathname === "/desktop/settings"
          );
        if (channel === IPC_CHANNELS.ACCOUNT_OPEN_ORGANIZATION_SETUP)
          return pathname === "/desktop/tools";
        if (channel === IPC_CHANNELS.ACCOUNT_PROFILE)
          return (
            pathname === "/desktop/welcome" || pathname === "/desktop/settings"
          );
        if (channel === IPC_CHANNELS.ACCOUNT_BILLING_SUMMARY)
          return pathname === "/desktop/settings";
        if (
          channel === IPC_CHANNELS.LIBRARY_PAGE ||
          channel === IPC_CHANNELS.LIBRARY_ATTACHMENT ||
          channel === IPC_CHANNELS.LIBRARY_PREVIEW
        ) {
          return (
            pathname === "/desktop/welcome" ||
            pathname === "/desktop/workspace" ||
            pathname === "/desktop/file"
          );
        }
        if (channel === IPC_CHANNELS.WINDOW_OPEN_TOOLS)
          return pathname === "/desktop/welcome";
        if (
          channel === IPC_CHANNELS.UPDATES_STATUS ||
          channel === IPC_CHANNELS.UPDATES_CHANGED ||
          channel === IPC_CHANNELS.UPDATES_OPEN ||
          channel === IPC_CHANNELS.PROJECTS ||
          channel === IPC_CHANNELS.VIDEO_PROJECTS
        )
          return isDesktopHomePath(pathname);
        if (
          channel === IPC_CHANNELS.VOICE_TRANSCRIBE ||
          channel === IPC_CHANNELS.VOICE_CANCEL
        )
          return isVoiceComposer(pathname);
        if (
          channel === IPC_CHANNELS.VOICE_SETTINGS_GET ||
          channel === IPC_CHANNELS.VOICE_SETTINGS_CHANGED
        )
          return pathname === "/desktop/settings" || isVoiceComposer(pathname);
        if (channel.startsWith("grida:voice:"))
          return pathname === "/desktop/settings";
        if (channel === IPC_CHANNELS.NATIVE_CHAT_SKILLS)
          return (
            pathname === "/desktop/welcome" || pathname === "/desktop/workspace"
          );
        if (channel === IPC_CHANNELS.WORKSPACE_CURRENT)
          return pathname === "/desktop/workspace";
        if (channel === IPC_CHANNELS.WORKSPACE_SEARCH_PATHS)
          return (
            pathname === "/desktop/welcome" ||
            pathname === "/desktop/workspace" ||
            pathname === "/desktop/file"
          );
        if (
          channel === IPC_CHANNELS.NATIVE_CHAT_TURN_CAPABILITIES ||
          channel === IPC_CHANNELS.NATIVE_CHAT_RETAINED_TRANSCRIPT_PAGE ||
          channel === IPC_CHANNELS.NATIVE_CHAT_RETAINED_TRANSCRIPT_OUTLINE ||
          channel === IPC_CHANNELS.NATIVE_CHAT_RESOLVE_REFERENCE ||
          channel === IPC_CHANNELS.NATIVE_CHAT_OPEN_REFERENCE ||
          channel === IPC_CHANNELS.NATIVE_CHAT_OPEN_WINDOW ||
          channel === IPC_CHANNELS.NATIVE_CHAT_DRAFT_WINDOW_STATUS ||
          channel === IPC_CHANNELS.NATIVE_CHAT_WINDOW_STATE ||
          channel === IPC_CHANNELS.NATIVE_CHAT_RETURN_TO_MAIN_WINDOW
        )
          return (
            pathname === "/desktop/workspace" &&
            !nestedDeck &&
            !selectedDocument
          );
        if (
          channel === IPC_CHANNELS.CHAT_IMAGE_GENERATION_GET ||
          channel === IPC_CHANNELS.CHAT_IMAGE_GENERATION_SET ||
          channel === IPC_CHANNELS.COMPOSER_PREDICTIONS_SET ||
          channel === IPC_CHANNELS.PERSONALIZATION_SET
        )
          return pathname === "/desktop/settings";
        if (
          channel === IPC_CHANNELS.PERSONALIZATION_GET ||
          channel === IPC_CHANNELS.PERSONALIZATION_CHANGED ||
          channel === IPC_CHANNELS.COMPOSER_PREDICTIONS_GET ||
          channel === IPC_CHANNELS.COMPOSER_PREDICTIONS_CHANGED
        )
          return (
            pathname === "/desktop/settings" ||
            pathname === "/desktop/workspace" ||
            pathname === "/desktop/file"
          );
        if (channel === IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_AUTOMATIC_REVIEW)
          return (
            pathname === "/desktop/welcome" || pathname === "/desktop/workspace"
          );
        if (channel === IPC_CHANNELS.CHAT_CATALOG_READ)
          return pathname === "/desktop/workspace";
        if (channel === IPC_CHANNELS.NATIVE_CHAT_RENAME_SAVED)
          return pathname === "/desktop/workspace";
        if (
          channel === IPC_CHANNELS.CHAT_CATALOG_OBSERVE ||
          channel === IPC_CHANNELS.CHAT_CATALOG_UNOBSERVE ||
          channel === IPC_CHANNELS.CHAT_CATALOG_CHANGED
        )
          return (
            pathname === "/desktop/welcome" ||
            pathname === "/desktop/workspace" ||
            pathname === "/desktop/settings"
          );
        if (channel === IPC_CHANNELS.CHAT_CATALOG_LIST)
          return (
            pathname === "/desktop/welcome" || pathname === "/desktop/workspace"
          );
        // GRIDA-SEC-016 — confirmed app-wide clearing grants no page lease.
        if (
          channel === IPC_CHANNELS.BROWSER_CLEAR_BROWSING_DATA ||
          channel === IPC_CHANNELS.BROWSER_HISTORY_QUERY ||
          channel === IPC_CHANNELS.BROWSER_HISTORY_REMOVE ||
          channel === IPC_CHANNELS.BROWSER_CLEAR_HISTORY ||
          channel === IPC_CHANNELS.BROWSER_CLEAR_CACHE ||
          channel === IPC_CHANNELS.BROWSER_RESET_PERMISSIONS ||
          channel === IPC_CHANNELS.BROWSER_DOWNLOAD_PREFERENCES ||
          channel === IPC_CHANNELS.BROWSER_SET_DOWNLOAD_PROMPT ||
          channel === IPC_CHANNELS.BROWSER_CHOOSE_DOWNLOAD_DIRECTORY ||
          channel === IPC_CHANNELS.BROWSER_OPEN_PAGE
        )
          return (
            pathname === "/desktop/settings" ||
            pathname === "/desktop/workspace"
          );
        // GRIDA-SEC-016 — browser controls belong only to the workspace shell.
        if (channel.startsWith("grida:browser:"))
          return pathname === "/desktop/workspace";
        if (channel.startsWith("grida:provider:endpoint:"))
          return pathname === "/desktop/settings";
        if (
          channel === IPC_CHANNELS.ARCHIVES_LIST ||
          channel === IPC_CHANNELS.ARCHIVES_UNARCHIVE ||
          channel === IPC_CHANNELS.ARCHIVES_DELETE ||
          channel === IPC_CHANNELS.ARCHIVES_OPEN_RESTORED
        ) {
          return pathname === "/desktop/settings";
        }
        if (channel.startsWith("grida:hooks:"))
          return pathname === "/desktop/settings";
        // A renderer may commit a contained auth/onboarding navigation before
        // Electron's navigation observer runs. Path admission closes that gap
        // without letting URL state grant a role.
        if (
          pathname === "/desktop/onboarding" ||
          pathname === "/desktop/auth" ||
          pathname.startsWith("/desktop/auth/")
        ) {
          return false;
        }
        if (channel.startsWith("grida:service:")) {
          switch (channel) {
            case IPC_CHANNELS.SERVICE_HANDSHAKE:
              return true;
            case IPC_CHANNELS.SERVICE_SET_KEY:
            case IPC_CHANNELS.SERVICE_DELETE_KEY:
            case IPC_CHANNELS.SERVICE_ENDPOINT_LOCATION:
              return pathname === "/desktop/settings";
            case IPC_CHANNELS.SERVICE_HAS_KEY:
            case IPC_CHANNELS.SERVICE_GATEWAY_MODELS:
            case IPC_CHANNELS.SERVICE_VISUAL_MODELS:
            case IPC_CHANNELS.SERVICE_LIST_ENDPOINTS:
              return (
                pathname === "/desktop/settings" ||
                pathname === "/desktop/tools"
              );
            case IPC_CHANNELS.SERVICE_IMAGE_GENERATION:
            case IPC_CHANNELS.SERVICE_GENERATE_VIDEO:
            case IPC_CHANNELS.SERVICE_GENERATE_3D:
            case IPC_CHANNELS.SERVICE_CHECK_RIG:
            case IPC_CHANNELS.SERVICE_GENERATE_RIG:
            case IPC_CHANNELS.SERVICE_GENERATE_MODEL:
            case IPC_CHANNELS.SERVICE_GENERATE_MUSIC:
            case IPC_CHANNELS.SERVICE_GENERATE_SOUND:
            case IPC_CHANNELS.SERVICE_LIST_VOICES:
            case IPC_CHANNELS.SERVICE_GENERATE_SPEECH:
              return pathname === "/desktop/tools";
            default:
              return false;
          }
        }
        if (TOOLS_ONLY_CHANNELS.has(channel)) {
          return pathname === "/desktop/tools";
        }
        if (
          WORKBENCH_LIBRARY_CHANNELS.has(channel) ||
          channel === IPC_CHANNELS.NATIVE_CHAT_START_WORKSPACE ||
          channel === IPC_CHANNELS.NATIVE_CHAT_UNDO_ARCHIVE ||
          channel === IPC_CHANNELS.NATIVE_CHAT_TAKE_NOTIFICATION_FOCUS
        ) {
          return pathname === "/desktop/workspace";
        }
        // Welcome can list connections and prepare one new chat, but receives
        // no workspace attachment or input capability.
        if (
          channel === IPC_CHANNELS.WELCOME_CHAT_PROFILES ||
          channel === IPC_CHANNELS.WELCOME_CHAT_TURN_CAPABILITIES ||
          channel === IPC_CHANNELS.WELCOME_CHAT_PREPARE_FULL_ACCESS ||
          channel === IPC_CHANNELS.WELCOME_CHAT_PREPARE_AUTOMATIC_REVIEW ||
          channel === IPC_CHANNELS.WELCOME_CHAT_ANSWER_FULL_ACCESS ||
          channel === IPC_CHANNELS.WELCOME_CHAT_START_FULL_ACCESS
        ) {
          return pathname === "/desktop/welcome";
        }
        if (
          channel === IPC_CHANNELS.DOCUMENT_READ ||
          channel === IPC_CHANNELS.DOCUMENT_WRITE
        ) {
          return pathname === "/desktop/file";
        }
        if (channel.startsWith("grida:native-chat:")) {
          return (
            pathname === "/desktop/workspace" ||
            (pathname === "/desktop/file" &&
              channel !== IPC_CHANNELS.NATIVE_CHAT_EDITOR_SURFACE_OPEN &&
              (!(selectedDocument || nestedDeck) ||
                !PROJECT_CONFIGURATION_CHANNELS.has(channel)))
          );
        }
        if (
          channel.startsWith("grida:native-external:") ||
          channel === IPC_CHANNELS.WORKSPACE_PUBLISH_EDITOR_SURFACES ||
          channel === IPC_CHANNELS.WORKSPACE_PUBLISH_AUTOMATION_SURFACES ||
          channel === IPC_CHANNELS.WORKSPACE_RETIRE_VIEW
        ) {
          return pathname === "/desktop/workspace";
        }
        return true;
      case "sign-in":
        return (
          pathname === "/desktop/auth/sign-in" && SIGN_IN_CHANNELS.has(channel)
        );
      case "onboarding":
        return (
          pathname === "/desktop/onboarding" && ONBOARDING_CHANNELS.has(channel)
        );
    }
  }
}
