// GRIDA-SEC-004 / GRIDA-SEC-005 / GRIDA-SEC-008 — role-scoped IPC capabilities.
import { describe, expect, it } from "vitest";
import { IPC_CHANNELS, type IpcChannel } from "../bridge/contract";
import { ipc_admission } from "./ipc-admission";

const allChannels = Object.values(IPC_CHANNELS) as IpcChannel[];
const nativeChat = allChannels.filter((channel) =>
  channel.startsWith("grida:native-chat:")
);
const nativeExternal = allChannels.filter((channel) =>
  channel.startsWith("grida:native-external:")
);
const workbenchPublication: readonly IpcChannel[] = [
  IPC_CHANNELS.WORKSPACE_PUBLISH_EDITOR_SURFACES,
  IPC_CHANNELS.WORKSPACE_PUBLISH_AUTOMATION_SURFACES,
  IPC_CHANNELS.WORKSPACE_RETIRE_VIEW,
];
const documentFiles = [IPC_CHANNELS.DOCUMENT_READ, IPC_CHANNELS.DOCUMENT_WRITE];

describe("ipc_admission", () => {
  it("grants the development model settings window only provider operations at Settings", () => {
    const expected = new Set<IpcChannel>([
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
    for (const channel of allChannels) {
      const settings = {
        role: "model-settings" as const,
        channel,
        pathname: "/desktop/settings",
      };
      expect(ipc_admission.allows(settings)).toBe(expected.has(channel));
      expect(
        ipc_admission.allows({ ...settings, pathname: "/desktop/workspace" })
      ).toBe(false);
      expect(ipc_admission.allows({ ...settings, nestedDeck: true })).toBe(
        false
      );
      expect(
        ipc_admission.allows({ ...settings, selectedDocument: true })
      ).toBe(false);
    }
  });
  it("admits opening native Settings only in the authenticated main role", () => {
    const channel = IPC_CHANNELS.WINDOW_OPEN_SETTINGS;
    for (const pathname of [
      "/desktop/welcome",
      "/desktop/workspace",
      "/desktop/file",
      "/desktop/settings",
    ]) {
      expect(allowedFor("main", pathname)).toContain(channel);
    }
    expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
      channel
    );
    expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
      channel
    );
  });
  it("gives sign-in only browser launch and read-only title-bar state", () => {
    expect(allowedFor("sign-in", "/desktop/auth/sign-in")).toEqual([
      IPC_CHANNELS.ACCOUNT_START_SIGN_IN,
      IPC_CHANNELS.WINDOW_NAVIGATION_STATE,
      IPC_CHANNELS.SHELL_OPEN_EXTERNAL,
    ]);
  });

  it("rejects sign-in capabilities outside the exact sign-in route", () => {
    expect(allowedFor("sign-in", "/desktop/auth/complete")).toEqual([]);
    expect(allowedFor("sign-in", "/desktop/settings")).toEqual([]);
  });

  it("gives onboarding only ChatGPT, workspace setup, and completion", () => {
    expect(allowedFor("onboarding", "/desktop/onboarding")).toEqual([
      IPC_CHANNELS.WINDOW_COMPLETE_ONBOARDING,
      IPC_CHANNELS.ONBOARDING_WORKSPACE_DEFAULT,
      IPC_CHANNELS.ONBOARDING_WORKSPACE_CHOOSE,
      IPC_CHANNELS.CHATGPT_CONNECT,
      IPC_CHANNELS.CHATGPT_CANCEL,
      IPC_CHANNELS.CHATGPT_STATUS,
      IPC_CHANNELS.CHATGPT_SIGN_OUT,
      IPC_CHANNELS.CHATGPT_CONNECTION_STATE,
      IPC_CHANNELS.CHATGPT_CONNECTION_CHANGED,
    ]);
  });

  it("never gives onboarding a generic dialog", () => {
    const allowed = allowedFor("onboarding", "/desktop/onboarding");
    expect(allowed).not.toContain(IPC_CHANNELS.DIALOG_OPEN);
  });

  it("rejects onboarding capabilities outside the exact onboarding route", () => {
    expect(allowedFor("onboarding", "/desktop/welcome")).toEqual([]);
    expect(allowedFor("onboarding", "/desktop/auth/sign-in")).toEqual([]);
  });

  it.each([
    IPC_CHANNELS.PROJECTS,
    IPC_CHANNELS.VIDEO_PROJECTS,
    IPC_CHANNELS.UPDATES_STATUS,
    IPC_CHANNELS.UPDATES_CHANGED,
    IPC_CHANNELS.UPDATES_OPEN,
  ])("admits %s only from Home", (channel) => {
    expect(allowedFor("main", "/desktop/welcome")).toContain(channel);
    expect(allowedFor("main", "/desktop")).toContain(channel);
    expect(allowedFor("main", "/desktop/workspace")).not.toContain(channel);
    expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
      channel
    );
    expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
      channel
    );
  });

  it("admits the Tools route with its separate native media capabilities", () => {
    expect(allowedFor("main", "/desktop/tools")).toEqual(
      allChannels.filter(
        (channel) =>
          !channel.startsWith("grida:browser:") &&
          !channel.startsWith("grida:provider:endpoint:") &&
          !channel.startsWith("grida:hooks:") &&
          !channel.startsWith("grida:chat-image-generation:") &&
          !channel.startsWith("grida:composer-predictions:") &&
          !channel.startsWith("grida:personalization:") &&
          !channel.startsWith("grida:voice:") &&
          !channel.startsWith("grida:updates:") &&
          !channel.startsWith("grida:archives:") &&
          !channel.startsWith("grida:chat-catalog:") &&
          !nativeChat.includes(channel) &&
          !nativeExternal.includes(channel) &&
          channel !== IPC_CHANNELS.WINDOW_OPEN_TOOLS &&
          channel !== IPC_CHANNELS.PROJECTS &&
          channel !== IPC_CHANNELS.VIDEO_PROJECTS &&
          channel !== IPC_CHANNELS.ACCOUNT_OPEN &&
          channel !== IPC_CHANNELS.ACCOUNT_START_SIGN_IN &&
          channel !== IPC_CHANNELS.ACCOUNT_PROFILE &&
          channel !== IPC_CHANNELS.ACCOUNT_BILLING_SUMMARY &&
          channel !== IPC_CHANNELS.CHATGPT_CONNECTION_STATE &&
          channel !== IPC_CHANNELS.CHATGPT_CONNECTION_CHANGED &&
          channel !== IPC_CHANNELS.LIBRARY_PAGE &&
          channel !== IPC_CHANNELS.LIBRARY_ATTACHMENT &&
          channel !== IPC_CHANNELS.LIBRARY_PREVIEW &&
          channel !== IPC_CHANNELS.SERVICE_SET_KEY &&
          channel !== IPC_CHANNELS.SERVICE_DELETE_KEY &&
          channel !== IPC_CHANNELS.SERVICE_ENDPOINT_LOCATION &&
          channel !== IPC_CHANNELS.WORKSPACE_CURRENT &&
          channel !== IPC_CHANNELS.WORKSPACE_SEARCH_PATHS &&
          !workbenchPublication.includes(channel) &&
          !channel.startsWith("grida:welcome:chat-") &&
          !(documentFiles as readonly IpcChannel[]).includes(channel)
      )
    );
  });

  it("opens hosted organization setup only from authenticated Tools", () => {
    const channel = IPC_CHANNELS.ACCOUNT_OPEN_ORGANIZATION_SETUP;
    expect(allowedFor("main", "/desktop/tools")).toContain(channel);
    expect(allowedFor("main", "/desktop/welcome")).not.toContain(channel);
    expect(allowedFor("main", "/desktop/settings")).not.toContain(channel);
    expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
      channel
    );
  });

  it("scopes bundled sidecar secret writes and media generation to their product routes", () => {
    const settings = allowedFor("main", "/desktop/settings");
    const tools = allowedFor("main", "/desktop/tools");
    const workbench = allowedFor("main", "/desktop/workspace");
    expect(settings).toContain(IPC_CHANNELS.SERVICE_SET_KEY);
    expect(settings).toContain(IPC_CHANNELS.SERVICE_DELETE_KEY);
    expect(settings).not.toContain(IPC_CHANNELS.SERVICE_IMAGE_GENERATION);
    expect(tools).toContain(IPC_CHANNELS.SERVICE_IMAGE_GENERATION);
    expect(tools).not.toContain(IPC_CHANNELS.SERVICE_SET_KEY);
    expect(workbench).not.toContain(IPC_CHANNELS.SERVICE_SET_KEY);
    expect(workbench).not.toContain(IPC_CHANNELS.SERVICE_IMAGE_GENERATION);
  });

  it("admits workspace path search only from main composer routes", () => {
    const channel = IPC_CHANNELS.WORKSPACE_SEARCH_PATHS;
    for (const pathname of [
      "/desktop/welcome",
      "/desktop/workspace",
      "/desktop/file",
    ])
      expect(allowedFor("main", pathname)).toContain(channel);
    expect(allowedFor("main", "/desktop/settings")).not.toContain(channel);
    expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
      channel
    );
    expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
      channel
    );
  });

  it("separates Voice settings from composer recording", () => {
    const voice = (pathname: string) =>
      allowedFor("main", pathname).filter((channel) =>
        channel.startsWith("grida:voice:")
      );
    const read = [
      IPC_CHANNELS.VOICE_SETTINGS_GET,
      IPC_CHANNELS.VOICE_SETTINGS_CHANGED,
    ];
    expect(voice("/desktop/settings")).toEqual([
      IPC_CHANNELS.VOICE_SETTINGS_GET,
      IPC_CHANNELS.VOICE_SETTINGS_UPDATE,
      IPC_CHANNELS.VOICE_SETTINGS_CHANGED,
      IPC_CHANNELS.VOICE_KEY_SAVE,
      IPC_CHANNELS.VOICE_KEY_REMOVE,
    ]);
    for (const route of [
      "/desktop/welcome",
      "/desktop/workspace",
      "/desktop/file",
    ]) {
      expect(voice(route)).toEqual([
        ...read,
        IPC_CHANNELS.VOICE_TRANSCRIBE,
        IPC_CHANNELS.VOICE_CANCEL,
      ]);
    }
    expect(voice("/desktop/tools")).toEqual([]);
  });

  it("admits browser control only from the main workspace shell", () => {
    const browser = allChannels.filter(
      (channel) =>
        channel.startsWith("grida:browser:") &&
        channel !== IPC_CHANNELS.BROWSER_CLEAR_BROWSING_DATA &&
        channel !== IPC_CHANNELS.BROWSER_HISTORY_QUERY &&
        channel !== IPC_CHANNELS.BROWSER_HISTORY_REMOVE &&
        channel !== IPC_CHANNELS.BROWSER_CLEAR_HISTORY &&
        channel !== IPC_CHANNELS.BROWSER_CLEAR_CACHE &&
        channel !== IPC_CHANNELS.BROWSER_RESET_PERMISSIONS &&
        channel !== IPC_CHANNELS.BROWSER_DOWNLOAD_PREFERENCES &&
        channel !== IPC_CHANNELS.BROWSER_SET_DOWNLOAD_PROMPT &&
        channel !== IPC_CHANNELS.BROWSER_CHOOSE_DOWNLOAD_DIRECTORY &&
        channel !== IPC_CHANNELS.BROWSER_OPEN_PAGE
    );
    expect(browser.length).toBeGreaterThan(0);
    for (const channel of browser) {
      expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
      for (const route of [
        "/desktop/settings",
        "/desktop/welcome",
        "/desktop/tools",
        "/desktop/file",
        "/desktop/auth/sign-in",
      ]) {
        expect(allowedFor("main", route)).not.toContain(channel);
      }
      expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
        channel
      );
      expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
        channel
      );
    }
  });

  it("admits global browser clearing only from Main workspace or Settings", () => {
    const channel = IPC_CHANNELS.BROWSER_CLEAR_BROWSING_DATA;
    expect(allowedFor("main", "/desktop/settings")).toContain(channel);
    expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
    for (const pathname of [
      "/desktop/welcome",
      "/desktop/file",
      "/desktop/tools",
      "/desktop/settings/other",
    ])
      expect(allowedFor("main", pathname)).not.toContain(channel);
    expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
      channel
    );
    expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
      channel
    );
  });

  it("allows FX preview and file operations only in the main workbench", () => {
    for (const channel of [
      IPC_CHANNELS.BROWSER_PREPARE_FX_FILE,
      IPC_CHANNELS.BROWSER_RESOLVE_FX_PREVIEW,
    ]) {
      expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
      for (const route of [
        "/desktop/file",
        "/desktop/settings",
        "/desktop/tools",
        "/desktop/welcome",
      ])
        expect(allowedFor("main", route)).not.toContain(channel);
      expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
        channel
      );
      expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
        channel
      );
    }
  });

  it("admits document I/O only from the main standalone file route", () => {
    for (const channel of documentFiles) {
      expect(allowedFor("main", "/desktop/file")).toContain(channel);
      for (const route of [
        "/desktop/file/other",
        "/desktop/workspace",
        "/desktop/welcome",
      ]) {
        expect(allowedFor("main", route)).not.toContain(channel);
      }
      expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
        channel
      );
    }
  });

  it("keeps archived-chat metadata and mutations in Settings", () => {
    for (const channel of [
      IPC_CHANNELS.ARCHIVES_LIST,
      IPC_CHANNELS.ARCHIVES_UNARCHIVE,
      IPC_CHANNELS.ARCHIVES_DELETE,
      IPC_CHANNELS.ARCHIVES_OPEN_RESTORED,
    ]) {
      expect(allowedFor("main", "/desktop/settings")).toContain(channel);
      for (const route of [
        "/desktop/workspace",
        "/desktop/tools",
        "/desktop/welcome",
        "/desktop/file",
      ]) {
        expect(allowedFor("main", route)).not.toContain(channel);
      }
    }
    expect(allowedFor("main", "/desktop/settings")).toContain(
      IPC_CHANNELS.CHAT_CATALOG_OBSERVE
    );
    expect(allowedFor("main", "/desktop/settings")).not.toContain(
      IPC_CHANNELS.CHAT_CATALOG_LIST
    );
  });

  it("keeps workspace archive undo in the workbench", () => {
    const channel = IPC_CHANNELS.NATIVE_CHAT_UNDO_ARCHIVE;
    expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
    for (const route of [
      "/desktop/settings",
      "/desktop/file",
      "/desktop/welcome",
    ])
      expect(allowedFor("main", route)).not.toContain(channel);
  });

  it("admits subscription feature discovery only for ordinary workspace chat", () => {
    const channel = IPC_CHANNELS.NATIVE_CHAT_TURN_CAPABILITIES;
    expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
    for (const route of [
      "/desktop/welcome",
      "/desktop/settings",
      "/desktop/file",
    ])
      expect(allowedFor("main", route)).not.toContain(channel);
    expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
      channel
    );
  });

  it("admits exact selected-file SVG chat without project settings or presentation", () => {
    const document = allowedFor("main", "/desktop/file", true);
    expect(document).toEqual(
      expect.arrayContaining([
        IPC_CHANNELS.NATIVE_CHAT_STATUS,
        IPC_CHANNELS.NATIVE_CHAT_SUBMIT,
        IPC_CHANNELS.NATIVE_CHAT_PUBLISH_EDITOR_SURFACES,
        IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_TEXT_RESULT,
        IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_SELECTION_RESULT,
      ])
    );
    for (const channel of [
      IPC_CHANNELS.NATIVE_CHAT_EDITOR_SURFACE_OPEN,
      IPC_CHANNELS.NATIVE_CHAT_SELECT_PROFILE,
      ...nativeExternal,
    ])
      expect(document).not.toContain(channel);
  });

  it("admits native chat on the exact workspace or a producer-checked root deck", () => {
    expect(
      allowedFor("main", "/desktop/workspace").filter((channel) =>
        nativeChat.includes(channel)
      )
    ).toEqual(nativeChat);
    const deck = allowedFor("main", "/desktop/file");
    expect(deck).toContain(IPC_CHANNELS.NATIVE_CHAT_STATUS);
    expect(deck).toContain(IPC_CHANNELS.NATIVE_CHAT_TRANSCRIPT_OUTLINE);
    expect(deck).not.toContain(IPC_CHANNELS.NATIVE_CHAT_START_WORKSPACE);
    expect(deck).toContain(IPC_CHANNELS.NATIVE_CHAT_SUBMIT);
    for (const channel of [
      IPC_CHANNELS.NATIVE_CHAT_PUBLISH_EDITOR_SURFACES,
      IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_TEXT,
      IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_TEXT_RESULT,
      IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_SELECTION,
      IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_SELECTION_RESULT,
    ])
      expect(deck).toContain(channel);
    for (const channel of [
      IPC_CHANNELS.NATIVE_CHAT_EDITOR_SURFACE_OPEN,
      ...nativeExternal,
    ]) {
      expect(deck).not.toContain(channel);
    }
    for (const route of [
      "/desktop",
      "/desktop/settings",
      "/desktop/file/extra",
      "/desktop/workspace/extra",
    ]) {
      expect(
        allowedFor("main", route).some((channel) =>
          nativeChat.includes(channel)
        )
      ).toBe(false);
    }
  });

  it("allows querying skills only from the Home and workspace composers", () => {
    const channel = IPC_CHANNELS.NATIVE_CHAT_SKILLS;
    expect(allowedFor("main", "/desktop/welcome")).toContain(channel);
    expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
    expect(allowedFor("main", "/desktop/file")).not.toContain(channel);
    expect(allowedFor("main", "/desktop/settings")).not.toContain(channel);
    expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
      channel
    );
  });

  it("admits requested Library selection only in the main workspace", () => {
    for (const channel of [
      IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_LIBRARY_SELECTION,
      IPC_CHANNELS.NATIVE_CHAT_SUBMIT_LIBRARY_SELECTION,
      IPC_CHANNELS.NATIVE_CHAT_LIBRARY_SELECTIONS,
      IPC_CHANNELS.NATIVE_CHAT_ANSWER_LIBRARY_SELECTION,
    ]) {
      expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
      expect(allowedFor("main", "/desktop/file")).not.toContain(channel);
      expect(allowedFor("main", "/desktop/workspace/extra")).not.toContain(
        channel
      );
      expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
        channel
      );
    }
  });

  it.each([
    IPC_CHANNELS.WELCOME_CHAT_PROFILES,
    IPC_CHANNELS.WELCOME_CHAT_TURN_CAPABILITIES,
    IPC_CHANNELS.WELCOME_CHAT_PREPARE_FULL_ACCESS,
    IPC_CHANNELS.WELCOME_CHAT_PREPARE_AUTOMATIC_REVIEW,
    IPC_CHANNELS.WELCOME_CHAT_ANSWER_FULL_ACCESS,
    IPC_CHANNELS.WELCOME_CHAT_START_FULL_ACCESS,
  ])("admits %s only on the exact Welcome route", (channel) => {
    expect(allowedFor("main", "/desktop/welcome")).toContain(channel);
    for (const route of [
      "/desktop/welcome/extra",
      "/desktop/workspace",
      "/desktop/file",
      "/desktop/tools",
      "/desktop/settings",
    ])
      expect(allowedFor("main", route)).not.toContain(channel);
    expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
      channel
    );
    expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
      channel
    );
    expect(
      allowedFor("main", "/desktop/welcome").filter((allowed) =>
        nativeChat.includes(allowed)
      )
    ).toEqual([
      IPC_CHANNELS.NATIVE_CHAT_SKILLS,
      IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_AUTOMATIC_REVIEW,
    ]);
  });

  it("admits notification focus consumption only in the main workspace", () => {
    const channel = IPC_CHANNELS.NATIVE_CHAT_TAKE_NOTIFICATION_FOCUS;
    expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
    expect(allowedFor("main", "/desktop/file")).not.toContain(channel);
    expect(allowedFor("main", "/desktop/settings")).not.toContain(channel);
    expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
      channel
    );
    expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
      channel
    );
  });

  it.each([
    IPC_CHANNELS.NATIVE_CHAT_RETAINED_TRANSCRIPT_PAGE,
    IPC_CHANNELS.NATIVE_CHAT_RETAINED_TRANSCRIPT_OUTLINE,
    IPC_CHANNELS.NATIVE_CHAT_RESOLVE_REFERENCE,
    IPC_CHANNELS.NATIVE_CHAT_OPEN_REFERENCE,
    IPC_CHANNELS.NATIVE_CHAT_OPEN_WINDOW,
    IPC_CHANNELS.NATIVE_CHAT_WINDOW_STATE,
    IPC_CHANNELS.NATIVE_CHAT_DRAFT_WINDOW_STATUS,
    IPC_CHANNELS.NATIVE_CHAT_RETURN_TO_MAIN_WINDOW,
  ])("admits %s only in the authenticated workspace", (channel) => {
    expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
    for (const route of [
      "/desktop/welcome",
      "/desktop/workspace/extra",
      "/desktop/file",
      "/desktop/tools",
      "/desktop/settings",
    ])
      expect(allowedFor("main", route)).not.toContain(channel);
    expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
      channel
    );
    expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
      channel
    );
  });

  it("admits saved chat discovery only in Home and the main workbench", () => {
    const list = IPC_CHANNELS.CHAT_CATALOG_LIST;
    expect(allowedFor("main", "/desktop/welcome")).toContain(list);
    expect(allowedFor("main", "/desktop/workspace")).toContain(list);
    for (const path of [
      "/desktop/file",
      "/desktop/tools",
      "/desktop/settings",
      "/desktop/workspace/extra",
    ])
      expect(allowedFor("main", path)).not.toContain(list);
    expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(list);
    expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(list);
  });

  it("admits nested deck text edits within the file chat scope", () => {
    const deck = allChannels.filter((channel) =>
      ipc_admission.allows({
        role: "main",
        pathname: "/desktop/file",
        channel,
        nestedDeck: true,
      })
    );
    expect(deck).toEqual(
      expect.arrayContaining([
        IPC_CHANNELS.NATIVE_CHAT_STATUS,
        IPC_CHANNELS.NATIVE_CHAT_LIST,
        IPC_CHANNELS.NATIVE_CHAT_SUBMIT,
        IPC_CHANNELS.NATIVE_CHAT_PUBLISH_EDITOR_SURFACES,
        IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_TEXT_RESULT,
        IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_SELECTION_RESULT,
      ])
    );
    for (const channel of [
      IPC_CHANNELS.NATIVE_CHAT_SELECT_PROFILE,
      IPC_CHANNELS.NATIVE_CHAT_EDITOR_SURFACE_OPEN,
      ...nativeExternal,
    ])
      expect(deck).not.toContain(channel);
  });

  it("admits external agents only on the exact main workspace route", () => {
    expect(nativeExternal).toEqual([
      IPC_CHANNELS.NATIVE_EXTERNAL_STATUS,
      IPC_CHANNELS.NATIVE_EXTERNAL_START,
      IPC_CHANNELS.NATIVE_EXTERNAL_STOP,
    ]);
    for (const channel of nativeExternal) {
      expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
      expect(allowedFor("main", "/desktop/workspace/extra")).not.toContain(
        channel
      );
      expect(allowedFor("main", "/desktop/settings")).not.toContain(channel);
      expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
        channel
      );
    }
  });

  it("admits independent workbench publication only from the main workspace route", () => {
    for (const channel of workbenchPublication) {
      expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
      for (const route of [
        "/desktop/file",
        "/desktop/settings",
        "/desktop/workspace/extra",
      ]) {
        expect(allowedFor("main", route)).not.toContain(channel);
      }
      expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
        channel
      );
    }
  });

  it("keeps durable media capabilities exclusive to the exact Tools route", () => {
    const mediaChannels = [
      IPC_CHANNELS.MEDIA_LIST,
      IPC_CHANNELS.MEDIA_READ,
      IPC_CHANNELS.MEDIA_SAVE_COPY,
      IPC_CHANNELS.MEDIA_REVEAL,
      IPC_CHANNELS.MEDIA_OPEN_FOLDER,
    ];
    for (const pathname of [
      "/desktop/settings",
      "/desktop/welcome",
      "/desktop/workspace",
      "/desktop/file",
      "/desktop/tools/history",
      "/desktop/onboarding",
      "/desktop/auth/sign-in",
    ]) {
      const allowed = allowedFor("main", pathname);
      for (const channel of mediaChannels) {
        expect(allowed).not.toContain(channel);
      }
    }
  });

  it.each([
    IPC_CHANNELS.NATIVE_CHAT_READ_GENERATED_IMAGE,
    IPC_CHANNELS.NATIVE_CHAT_COLLECT_FX_RESULT,
    IPC_CHANNELS.NATIVE_CHAT_OPEN_FX_RESULT,
    IPC_CHANNELS.NATIVE_CHAT_READ_GENERATED_VIDEO,
  ])("limits %s to attached chat surfaces", (channel) => {
    expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
    expect(allowedFor("main", "/desktop/file")).toContain(channel);
    for (const pathname of [
      "/desktop/tools",
      "/desktop/settings",
      "/desktop/welcome",
    ])
      expect(allowedFor("main", pathname)).not.toContain(channel);
  });

  it("rejects auth-control and onboarding paths even before main observes navigation", () => {
    expect(allowedFor("main", "/desktop/auth/sign-in")).toEqual([]);
    expect(allowedFor("main", "/desktop/auth/complete")).toEqual([]);
    expect(allowedFor("main", "/desktop/auth/future")).toEqual([]);
    expect(allowedFor("main", "/desktop/onboarding")).toEqual([]);
  });

  it("keeps recent file metadata within the authenticated main role", () => {
    const recent = [
      IPC_CHANNELS.RECENT_LIST,
      IPC_CHANNELS.RECENT_TOUCH,
      IPC_CHANNELS.RECENT_PIN,
      IPC_CHANNELS.RECENT_FORGET,
    ];
    for (const channel of recent) {
      expect(allowedFor("main", "/desktop/welcome")).toContain(channel);
      expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
        channel
      );
      expect(allowedFor("onboarding", "/desktop/onboarding")).not.toContain(
        channel
      );
    }
  });
});

function allowedFor(
  role: Parameters<typeof ipc_admission.allows>[0]["role"],
  pathname: string,
  selectedDocument = false
): IpcChannel[] {
  return allChannels.filter((channel) =>
    ipc_admission.allows({ role, channel, pathname, selectedDocument })
  );
}

it("admits history metadata operations only from current Main workspace and Settings routes", () => {
  for (const channel of [
    IPC_CHANNELS.BROWSER_HISTORY_QUERY,
    IPC_CHANNELS.BROWSER_HISTORY_REMOVE,
  ]) {
    expect(allowedFor("main", "/desktop/workspace")).toContain(channel);
    expect(allowedFor("main", "/desktop/settings")).toContain(channel);
    for (const pathname of [
      "/desktop/tools",
      "/desktop/welcome",
      "/desktop/file",
      "/desktop/settings/other",
    ])
      expect(allowedFor("main", pathname)).not.toContain(channel);
    expect(allowedFor("sign-in", "/desktop/auth/sign-in")).not.toContain(
      channel
    );
  }
});

it("keeps standalone Voice roles separate and closed to every other channel", () => {
  const composer = "/desktop/workspace";
  const settings = "/desktop/settings";
  for (const role of ["voice-composer", "voice-settings"] as const) {
    const chat = role === "voice-composer";
    const path = chat ? composer : settings;
    const admitted = (
      pathname: string,
      selectedDocument = false,
      nestedDeck = false
    ) =>
      allChannels
        .filter((channel) =>
          ipc_admission.allows({
            role,
            channel,
            pathname,
            selectedDocument,
            nestedDeck,
          })
        )
        .sort();
    const specific = chat
      ? [
          IPC_CHANNELS.VOICE_TRANSCRIBE,
          IPC_CHANNELS.VOICE_CANCEL,
          IPC_CHANNELS.WINDOW_OPEN_SETTINGS,
        ]
      : [
          IPC_CHANNELS.VOICE_SETTINGS_UPDATE,
          IPC_CHANNELS.VOICE_KEY_SAVE,
          IPC_CHANNELS.VOICE_KEY_REMOVE,
        ];
    expect(admitted(path)).toEqual(
      [
        IPC_CHANNELS.VOICE_SETTINGS_GET,
        IPC_CHANNELS.VOICE_SETTINGS_CHANGED,
        ...specific,
      ].sort()
    );
    expect(admitted(chat ? settings : composer)).toEqual([]);
    expect(admitted(path, true)).toEqual([]);
    expect(admitted(path, false, true)).toEqual([]);
  }
});

it("limits standalone Personalization to the live Settings document and preference channels", () => {
  const allowed = (
    pathname: string,
    selectedDocument = false,
    nestedDeck = false
  ) =>
    allChannels
      .filter((channel) =>
        ipc_admission.allows({
          role: "follow-up-settings",
          pathname,
          selectedDocument,
          nestedDeck,
          channel,
        })
      )
      .sort();
  expect(allowed("/desktop/settings")).toEqual(
    [
      IPC_CHANNELS.PERSONALIZATION_GET,
      IPC_CHANNELS.PERSONALIZATION_SET,
      IPC_CHANNELS.PERSONALIZATION_CHANGED,
    ].sort()
  );
  expect(allowed("/desktop/workspace")).toEqual([]);
  expect(allowed("/desktop/settings", true)).toEqual([]);
  expect(allowed("/desktop/settings", false, true)).toEqual([]);
});
