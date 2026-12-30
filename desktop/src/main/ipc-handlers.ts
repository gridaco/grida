// GRIDA-SEC-008 — ChatGPT operations are registered through guarded IPC only.
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  shell,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DesktopBrowserHost } from "./browser-host";
import { DesktopBrowserTools } from "./desktop-browser-tools";
import { FxExtension } from "./fx-extension";
import { WebPreviewService } from "./web-preview";
import { WebPreviewProviders } from "./web-preview-providers";
import type { BrowserHistory } from "./browser-history";
import type { BrowserDownloads } from "./browser-downloads";
import type { RecentStore } from "@grida/daemon/server";
import {
  IPC_CHANNELS,
  isDesktopHomePath,
  type ConfirmOptions,
  type DesktopSettingsSection,
  type IpcChannel,
  type NavigationState,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from "../bridge/contract";
import {
  isVideoProjectsPage,
  isVideoWorkspaceUrl,
} from "../bridge/video-comment";
import {
  localOpenFailureMessage,
  type LocalOpenOutcome,
} from "../bridge/local-open";
import {
  isDesktopChatImageGenerationPreference,
  isDesktopVoiceReady,
  type ChatGptSubscriptionChange,
  type DesktopChatImageGenerationSettings,
  type DesktopImageGenerationProvider,
  type DesktopProjectOpenResult,
  type DesktopVoiceSettings,
  type NativeChatSkill,
} from "@grida/desktop-bridge";
import { isSafeExternalUrl } from "../window";
import { servicesSidecarClient } from "./services-sidecar-client";
import { agentProviderEndpointSettings } from "./services-sidecar-supervisor";
import { BUNDLED_RENDERER_BASE_URL } from "./bundled-renderer-origin";
import type {
  EndpointProviderConfig,
  ProbedEndpointModel,
} from "@grida/ai-host";
import { dirtyState } from "./dirty-state";
import {
  allHostAppIds,
  isHostAppId,
  openWorkspaceInHostApp,
  resolvePreferredHostApps,
  type HostAppId,
} from "./host-apps";
import {
  createTerminal,
  killTerminal,
  resizeTerminal,
  writeTerminal,
} from "./terminal-host";
import {
  subscribeWorkspaceChanges,
  unsubscribeWorkspaceChanges,
} from "./workspace-watcher-host";
import { trashWorkspaceEntry } from "./workspace-files";
import { unavailableChatGptOAuth } from "./chatgpt-oauth";
import type { DesktopChatNavigation } from "./desktop-chat-navigation";
import type { NativeDesktopAgent } from "./native-desktop-agent";
import {
  isPersonalizationChange,
  type DesktopPersonalization,
} from "./desktop-personalization";
import type { NativeAgentHooks } from "./native-agent-hooks";
import { ipc_admission, type DesktopIpcRole } from "./ipc-admission";
import { ipc_sender } from "./ipc-sender";
import { DesktopMediaHost } from "./media-host";
import type { NativeChatOutputs } from "./native-chat-outputs";
import type { DesktopPreferences } from "./desktop-preferences";
import type { DesktopProfile } from "./desktop-profile";
import {
  NativeChatIpc,
  type ActiveNativeChat,
  type NativeChatNestedDeckOwner,
  type NativeWelcomeWorkspace,
} from "./native-chat-ipc";
import type { NativeDocumentFiles } from "./native-document-files";
import type { WorkspaceMediaGrant } from "./workspace-media-registry";
import { NativeExternalRunIpc } from "./native-external-run-ipc";
import type { NativeExternalRuns } from "./native-external-runs";
import {
  confirmNativeChatWindowPresentation,
  nativeChatDraftWindowStatus,
  nativeChatWindowExtension,
  readNativeChatWindowState,
  returnNativeChatToMainWindow,
  takeNativeNotificationFocus,
} from "./agent-notifications";
import { NativeArchiveIpc } from "./native-archive-ipc";
import { confirmChatDeletion } from "./chat-deletion-dialog";
import { listDesktopChats, DesktopChatCatalogIpc } from "./chat-catalog-ipc";
import { ChatStartupTiming } from "./chat-startup-timing";
import type { DesktopChatCatalog } from "./native-desktop-chat-catalog";
import type { NativeArchives } from "./native-archives";
import type { NativeChatSelections } from "./native-chat-selections";
import type { VoiceService } from "./voice";
import type { DesktopWorkbenchServices } from "./desktop-workbench-services";
import type { VideoEditorHost } from "./video-editor-host";
import { VideoChatHost } from "./video-chat-host";
import { DesktopProjects } from "./desktop-projects";
import type { DesktopUpdates } from "./desktop-updates";

type RegisterIpcHandlersOptions = {
  updates?: Pick<DesktopUpdates, "status" | "onChange" | "openFromHome">;
  chat_outputs?: NativeChatOutputs;
  start_account_sign_in?: () => Promise<void>;
  open_account?: () => Promise<void>;
  open_organization_setup?: () => Promise<void>;
  workbench_services?: DesktopWorkbenchServices;
  profile: Pick<DesktopProfile, "mediaRoot" | "nativeChat" | "resourcesPath">;
  browser_history?: BrowserHistory;
  browser_downloads?: BrowserDownloads;
  on_browser_tools?: (tools: DesktopBrowserTools) => void;
  /** Only the synthetic chat benchmark and settings fixtures have no navigation. */
  chat_navigation: DesktopChatNavigation | null;
  resolve_ipc_role: (window: BrowserWindow) => DesktopIpcRole | null;
  open_settings: (section?: DesktopSettingsSection) => void | Promise<void>;
  projects?: Pick<
    DesktopProjects,
    | "list"
    | "listExamples"
    | "open"
    | "select"
    | "removeRecent"
    | "rememberWorkspace"
  >;
  video_projects?: Pick<VideoEditorHost, "admits" | "covers">;
  open_tools: () => void;
  voice?: Pick<
    VoiceService,
    "getSettings" | "updateSettings" | "saveKey" | "removeKey" | "transcribe"
  >;
  archives?: NativeArchives;
  chat_catalog?: DesktopChatCatalog;
  global_hooks?: NativeAgentHooks;
  chat_image_generation?: {
    preferences: Pick<
      DesktopPreferences,
      "getImageGenerationProvider" | "setImageGenerationProvider"
    >;
    availableProviders: () => Promise<
      readonly DesktopImageGenerationProvider[]
    >;
    chatgptSubscription?: () => Promise<
      DesktopChatImageGenerationSettings["chatgptSubscription"]
    >;
  };
  personalization?: DesktopPersonalization;
  recent_files?: Pick<RecentStore, "list" | "touch" | "pin" | "forget">;
  document_files?: NativeDocumentFiles;
  resolve_document_window?: (id: string) => BrowserWindow | undefined;
  resolve_sidecar_document_window?: (id: string) => BrowserWindow | undefined;
  document_read?: (id: string, sender: Electron.WebContents) => Promise<void>;
  resolve_native_chat?: (
    window: BrowserWindow,
    workspaceId: string,
    profileId?: string
  ) => ActiveNativeChat | null;
  /** Present when this main process has selected native chat mode. */
  ensure_native_chat?: (
    workspaceId: string,
    requireCurrent?: () => void
  ) => Promise<void>;
  resolve_welcome_chat_workspace?: (
    workspaceId: string
  ) => Promise<NativeWelcomeWorkspace>;
  native_chat_disabled?: boolean;
  native_chat_skills?: (
    workspaceId?: string
  ) => Promise<readonly NativeChatSkill[]>;
  supports_automatic_approval_review?: () => Promise<boolean>;
  native_chat_selections?: NativeChatSelections;
  forget_native_workspace?: (workspaceId: string) => Promise<void>;
  resolve_native_deck?: (workspaceId: string) => Promise<WorkspaceMediaGrant>;
  native_nested_deck_chat?: NativeChatNestedDeckOwner;
  native_document_chat?: Pick<
    import("./native-chat-ipc").NativeChatDocumentOwner,
    "current" | "ensure" | "close"
  >;
  native_external_agent?: NativeExternalRuns;
  native_chat_profiles?: import("./native-chat-ipc").NativeChatProfileOwner;
  publish_workspace_surfaces?: (
    event: IpcMainInvokeEvent,
    snapshot: unknown,
    viewId?: number
  ) => Promise<boolean>;
  retire_workspace_surfaces?: (
    event: IpcMainInvokeEvent,
    viewId: number
  ) => void;
  native_chatgpt_oauth?: NativeDesktopAgent["chatgptOAuth"];
  on_onboarding_complete?: (input: {
    window: BrowserWindow;
    workspace_id?: string;
  }) => Promise<void> | void;
  on_account_sign_out?: (input: {
    window: BrowserWindow;
  }) => Promise<void> | void;
};

export function registerIpcHandlers(options: RegisterIpcHandlersOptions) {
  const editorOrigin = BUNDLED_RENDERER_BASE_URL;
  const mediaHost = new DesktopMediaHost({
    root: options.profile.mediaRoot,
    reveal: (nativePath) => shell.showItemInFolder(nativePath),
    openFolder: async (nativePath) => {
      const error = await shell.openPath(nativePath);
      if (error) throw new Error("native folder open failed");
    },
  });
  const admittedWindow = (sender: WebContents) => {
    const window = BrowserWindow.fromWebContents(sender);
    return window &&
      window.webContents === sender &&
      options.resolve_ipc_role(window) === "main"
      ? window
      : null;
  };
  const browserHost = new DesktopBrowserHost({
    webPreview: new WebPreviewService({
      providers: WebPreviewProviders.bundled(),
    }),
    history: options.browser_history,
    downloads: options.browser_downloads,
    editorOrigin,
    admitWindow: (window) => options.resolve_ipc_role(window) === "main",
    workspaceExists: async (id) =>
      !!(await servicesSidecarClient.findWorkspace(id)),
  });
  const fx = new FxExtension(options.profile, () => app, servicesSidecarClient);
  const browserTools = new DesktopBrowserTools(browserHost, fx.viewer);
  const fxFiles = fx.files(browserTools);
  options.on_browser_tools?.(browserTools);
  const nativeChat = new NativeChatIpc(
    editorOrigin,
    (sender, workspaceId, profileId) => {
      const window = admittedWindow(sender);
      return window
        ? (options.resolve_native_chat?.(window, workspaceId, profileId) ??
            null)
        : null;
    },
    options.ensure_native_chat && {
      admits: (sender) => admittedWindow(sender) !== null,
      ensure: options.ensure_native_chat,
    },
    async (sender, title, ownedChildren, target) => {
      const window = admittedWindow(sender);
      return window
        ? confirmChatDeletion(window, title, ownedChildren, target)
        : false;
    },
    async (sender) => {
      const window = admittedWindow(sender);
      if (!window) throw new Error("native_chat_artifact_unavailable");
      const result = await dialog.showSaveDialog(window, {
        title: "Save cropped PNG",
        defaultPath: "cropped.png",
        filters: [{ name: "PNG image", extensions: ["png"] }],
      });
      return result.canceled || !result.filePath ? null : result.filePath;
    },
    options.native_chat_profiles,
    options.resolve_native_deck,
    options.native_chat_disabled,
    options.native_document_chat && {
      ...options.native_document_chat,
      identity: (sender, docId, owner) => {
        const files = options.document_files;
        const window = admittedWindow(sender);
        const check = () => {
          owner.check();
          if (!window || options.resolve_document_window?.(docId) !== window)
            throw new Error("native_chat_scope_changed");
        };
        check();
        if (!files) throw new Error("native_chat_unavailable");
        return files.chatIdentity(docId, { signal: owner.signal, check });
      },
    },
    options.native_nested_deck_chat,
    {
      choose: async (sender) => {
        const window = admittedWindow(sender);
        if (!window) throw new Error("native_chat_scope_changed");
        const result = await dialog.showOpenDialog(window, {
          title: "Choose a lifecycle check definition",
          properties: ["openFile"],
          filters: [{ name: "Lifecycle check", extensions: ["json"] }],
        });
        return result.canceled || result.filePaths.length !== 1
          ? null
          : result.filePaths[0];
      },
      confirm: async (sender, hook, workspace, action) => {
        const window = admittedWindow(sender);
        if (!window) return false;
        const result = await dialog.showMessageBox(window, {
          type: "warning",
          message:
            action === "install"
              ? `Trust lifecycle check “${hook.id}”?`
              : `Remove lifecycle check “${hook.id}”?`,
          detail: `${hook.event}${hook.tool ? ` · ${hook.tool}` : ""}\n${hook.executable}\nArguments: ${JSON.stringify(hook.arguments)}\nWorkspace: ${workspace}\nRead-only access; no network. Workspace-enabled child work inherits these checks; text-only reviewers do not gain execution access. Timeout: ${hook.timeoutMs} ms. ${hook.mode === "required" ? "A failure blocks dependent work." : "Failures are recorded without changing the original result."}\n\nThe change applies after restarting Desktop. Running work keeps its current checks.`,
          buttons: [
            "Cancel",
            action === "install" ? "Trust and save check" : "Remove check",
          ],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        return result.response === 1;
      },
    },
    options.native_chat_selections,
    browserTools,
    options.resolve_welcome_chat_workspace,
    options.personalization,
    options.native_chat_skills,
    (event, workspaceId) => {
      const url = URL.parse(event.senderFrame?.url ?? "");
      if (!url || !isVideoWorkspaceUrl(url))
        return nativeChatWindowExtension(event, workspaceId);
      const window = admittedWindow(event.sender);
      const project = window && VideoChatHost.chatProject(window);
      if (!project || project.workspaceId !== workspaceId)
        throw new Error("native_chat_extension_scope_changed");
      return project.extensionId;
    }
  );
  const navigation =
    options.chat_navigation === null
      ? undefined
      : options.chat_navigation.bind(nativeChat);
  const externalAgent = new NativeExternalRunIpc(
    editorOrigin,
    (sender) => admittedWindow(sender) !== null,
    () => {
      const owner = options.native_external_agent;
      return owner?.accepting ? owner : undefined;
    }
  );
  /**
   * GRIDA-SEC-004 / GRIDA-SEC-005 — every native IPC invoke must pass both
   * structural URL admission and the controller-owned window/role capability
   * policy. Path scope alone is insufficient: sign-in and onboarding are
   * `/desktop/*` documents too, and a hidden Settings renderer remains alive
   * just long enough to receive the successful sign-out reply.
   */
  function guarded<A extends unknown[], R>(
    channel: IpcChannel,
    handler: (event: IpcMainInvokeEvent, ...args: A) => R
  ): void {
    ipcMain.handle(channel, (event, ...args) => {
      const senderUrl = event.senderFrame?.url;
      const window = BrowserWindow.fromWebContents(event.sender);
      const role = window ? options.resolve_ipc_role(window) : null;
      const pathname = ipc_sender.pathname(senderUrl);
      const docId = ipc_sender.documentId(senderUrl);
      const selectedDocument = docId !== null;
      const nestedDeck = ipc_sender.nestedDeck(senderUrl) !== null;
      if (
        // GRIDA-SEC-016 — a guest may visit a Desktop URL; URL and owning
        // BrowserWindow alone must never turn it into the privileged shell.
        !window ||
        window.webContents !== event.sender ||
        event.senderFrame !== event.sender.mainFrame ||
        !ipc_sender.isAllowed(senderUrl, editorOrigin) ||
        !role ||
        !pathname ||
        !ipc_admission.allows({
          role,
          channel,
          pathname,
          selectedDocument,
          nestedDeck,
        })
      ) {
        console.warn(
          `[grida] IPC ${channel} denied: sender=${ipc_sender.diagnostic(senderUrl)}`
        );
        throw new Error(`IPC ${channel} denied`);
      }
      const invoke = () => handler(event, ...(args as A));
      if (
        pathname === "/desktop/file" &&
        channel.startsWith("grida:native-chat:")
      ) {
        if (docId) {
          if (!window || options.resolve_document_window?.(docId) !== window)
            throw new Error("native_chat_scope_changed");
          return nativeChat.documentRequest(event, invoke);
        }
        return nativeChat.deckRequest(event, invoke);
      }
      return invoke();
    });
  }

  // GRIDA-SEC-016 — private guest intents have actual guest/frame admission,
  // independent of the privileged application IPC guard.
  ipcMain.on("grida:browser-guest:link", (event, raw: unknown) => {
    try {
      browserHost.guestLink(event, raw);
    } catch {
      /* Stale or malformed website intent. */
    } finally {
      event.returnValue = null;
    }
  });
  guarded(IPC_CHANNELS.BROWSER_FIND, (event, raw: unknown) =>
    browserHost.find(event, raw)
  );
  guarded(IPC_CHANNELS.BROWSER_STOP_FIND, (event, raw: unknown) =>
    browserHost.stopFind(event, raw)
  );
  guarded(IPC_CHANNELS.BROWSER_GET_ZOOM, (event, raw: unknown) =>
    browserHost.getZoom(event, raw)
  );
  guarded(IPC_CHANNELS.BROWSER_SET_ZOOM, (event, raw: unknown) =>
    browserHost.setZoom(event, raw)
  );
  guarded(IPC_CHANNELS.BROWSER_PRINT, (event, raw: unknown) =>
    browserHost.print(event, raw)
  );
  guarded(IPC_CHANNELS.BROWSER_INSPECT, (event, raw: unknown) =>
    browserHost.inspect(event, raw)
  );
  guarded(IPC_CHANNELS.BROWSER_CLEAR_HISTORY, (event) =>
    browserHost.clearHistory(event)
  );
  guarded(IPC_CHANNELS.BROWSER_CLEAR_CACHE, (event) =>
    browserHost.clearCache(event)
  );
  guarded(IPC_CHANNELS.BROWSER_RESET_PERMISSIONS, (event) =>
    browserHost.resetPermissions(event)
  );
  guarded(IPC_CHANNELS.BROWSER_DOWNLOAD_PREFERENCES, (event) =>
    browserHost.downloadPreferences(event)
  );
  guarded(IPC_CHANNELS.BROWSER_SET_DOWNLOAD_PROMPT, (event, raw: unknown) =>
    browserHost.setDownloadPrompt(event, raw)
  );
  guarded(IPC_CHANNELS.BROWSER_CHOOSE_DOWNLOAD_DIRECTORY, (event) =>
    browserHost.chooseDownloadDirectory(event)
  );
  guarded(IPC_CHANNELS.BROWSER_OPEN_PAGE, (event, raw: unknown) =>
    browserHost.openPage(event, raw)
  );
  guarded(IPC_CHANNELS.BROWSER_ATTACH, (event, workspaceId: unknown) =>
    browserHost.attach(event, workspaceId)
  );
  guarded(IPC_CHANNELS.BROWSER_THUMBNAIL, (event, request: unknown) =>
    browserHost.thumbnail(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_FAVICON, (event, request: unknown) =>
    browserHost.favicon(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_PREVIEW, (event, request: unknown) =>
    browserHost.preview(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_CANCEL_PREVIEW, (event, request: unknown) =>
    browserHost.cancelPreview(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_PREVIEW_PUBLIC_LINK, (event, request: unknown) =>
    browserHost.previewPublicLink(event, request)
  );
  guarded(
    IPC_CHANNELS.BROWSER_CANCEL_PUBLIC_LINK_PREVIEW,
    (event, request: unknown) =>
      browserHost.cancelPublicLinkPreview(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_HISTORY_QUERY, (event, request: unknown) =>
    browserHost.historyQuery(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_HISTORY_REMOVE, (event, request: unknown) =>
    browserHost.historyRemove(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_SNAPSHOT, (event, attachmentId: unknown) =>
    browserHost.snapshot(event, attachmentId)
  );
  guarded(IPC_CHANNELS.BROWSER_DETACH, (event, attachmentId: unknown) =>
    browserHost.detach(event, attachmentId)
  );
  guarded(IPC_CHANNELS.BROWSER_CREATE, (event, request: unknown) =>
    browserHost.create(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_NAVIGATE, (event, request: unknown) =>
    browserHost.navigate(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_BACK, (event, request: unknown) =>
    browserHost.back(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_FORWARD, (event, request: unknown) =>
    browserHost.forward(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_RELOAD, (event, request: unknown) =>
    browserHost.reload(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_STOP, (event, request: unknown) =>
    browserHost.stop(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_FOCUS, (event, request: unknown) =>
    browserHost.focus(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_RESERVE_MOUNT, (event, request: unknown) =>
    browserHost.reserveMount(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_SET_ACTIVE, (event, request: unknown) =>
    browserHost.setActive(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_CLOSE, (event, request: unknown) =>
    browserHost.close(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_OPEN_EXTERNAL, (event, request: unknown) =>
    browserHost.openExternal(event, request)
  );
  guarded(IPC_CHANNELS.BROWSER_PREPARE_FX_FILE, (event, request: unknown) =>
    fxFiles.prepare(event.sender, request)
  );
  guarded(IPC_CHANNELS.BROWSER_RESOLVE_FX_PREVIEW, (event, entry: unknown) =>
    browserTools.resolveFxPreview(event.sender, entry)
  );
  guarded(
    IPC_CHANNELS.BROWSER_CLEAR_BROWSING_DATA,
    (event, ...args: unknown[]) => browserHost.clearBrowsingData(event, ...args)
  );

  const archives = new NativeArchiveIpc(
    options.archives,
    (sender) => admittedWindow(sender) !== null,
    navigation?.openRestored
  );
  const catalogIpc = new DesktopChatCatalogIpc(
    options.chat_catalog,
    (sender) => admittedWindow(sender) !== null,
    navigation?.openReference
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_RESOLVE_REFERENCE,
    (event, reference: unknown) => catalogIpc.resolveReference(event, reference)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_OPEN_REFERENCE,
    (event, reference: unknown) => catalogIpc.openReference(event, reference)
  );
  guarded(
    IPC_CHANNELS.CHAT_CATALOG_OBSERVE,
    (event, token: unknown, scope: unknown) =>
      catalogIpc.observe(event, token, scope)
  );
  guarded(IPC_CHANNELS.CHAT_CATALOG_UNOBSERVE, (event, token: unknown) =>
    catalogIpc.unobserve(event, token)
  );
  guarded(
    IPC_CHANNELS.CHAT_CATALOG_READ,
    (event, id: unknown, change: unknown) => catalogIpc.read(event, id, change)
  );
  guarded(IPC_CHANNELS.CHAT_CATALOG_LIST, (event, query: unknown) =>
    listDesktopChats(
      event,
      query,
      options.chat_catalog,
      (sender) => admittedWindow(sender) !== null
    )
  );
  guarded(IPC_CHANNELS.ARCHIVES_LIST, (event, cursor: unknown) =>
    archives.list(event, cursor)
  );
  guarded(
    IPC_CHANNELS.ARCHIVES_UNARCHIVE,
    (event, id: unknown, revision: unknown) =>
      archives.unarchive(event, id, revision)
  );
  guarded(
    IPC_CHANNELS.ARCHIVES_DELETE,
    (event, id: unknown, revision: unknown) =>
      archives.deleteSavedChat(event, id, revision, (title, count, target) => {
        const window = admittedWindow(event.sender);
        return window
          ? confirmChatDeletion(window, title, count, target)
          : Promise.resolve(false);
      })
  );
  guarded(IPC_CHANNELS.ARCHIVES_OPEN_RESTORED, (event, id: unknown) =>
    archives.openRestored(event, id)
  );

  // GRIDA-SEC-004 — the bundled preload carries fixed capabilities only.
  // Main resolves the current credential and the renderer supplies no URL.
  type BundledMedia = ReturnType<typeof servicesSidecarClient.media>;
  function bundledService<A extends unknown[], R>(
    channel: IpcChannel,
    operation: (media: BundledMedia, ...args: A) => Promise<R>
  ) {
    guarded(channel, (event, ...args: A) => {
      return windowRequest(
        event,
        "The Desktop service is unavailable.",
        () => operation(servicesSidecarClient.media(), ...args),
        undefined,
        undefined,
        "model-settings"
      );
    });
  }
  bundledService(IPC_CHANNELS.SERVICE_HANDSHAKE, (media) => media.handshake());
  bundledService(IPC_CHANNELS.SERVICE_HAS_KEY, (media, id: string) =>
    media.secrets.has(id)
  );
  bundledService(
    IPC_CHANNELS.SERVICE_SET_KEY,
    (media, id: string, key: string) => media.secrets.set(id, key)
  );
  bundledService(IPC_CHANNELS.SERVICE_DELETE_KEY, (media, id: string) =>
    media.secrets.delete(id)
  );
  bundledService(IPC_CHANNELS.SERVICE_GATEWAY_MODELS, (media) =>
    media.providers.gg_models()
  );
  bundledService(IPC_CHANNELS.SERVICE_VISUAL_MODELS, (media) =>
    media.providers.visual_models()
  );
  bundledService(IPC_CHANNELS.SERVICE_LIST_ENDPOINTS, (media) =>
    media.providers.list_endpoints()
  );
  bundledService(IPC_CHANNELS.SERVICE_ENDPOINT_LOCATION, (media) =>
    media.providers.info()
  );
  bundledService(
    IPC_CHANNELS.SERVICE_IMAGE_GENERATION,
    (media, request: Parameters<BundledMedia["images"]["generate"]>[0]) =>
      media.images.generate(request, randomBytes(16).toString("hex"))
  );
  bundledService(
    IPC_CHANNELS.SERVICE_GENERATE_VIDEO,
    (media, request: Parameters<BundledMedia["video"]["generate"]>[0]) =>
      media.video.generate(request)
  );
  bundledService(
    IPC_CHANNELS.SERVICE_GENERATE_3D,
    (media, request: Parameters<BundledMedia["threeD"]["generate"]>[0]) =>
      media.threeD.generate(request)
  );
  bundledService(
    IPC_CHANNELS.SERVICE_CHECK_RIG,
    (media, request: Parameters<BundledMedia["rigging"]["check"]>[0]) =>
      media.rigging.check(request)
  );
  bundledService(
    IPC_CHANNELS.SERVICE_GENERATE_RIG,
    (media, request: Parameters<BundledMedia["rigging"]["generate"]>[0]) =>
      media.rigging.generate(request)
  );
  bundledService(
    IPC_CHANNELS.SERVICE_GENERATE_MODEL,
    (
      media,
      request: Parameters<BundledMedia["modelGeneration"]["generate"]>[0]
    ) => media.modelGeneration.generate(request)
  );
  bundledService(
    IPC_CHANNELS.SERVICE_GENERATE_MUSIC,
    (
      media,
      request: Parameters<BundledMedia["audio"]["music"]["generate"]>[0]
    ) => media.audio.music.generate(request)
  );
  bundledService(
    IPC_CHANNELS.SERVICE_GENERATE_SOUND,
    (
      media,
      request: Parameters<BundledMedia["audio"]["soundEffects"]["generate"]>[0]
    ) => media.audio.soundEffects.generate(request)
  );
  bundledService(IPC_CHANNELS.SERVICE_LIST_VOICES, (media) =>
    media.audio.textToSpeech.listVoices()
  );
  bundledService(
    IPC_CHANNELS.SERVICE_GENERATE_SPEECH,
    (
      media,
      request: Parameters<BundledMedia["audio"]["textToSpeech"]["generate"]>[0]
    ) => media.audio.textToSpeech.generate(request)
  );

  guarded(IPC_CHANNELS.DOCUMENT_READ, async (event, id: unknown) => {
    if (
      typeof id === "string" &&
      options.resolve_sidecar_document_window?.(id)?.webContents ===
        event.sender
    ) {
      const result = await windowRequest(
        event,
        "The selected document is unavailable.",
        () => servicesSidecarClient.readSelectedDocument(id),
        (window, url) =>
          options.resolve_sidecar_document_window?.(id) === window &&
          ipc_sender.isDocument(url, id)
      );
      void options.document_read?.(id, event.sender);
      return result;
    }
    const result = await documentRequest(event, id, (files, docId, owner) =>
      files.read(docId, owner)
    );
    if (typeof id === "string") void options.document_read?.(id, event.sender);
    return result;
  });
  guarded(
    IPC_CHANNELS.DOCUMENT_WRITE,
    (event, id: unknown, content: unknown) => {
      if (
        typeof id === "string" &&
        options.resolve_sidecar_document_window?.(id)?.webContents ===
          event.sender
      ) {
        if (typeof content !== "string")
          throw new Error("The selected document is unavailable.");
        return windowRequest(
          event,
          "The selected document is unavailable.",
          () => servicesSidecarClient.writeSelectedDocument(id, content),
          (window, url) =>
            options.resolve_sidecar_document_window?.(id) === window &&
            ipc_sender.isDocument(url, id)
        );
      }
      return documentRequest(event, id, (files, docId, owner) =>
        files.write(docId, content, owner)
      );
    }
  );

  function documentRequest<T>(
    event: IpcMainInvokeEvent,
    id: unknown,
    run: (
      files: NativeDocumentFiles,
      id: string,
      owner: { signal: AbortSignal; check: () => void }
    ) => Promise<T>
  ): Promise<T> {
    const files = options.document_files;
    const unavailable = "The selected document is unavailable.";
    if (!files || typeof id !== "string") throw new Error(unavailable);
    return windowRequest(
      event,
      unavailable,
      (signal, check) => run(files, id, { signal, check }),
      (window, url) =>
        options.resolve_document_window?.(id) === window &&
        ipc_sender.isDocument(url, id)
    );
  }

  guarded(IPC_CHANNELS.NATIVE_EXTERNAL_STATUS, (event) =>
    externalAgent.status(event)
  );
  guarded(
    IPC_CHANNELS.NATIVE_EXTERNAL_START,
    (event, id: unknown, text: unknown) => externalAgent.start(event, id, text)
  );
  guarded(IPC_CHANNELS.NATIVE_EXTERNAL_STOP, (event, id: unknown) =>
    externalAgent.stop(event, id)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_TAKE_NOTIFICATION_FOCUS,
    (event, ...args: unknown[]) => {
      if (args.length)
        throw new Error("native_chat_notification_focus_invalid");
      return takeNativeNotificationFocus(event);
    }
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_STATUS, (event, start?: boolean) =>
    nativeChat.status(event, start)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_START_WORKSPACE,
    (event, preferred?: unknown) =>
      nativeChat.startWorkspaceChat(event, preferred)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_LIST,
    async (event, cursor?: string | null) =>
      (await catalogIpc.pickerPage(event, cursor)) ??
      nativeChat.list(event, cursor)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_SKILLS, (event, ...args: unknown[]) => {
    if (args.length > 1) throw new Error("native_chat_skills_invalid");
    return nativeChat.skills(event, args[0]);
  });
  guarded(IPC_CHANNELS.NATIVE_CHAT_PROFILES, (event) =>
    nativeChat.profiles(event)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_AUTOMATIC_REVIEW,
    (_event, ...args: unknown[]) => {
      if (args.length) throw new Error("native_chat_permission_mode_invalid");
      return options.supports_automatic_approval_review?.() ?? false;
    }
  );
  guarded(IPC_CHANNELS.WELCOME_CHAT_PROFILES, (event, ...args: unknown[]) => {
    if (args.length > 1) throw new Error("native_chat_profiles_invalid");
    return nativeChat.welcomeProfiles(event, args[0]);
  });
  guarded(
    IPC_CHANNELS.WELCOME_CHAT_TURN_CAPABILITIES,
    (event, ...args: unknown[]) => {
      if (args.length !== 2) throw new Error("native_chat_selection_invalid");
      return nativeChat.welcomeTurnCapabilities(event, args[0], args[1]);
    }
  );
  guarded(
    IPC_CHANNELS.WELCOME_CHAT_PREPARE_AUTOMATIC_REVIEW,
    async (event, ...args: unknown[]) => {
      if (args.length !== 1)
        throw new Error("native_chat_permission_mode_invalid");
      if (!(await options.supports_automatic_approval_review?.()))
        throw new Error("native_chat_permission_mode_unavailable");
      return nativeChat.prepareWelcomePermission(
        event,
        args[0],
        "approve_for_me"
      );
    }
  );
  guarded(
    IPC_CHANNELS.WELCOME_CHAT_PREPARE_FULL_ACCESS,
    (event, ...args: unknown[]) => {
      if (args.length !== 1)
        throw new Error("native_chat_permission_mode_invalid");
      return nativeChat.prepareWelcomeFullAccess(event, args[0]);
    }
  );
  guarded(
    IPC_CHANNELS.WELCOME_CHAT_ANSWER_FULL_ACCESS,
    (event, ...args: unknown[]) => {
      if (args.length !== 2)
        throw new Error("native_chat_permission_mode_invalid");
      return nativeChat.answerWelcomeFullAccess(event, args[0], args[1]);
    }
  );
  guarded(
    IPC_CHANNELS.WELCOME_CHAT_START_FULL_ACCESS,
    (event, ...args: unknown[]) => {
      if (args.length !== 2)
        throw new Error("native_chat_permission_mode_invalid");
      return nativeChat.startWelcomeFullAccess(event, args[0], args[1]);
    }
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SELECT_PROFILE,
    (event, selection: unknown) => nativeChat.selectProfile(event, selection)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_LIST_ARCHIVED,
    (event, cursor?: string | null) => nativeChat.list(event, cursor, true)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_CATALOG_ENTRY, (event, id: string) =>
    nativeChat.catalogEntry(event, id)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_ORGANIZE,
    (event, id: string, change: unknown) =>
      nativeChat.organize(event, id, change)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_RENAME_SAVED,
    (event, id: unknown, change?: unknown) =>
      nativeChat.renameSavedChat(event, id, change)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_UNDO_ARCHIVE, (event, receipt: unknown) =>
    nativeChat.undoArchive(event, receipt)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_DELETE,
    (event, id: string, observationId: unknown, catalogRevision: unknown) =>
      nativeChat.deleteSavedChat(event, id, observationId, catalogRevision)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_COMMANDS, (event, id: string) =>
    nativeChat.commands(event, id)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_RUN_COMMAND,
    (event, id: string, command: unknown, requestId: unknown) =>
      nativeChat.runCommand(event, id, command, requestId)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_START_COMPACTION,
    (event, id: string, requestId: unknown) =>
      nativeChat.startCompaction(event, id, requestId)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_PREPARE_REVISION,
    (event, id: string, observationId: unknown, messageId: unknown) =>
      nativeChat.prepareRevision(event, id, observationId, messageId)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_REVISE,
    (event, id: string, input: unknown) => nativeChat.revise(event, id, input)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_CREATE, (event) => nativeChat.create(event));
  guarded(IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_PERMISSION_MODE, (event) =>
    nativeChat.acceptsPermissionMode(event)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_REVIEW_PERMISSION_MODE,
    (event, attachmentId: string, revision: unknown, requestId: unknown) =>
      nativeChat.reviewPermissionMode(event, attachmentId, revision, requestId)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_PERMISSION_MODE,
    (event, attachmentId: string) =>
      nativeChat.permissionMode(event, attachmentId)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SET_PERMISSION_MODE,
    (
      event,
      attachmentId: string,
      revision: unknown,
      requestId: unknown,
      mode: unknown,
      review: unknown
    ) =>
      nativeChat.setPermissionMode(
        event,
        attachmentId,
        revision,
        requestId,
        mode,
        review
      )
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_TURN_CAPABILITIES,
    (event, target: unknown) => nativeChat.turnCapabilities(event, target)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_SELECTION, (event, target: unknown) =>
    nativeChat.selection(event, target)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_UPDATE_SELECTION,
    (
      event,
      target: unknown,
      revision: unknown,
      operationId: unknown,
      choice: unknown
    ) =>
      nativeChat.updateSelection(event, target, revision, operationId, choice)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_CREATE_FROM_DRAFT,
    (event, ...args: unknown[]) => {
      if (
        args.length < 1 ||
        args.length > 2 ||
        (args.length === 2 && args[1] !== true)
      )
        throw new Error("native_chat_selection_invalid");
      return nativeChat.createFromDraft(event, args[0], args[1]);
    }
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SUBAGENT_ACTIVITY,
    (event, id: string, afterChildId: unknown) =>
      nativeChat.subagentActivity(event, id, afterChildId)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SUBAGENT_CONVERSATION,
    (event, id: string, childId: unknown, before: unknown) =>
      nativeChat.subagentConversation(event, id, childId, before)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_LIST_SUBAGENTS,
    (event, id: string, afterChildId: unknown) =>
      nativeChat.listSubagents(event, id, afterChildId)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_INSPECT_SUBAGENT,
    (event, id: string, childId: unknown, inputId: unknown) =>
      nativeChat.inspectSubagent(event, id, childId, inputId)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_CREATE_SUBAGENT,
    (event, id: string, input: unknown) =>
      nativeChat.createSubagent(event, id, input)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_ASSIGN_SUBAGENT,
    (event, id: string, input: unknown) =>
      nativeChat.assignSubagent(event, id, input)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_STOP_SUBAGENT,
    (event, id: string, stopObservationId: unknown, requestId: unknown) =>
      nativeChat.stopSubagent(event, id, stopObservationId, requestId)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_CONTROL_SUBAGENT_TURN,
    (
      event,
      id: string,
      observationId: unknown,
      requestId: unknown,
      control: unknown
    ) =>
      nativeChat.controlSubagentTurn(
        event,
        id,
        observationId,
        requestId,
        control
      )
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_LOAD, (event, id: string) =>
    nativeChat.load(event, id)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_OPEN_WINDOW, (event, ...args: unknown[]) => {
    const open = navigation?.openWindow;
    return nativeChat.openWindow(
      event,
      open &&
        ((workspaceId, target, current) =>
          open(workspaceId, target, event, current)),
      ...args
    );
  });
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_WINDOW_STATE,
    (event, ...args: unknown[]) => {
      if (args.length) throw new Error("native_chat_window_request_invalid");
      return readNativeChatWindowState(event);
    }
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_DRAFT_WINDOW_STATUS,
    (event, ...args: unknown[]) => {
      if (args.length !== 1)
        throw new Error("native_chat_window_request_invalid");
      return nativeChatDraftWindowStatus(event, args[0]);
    }
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_RETURN_TO_MAIN_WINDOW,
    (event, ...args: unknown[]) => {
      if (args.length) throw new Error("native_chat_window_request_invalid");
      return returnNativeChatToMainWindow(event);
    }
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_CONTROL_SUBAGENT_CHILD,
    (
      event,
      id: string,
      observationId: unknown,
      requestId: unknown,
      control: unknown
    ) =>
      nativeChat.controlSubagentChild(
        event,
        id,
        observationId,
        requestId,
        control
      )
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_OPEN_SIDE, (event, id: string) =>
    nativeChat.openSideChat(event, id)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_CLOSE_SIDE, (event, id: string) =>
    nativeChat.closeSideChat(event, id)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_DETACH, (event, id: string) =>
    nativeChat.detach(event, id)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_PUBLISH_EDITOR_SURFACES,
    (event, attachmentId: string, snapshot: unknown, revision?: unknown) =>
      nativeChat.publishEditorSurfaces(event, attachmentId, snapshot, revision)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_CAPTURE_EDITOR_CONTEXT, (event) =>
    nativeChat.captureEditorContext(event)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT_MESSAGE,
    (event, attachmentId: string, input: unknown) =>
      nativeChat.submitMessage(event, attachmentId, input)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT,
    (
      event,
      id: string,
      input: string,
      text: string,
      regime?: unknown,
      effort?: unknown,
      svgTargetId?: unknown,
      selectionRevision?: unknown,
      editorContextId?: unknown,
      editorToolContextId?: unknown,
      webSearch?: unknown,
      skills?: unknown
    ) =>
      nativeChat.submit(
        event,
        id,
        input,
        text,
        regime,
        effort,
        svgTargetId,
        selectionRevision,
        editorContextId,
        editorToolContextId,
        webSearch,
        skills
      )
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_TEXT_RESULT,
    (event, attachmentId: string, callId: unknown, result: unknown) =>
      nativeChat.replyEditorSvgText(event, attachmentId, callId, result)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_SELECTION_RESULT,
    (event, attachmentId: string, callId: unknown, result: unknown) =>
      nativeChat.replyEditorSvgSelection(event, attachmentId, callId, result)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_ENQUEUE,
    (
      event,
      id: string,
      input: string,
      text: string,
      regime?: unknown,
      effort?: unknown,
      svgTargetId?: unknown,
      selectionRevision?: unknown,
      editorContextId?: unknown,
      editorToolContextId?: unknown,
      webSearch?: unknown,
      skills?: unknown
    ) =>
      nativeChat.enqueue(
        event,
        id,
        input,
        text,
        regime,
        effort,
        svgTargetId,
        selectionRevision,
        editorContextId,
        editorToolContextId,
        webSearch,
        skills
      )
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_EFFORT, (event) =>
    nativeChat.acceptsEffort(event)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_GOAL_EFFORT, (event) =>
    nativeChat.acceptsGoalEffort(event)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_BACKGROUND_PROCESSES, (event) =>
    nativeChat.acceptsBackgroundProcesses(event)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_BACKGROUND_PROCESSES, (event, id: string) =>
    nativeChat.backgroundProcesses(event, id)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_STOP_BACKGROUND_PROCESSES,
    (event, id: string, processIds?: unknown) =>
      nativeChat.stopBackgroundProcesses(event, id, processIds)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_PNG, (event, id?: string) =>
    nativeChat.acceptsPng(event, id)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_LIBRARY_SELECTION, (event) =>
    nativeChat.acceptsLibrarySelection(event)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_LIBRARY_REFERENCES, (event) =>
    nativeChat.acceptsLibraryReferences(event)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT_LIBRARY_SELECTION,
    (
      event,
      id: string,
      input: string,
      text: string,
      regime?: unknown,
      effort?: unknown,
      selectionRevision?: unknown,
      editorContextId?: unknown,
      webSearch?: unknown,
      skills?: unknown
    ) =>
      nativeChat.submitWithLibrarySelection(
        event,
        id,
        input,
        text,
        regime,
        effort,
        selectionRevision,
        editorContextId,
        webSearch,
        skills
      )
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_FILE, (event) =>
    nativeChat.acceptsFile(event)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_HOOKS, (event, attachmentId?: string) =>
    nativeChat.inspectHooks(event, attachmentId)
  );
  // Workspace import/removal was retired; executable definitions come only
  // from the global config.toml source and its Settings trust review.
  guarded(IPC_CHANNELS.NATIVE_CHAT_IMPORT_HOOK, () => {
    throw new Error("native_hooks_config_toml_only");
  });
  guarded(IPC_CHANNELS.NATIVE_CHAT_REMOVE_HOOK, () => {
    throw new Error("native_hooks_config_toml_only");
  });
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT_IMAGE,
    (event, id: string, input: unknown) =>
      nativeChat.submitImage(event, id, input)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT_FILE,
    (event, id: string, input: unknown) =>
      nativeChat.submitFile(event, id, input)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_SELECTED_IMAGE,
    (event, id?: string) => nativeChat.acceptsSelectedImage(event, id)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT_SELECTED_IMAGE,
    (event, id: string, input: unknown) =>
      nativeChat.submitSelectedImage(event, id, input)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_FILE_REFERENCE, (event) =>
    nativeChat.acceptsFileReference(event)
  );
  // GRIDA-SEC-004: the input's path comes from the preload, which resolves it
  // from the person's File; Main resolves and refuses it independently.
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT_FILE_REFERENCE,
    (event, id: string, input: unknown) =>
      nativeChat.submitFileReference(event, id, input)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_ATTACHMENTS, (event) =>
    nativeChat.acceptsAttachments(event)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT_ATTACHMENTS,
    (event, id: string, input: unknown) =>
      nativeChat.submitAttachments(event, id, input)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_INPUT_RECEIPT,
    (event, id: string, input: string) =>
      nativeChat.inputReceipt(event, id, input)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_OBSERVE, (event, id: string) =>
    nativeChat.observe(event, id)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SET_PRESENTED,
    (event, id: string, visible: unknown) => {
      nativeChat.setPresented(event, id, visible);
      if (visible === true) confirmNativeChatWindowPresentation(event);
    }
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_PREDICT_PROMPT,
    (event, id: string, observation: string) =>
      nativeChat.predictPrompt(event, id, observation)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_TURN_SUMMARY,
    (
      event,
      id: string,
      observation: string,
      refreshGatewayAttempt?: unknown,
      childBillingAfter?: unknown
    ) =>
      nativeChat.turnSummary(
        event,
        id,
        observation,
        refreshGatewayAttempt,
        childBillingAfter
      )
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_READ_ATTACHMENT_PREVIEW,
    (event, id: string, preview: unknown) =>
      nativeChat.readAttachmentPreview(event, id, preview)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_READ_TOOL_IMAGE,
    (event, id: string, preview: unknown) =>
      nativeChat.readToolImage(event, id, preview)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_READ_GENERATED_IMAGE,
    (event, id: string, preview: unknown) =>
      nativeChat.readGeneratedImage(event, id, preview, options.chat_outputs)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_COLLECT_FX_RESULT,
    (event, id: string, turn: unknown, call: unknown, operation: unknown) =>
      nativeChat.collectFxResult(event, id, turn, call, operation)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_OPEN_FX_RESULT,
    (
      event,
      id: string,
      turn: unknown,
      call: unknown,
      operation: unknown,
      output?: unknown
    ) =>
      nativeChat.openFxResult(
        event,
        id,
        turn,
        call,
        operation,
        {
          openWorkflow: (url) => shell.openExternal(url),
          showFile: (file) => shell.showItemInFolder(file),
          outputs: options.chat_outputs,
        },
        output
      )
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_READ_GENERATED_VIDEO,
    (event, id: string, preview: unknown) =>
      nativeChat.readGeneratedVideo(event, id, preview, options.chat_outputs)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_READ_ARTIFACT,
    (event, id: string, observation: string, artifact: unknown) =>
      nativeChat.readArtifact(event, id, observation, artifact)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SAVE_ARTIFACT,
    (event, id: string, observation: string, artifact: unknown) =>
      nativeChat.saveArtifact(event, id, observation, artifact)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_ACCEPTS_QUEUED_TEXT_REPLACEMENT, (event) =>
    nativeChat.acceptsQueuedTextReplacement(event)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_QUEUE,
    (event, id: string, observation: string, offset: number) =>
      nativeChat.queue(event, id, observation, offset)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_QUEUED_TEXT,
    (event, id: string, observation: string, inputId: string) =>
      nativeChat.queuedText(event, id, observation, inputId)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_QUEUED_MESSAGE,
    (event, id: string, observation: string, inputId: string) =>
      nativeChat.queuedMessage(event, id, observation, inputId)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_READ_QUEUED_ATTACHMENT_PREVIEW,
    (
      event,
      id: string,
      observation: string,
      inputId: string,
      previewId: unknown
    ) =>
      nativeChat.readQueuedAttachmentPreview(
        event,
        id,
        observation,
        inputId,
        previewId
      )
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_EDIT_QUEUE,
    (event, id: string, change: unknown) =>
      nativeChat.editQueue(event, id, change)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_QUEUE_CHECKOUT,
    (event, id: string, input: unknown) =>
      nativeChat.checkoutQueued(event, id, input)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_QUEUE_REINSERT,
    (event, id: string, input: unknown) =>
      nativeChat.reinsertQueued(event, id, input)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_READ_QUEUE_CHECKOUT,
    (event, id: string, checkout: unknown, input: unknown) =>
      nativeChat.readQueueCheckout(event, id, checkout, input)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_READ_QUEUE_CHECKOUT_PREVIEW,
    (event, id: string, checkout: unknown, preview: unknown) =>
      nativeChat.readQueueCheckoutPreview(event, id, checkout, preview)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_QUEUE_ACTION_RECEIPT,
    (event, id: string, request: unknown) =>
      nativeChat.queueActionReceipt(event, id, request)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_STEER_QUEUED,
    (event, id: string, input: unknown) =>
      nativeChat.steerQueued(event, id, input)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_STEER_FOLLOW_UP,
    (event, id: string, input: unknown) =>
      nativeChat.steerFollowUp(event, id, input)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_GOAL,
    (event, id: string, observation: string) =>
      nativeChat.goal(event, id, observation)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_START_GOAL,
    (event, id: string, inputId: string, request: unknown) =>
      nativeChat.startGoal(event, id, inputId, request)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_CONTROL_GOAL,
    (event, id: string, change: unknown) =>
      nativeChat.controlGoal(event, id, change)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_APPROVALS,
    (
      event,
      id: string,
      observation: string,
      acceptsCommandRetries?: unknown,
      acceptsManagedOutbound?: unknown,
      acceptsCommandSessions?: unknown,
      acceptsChatDelivery?: unknown,
      acceptsChatLifecycle?: unknown
    ) =>
      nativeChat.approvals(
        event,
        id,
        observation,
        acceptsCommandRetries,
        acceptsManagedOutbound,
        acceptsCommandSessions,
        acceptsChatDelivery,
        acceptsChatLifecycle
      )
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_RECONSIDER_DENIAL,
    (event, id: string, turn: string, review: string) =>
      nativeChat.reconsiderDenial(event, id, turn, review)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_ANSWER_APPROVAL,
    (event, id: string, review: string, decision: unknown) =>
      nativeChat.answerApproval(event, id, review, decision)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_QUESTIONS,
    (event, id: string, observation: string) =>
      nativeChat.questions(event, id, observation)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_ANSWER_QUESTION,
    (event, id: string, review: string, answer: unknown) =>
      nativeChat.answerQuestion(event, id, review, answer)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_LIBRARY_SELECTIONS,
    (event, id: string, observation: string) =>
      nativeChat.librarySelections(event, id, observation)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_ANSWER_LIBRARY_SELECTION,
    (event, id: string, review: string, answer: unknown) =>
      nativeChat.answerLibrarySelection(event, id, review, answer)
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_TRANSCRIPT, (event, id: string) =>
    nativeChat.transcript(event, id)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_TRANSCRIPT_OUTLINE,
    (event, id: string, before?: unknown) =>
      nativeChat.transcriptOutline(event, id, before)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_RETAINED_TRANSCRIPT_OUTLINE,
    (event, sessionId: unknown, before?: unknown) =>
      catalogIpc.transcriptOutline(event, sessionId, before)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_TRANSCRIPT_PAGE,
    (event, id: string, before?: unknown) =>
      nativeChat.transcriptPage(event, id, before)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_RETAINED_TRANSCRIPT_PAGE,
    (event, sessionId: unknown, before?: unknown) =>
      catalogIpc.transcriptPage(event, sessionId, before)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_CONTROL,
    (event, id: string, control: unknown) =>
      nativeChat.control(event, id, control)
  );
  guarded(
    IPC_CHANNELS.NATIVE_CHAT_SUBSCRIBE,
    (
      event,
      id: string,
      subscription: string,
      acceptsQuestionBatches?: unknown,
      acceptsCompactionItems?: unknown
    ) =>
      nativeChat.subscribe(
        event,
        id,
        subscription,
        acceptsQuestionBatches,
        acceptsCompactionItems
      )
  );
  guarded(IPC_CHANNELS.NATIVE_CHAT_UNSUBSCRIBE, (event, subscription: string) =>
    nativeChat.unsubscribe(event, subscription)
  );

  // GRIDA-SEC-004 — onboarding never receives AGENT_SERVER_INFO. These
  // handlers keep the daemon bearer and the chosen absolute path on the
  // trusted side of the bridge, returning only the user-facing Workspace DTO.
  guarded(IPC_CHANNELS.ONBOARDING_WORKSPACE_DEFAULT, async () => {
    const workspaces = await servicesSidecarClient.listWorkspaces();
    return workspaces.find((workspace) => workspace.is_default) ?? null;
  });
  async function rememberWorkspace(
    workspace: Awaited<ReturnType<typeof servicesSidecarClient.openWorkspace>>
  ) {
    await options.projects?.rememberWorkspace(workspace).catch((error) => {
      console.warn("[grida] Couldn’t record the workspace.", error);
    });
    return workspace;
  }
  async function chooseWorkspace(event: IpcMainInvokeEvent) {
    const window = BrowserWindow.fromWebContents(event.sender);
    const { sender, senderFrame: frame } = event;
    const role = window && options.resolve_ipc_role(window);
    if (!window || !role || !frame || frame !== sender.mainFrame)
      throw new Error("workspace_picker_unavailable");
    let current = true;
    const revoke = ipc_sender.watchNavigation(sender, () => (current = false));
    try {
      const result = await dialog.showOpenDialog(window, {
        properties: ["openDirectory", "createDirectory"],
      });
      if (
        !current ||
        sender.isDestroyed() ||
        frame !== sender.mainFrame ||
        options.resolve_ipc_role(window) !== role ||
        !ipc_sender.isAllowed(frame.url, editorOrigin) ||
        result.canceled ||
        result.filePaths.length !== 1
      )
        return null;
      return await rememberWorkspace(
        await servicesSidecarClient.openWorkspace(result.filePaths[0])
      );
    } finally {
      revoke();
    }
  }
  guarded(IPC_CHANNELS.ONBOARDING_WORKSPACE_CHOOSE, chooseWorkspace);
  guarded(IPC_CHANNELS.WORKSPACE_LIST, () =>
    servicesSidecarClient.listWorkspaces()
  );
  guarded(IPC_CHANNELS.WORKSPACE_CURRENT, (event) => {
    const href = event.senderFrame?.url;
    const url = href && URL.parse(href);
    if (!url || isVideoWorkspaceUrl(url)) return null;
    const [id, duplicate] = url.searchParams.getAll("id");
    if (duplicate !== undefined || !workspaceIdValue(id)) return null;
    return ChatStartupTiming.measure("workspace-current", () =>
      windowRequest(
        event,
        "workspace_lookup_unavailable",
        () => servicesSidecarClient.findWorkspace(id),
        (_window, frameUrl) => frameUrl === href
      )
    );
  });
  guarded(
    IPC_CHANNELS.WORKSPACE_PUBLISH_EDITOR_SURFACES,
    (event, snapshot: unknown) =>
      options.publish_workspace_surfaces?.(event, snapshot) ?? false
  );
  guarded(
    IPC_CHANNELS.WORKSPACE_PUBLISH_AUTOMATION_SURFACES,
    (event, snapshot: unknown, activePageId: unknown, viewId?: unknown) => {
      if (
        !admittedWindow(event.sender) ||
        !browserTools.publish(event, snapshot, activePageId, viewId)
      )
        return false;
      if (typeof viewId === "number")
        void options
          .publish_workspace_surfaces?.(event, snapshot, viewId)
          .catch(() => false);
      return true;
    }
  );
  guarded(IPC_CHANNELS.WORKSPACE_RETIRE_VIEW, (event, viewId: unknown) => {
    if (
      !admittedWindow(event.sender) ||
      typeof viewId !== "number" ||
      !browserTools.retire(event, viewId)
    )
      return false;
    options.retire_workspace_surfaces?.(event, viewId);
    return true;
  });
  guarded(IPC_CHANNELS.WORKSPACE_CHOOSE, chooseWorkspace);
  guarded(IPC_CHANNELS.WORKSPACE_REOPEN, (_event, root: unknown) => {
    if (typeof root !== "string" || !root || Buffer.byteLength(root) > 4096)
      throw new Error("workspace_root_invalid");
    return servicesSidecarClient.reopenWorkspace(root);
  });
  guarded(IPC_CHANNELS.WORKSPACE_CREATE, async (_event, name: unknown) => {
    if (
      name !== undefined &&
      (typeof name !== "string" || Buffer.byteLength(name) > 4096)
    )
      throw new Error("workspace_name_invalid");
    return await rememberWorkspace(
      await servicesSidecarClient.createWorkspace(name)
    );
  });
  guarded(
    IPC_CHANNELS.WORKSPACE_PIN,
    (_event, id: unknown, pinned: unknown) => {
      if (!workspaceIdValue(id) || typeof pinned !== "boolean")
        throw new Error("workspace_pin_invalid");
      return servicesSidecarClient.pinWorkspace(id, pinned);
    }
  );
  guarded(IPC_CHANNELS.WORKSPACE_FORGET, async (_event, id: unknown) => {
    if (!workspaceIdValue(id)) throw new Error("workspace_id_invalid");
    const forget =
      options.forget_native_workspace ?? servicesSidecarClient.forgetWorkspace;
    const forgotten = forget(id);
    nativeChat.revokeWorkspace(id);
    try {
      await forgotten;
    } finally {
      nativeChat.revokeWorkspace(id);
    }
  });
  guarded(
    IPC_CHANNELS.WORKSPACE_SEARCH_PATHS,
    async (event, id: unknown, query: unknown) => {
      if (
        !workspaceIdValue(id) ||
        typeof query !== "string" ||
        Buffer.byteLength(query) > 4096 ||
        /\p{Cc}/u.test(query)
      )
        throw new Error("workspace_search_invalid");
      return await windowRequest(
        event,
        "workspace_read_unavailable",
        (signal) =>
          servicesSidecarClient.searchWorkspacePaths(id, query, signal)
      );
    }
  );
  guarded(
    IPC_CHANNELS.WORKSPACE_READ,
    async (event, id: unknown, relative: unknown, kind: unknown) => {
      if (
        !workspaceIdValue(id) ||
        typeof relative !== "string" ||
        Buffer.byteLength(relative) > 4096 ||
        (kind !== "text" &&
          kind !== "bytes" &&
          kind !== "directory" &&
          kind !== "svg-document")
      )
        throw new Error("workspace_read_invalid");
      return await windowRequest(
        event,
        "workspace_read_unavailable",
        async (signal) => {
          if (kind === "directory")
            return await servicesSidecarClient.readWorkspaceDirectory(
              id,
              relative,
              signal
            );
          if (kind === "svg-document")
            return await servicesSidecarClient.readWorkspaceSvgDocument(
              id,
              relative,
              signal
            );
          return await servicesSidecarClient.readWorkspaceFile(
            id,
            relative,
            kind,
            signal
          );
        }
      );
    }
  );
  guarded(
    IPC_CHANNELS.WORKSPACE_WRITE,
    async (
      event,
      id: unknown,
      relative: unknown,
      content: unknown,
      expectedMtime: unknown
    ) => {
      if (
        !workspaceIdValue(id) ||
        typeof relative !== "string" ||
        Buffer.byteLength(relative) > 4096 ||
        typeof content !== "string" ||
        (expectedMtime !== undefined &&
          (typeof expectedMtime !== "number" ||
            !Number.isFinite(expectedMtime)))
      )
        throw new Error("workspace_write_invalid");
      return await windowRequest(
        event,
        "workspace_write_unavailable",
        (signal, check) =>
          servicesSidecarClient.writeWorkspaceFile(
            id,
            relative,
            content,
            expectedMtime,
            signal,
            check
          )
      );
    }
  );

  async function windowRequest<T>(
    event: IpcMainInvokeEvent,
    unavailable: string,
    run: (signal: AbortSignal, check: () => void) => Promise<T>,
    owner?: (window: BrowserWindow, frameUrl: string) => boolean,
    onNavigation?: () => T,
    auxiliary?:
      | "voice-composer"
      | "voice-settings"
      | "follow-up-settings"
      | "model-settings"
  ): Promise<T> {
    const { sender, senderFrame: frame } = event;
    const window = BrowserWindow.fromWebContents(sender);
    const controller = new AbortController();
    function hasRole(owner: BrowserWindow) {
      const role = options.resolve_ipc_role(owner);
      return role === "main" || (auxiliary !== undefined && role === auxiliary);
    }
    const check = () => {
      if (
        controller.signal.aborted ||
        !window ||
        !frame ||
        sender.isDestroyed() ||
        frame !== sender.mainFrame ||
        !hasRole(window) ||
        !ipc_sender.isAllowed(frame.url, editorOrigin) ||
        (owner && !owner(window, frame.url))
      )
        throw new Error(unavailable);
    };
    check();
    const unwatch = ipc_sender.watchNavigation(sender, () =>
      controller.abort()
    );
    try {
      const result = await run(controller.signal, check);
      check();
      return result;
    } catch (error) {
      if (controller.signal.aborted && onNavigation) return onNavigation();
      throw error;
    } finally {
      unwatch();
    }
  }

  // Only the native subscription owner offers ChatGPT sign-in. Other launches
  // report it as not configured instead of reaching a retired sidecar route.
  const chatgptOAuth = options.native_chatgpt_oauth ?? unavailableChatGptOAuth;
  guarded(IPC_CHANNELS.CHATGPT_CONNECT, () => chatgptOAuth.connect());
  guarded(IPC_CHANNELS.CHATGPT_CANCEL, async () => {
    await chatgptOAuth.cancel();
  });
  guarded(IPC_CHANNELS.CHATGPT_STATUS, () => chatgptOAuth.status());
  guarded(IPC_CHANNELS.CHATGPT_SIGN_OUT, () => chatgptOAuth.signOut());
  guarded(
    IPC_CHANNELS.CHATGPT_CONNECTION_STATE,
    (_event, ...args: unknown[]): ChatGptSubscriptionChange => {
      if (args.length)
        throw new Error("Invalid ChatGPT connection state request.");
      const { phase, revision } =
        options.native_chatgpt_oauth?.connectionState() ?? {
          phase: "settled",
          revision: 0,
        };
      return { phase, revision };
    }
  );

  // Connect/Save is the explicit consent action. Background reads/metadata
  // consume the matching Main receipt and never mint network authority.
  function endpointRequest<T>(
    event: IpcMainInvokeEvent,
    run: (check: () => void) => Promise<T>
  ): Promise<T> {
    return windowRequest(
      event,
      "provider endpoint request denied",
      (_signal, check) => run(check),
      (_window, url) => ipc_sender.pathname(url) === "/desktop/settings",
      undefined,
      "model-settings"
    );
  }
  guarded(
    IPC_CHANNELS.PROVIDER_ENDPOINT_SET,
    (event, input: EndpointProviderConfig) =>
      endpointRequest(event, (check) =>
        agentProviderEndpointSettings().set(input, check)
      )
  );
  guarded(IPC_CHANNELS.PROVIDER_ENDPOINT_DELETE, (event, id: string) =>
    endpointRequest(event, (check) =>
      agentProviderEndpointSettings().remove(id, check)
    )
  );
  guarded(IPC_CHANNELS.PROVIDER_ENDPOINT_PROBE, (event, baseUrl: string) =>
    endpointRequest(event, (check) =>
      agentProviderEndpointSettings().probe(baseUrl, check)
    )
  );
  guarded(
    IPC_CHANNELS.PROVIDER_ENDPOINT_AUTHORIZATION,
    (event, id: string, baseUrl: string) =>
      endpointRequest(event, () =>
        agentProviderEndpointSettings().authorization(id, baseUrl)
      )
  );
  guarded(
    IPC_CHANNELS.PROVIDER_ENDPOINT_UPDATE_MODELS,
    (
      event,
      update: { id: string; base_url: string; models: ProbedEndpointModel[] }
    ) =>
      endpointRequest(event, (check) =>
        agentProviderEndpointSettings().updateModels(update, check)
      )
  );

  guarded(IPC_CHANNELS.WINDOW_SET_DOCUMENT_EDITED, (event, edited: boolean) => {
    // setDocumentEdited is macOS-only. On other platforms the
    // method exists but is a no-op — calling it is safe everywhere.
    // `dirtyState.set` dedups internally; if the flag is unchanged
    // we skip the native call too so per-keystroke IPC bursts on a
    // dirty doc don't ripple into BrowserWindow.fromWebContents.
    if (!dirtyState.set(event.sender.id, Boolean(edited))) return;
    BrowserWindow.fromWebContents(event.sender)?.setDocumentEdited(
      Boolean(edited)
    );
  });

  guarded(
    IPC_CHANNELS.WINDOW_SET_REPRESENTED_FILENAME,
    (event, filePath: string) => {
      BrowserWindow.fromWebContents(event.sender)?.setRepresentedFilename(
        String(filePath)
      );
    }
  );

  guarded(IPC_CHANNELS.WINDOW_CLOSE, (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  const globalHooksOwner = (
    event: IpcMainInvokeEvent,
    args: readonly unknown[] = []
  ) => {
    if (
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      event.sender.isDestroyed() ||
      args.length ||
      ipc_sender.pathname(event.senderFrame.url) !== "/desktop/settings" ||
      !admittedWindow(event.sender)
    )
      throw new Error("native_hooks_settings_denied");
    if (!options.global_hooks) throw new Error("native_hooks_unavailable");
    return options.global_hooks;
  };
  const personalization = options.personalization;
  const broadcastState = (channel: IpcChannel, state: unknown) => {
    for (const window of BrowserWindow.getAllWindows()) {
      try {
        if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
        const url = window.webContents.mainFrame.url;
        const pathname = ipc_sender.pathname(url);
        const role = options.resolve_ipc_role(window);
        if (
          role &&
          pathname &&
          ipc_sender.isAllowed(url, editorOrigin) &&
          ipc_admission.allows({
            role,
            pathname,
            channel,
          })
        ) {
          window.webContents.send(channel, state);
        }
      } catch {
        // A closing renderer cannot block the update in other workspaces.
      }
    }
  };
  guarded(IPC_CHANNELS.UPDATES_STATUS, (_event, ...args: unknown[]) => {
    if (args.length) throw new Error("Invalid update status request.");
    return options.updates?.status ?? { kind: "idle" };
  });
  guarded(IPC_CHANNELS.UPDATES_OPEN, (_event, ...args: unknown[]) => {
    if (args.length) throw new Error("Invalid update window request.");
    options.updates?.openFromHome();
  });
  options.updates?.onChange((status) =>
    broadcastState(IPC_CHANNELS.UPDATES_CHANGED, status)
  );
  options.native_chatgpt_oauth?.onChange(({ phase, revision }) =>
    broadcastState(IPC_CHANNELS.CHATGPT_CONNECTION_CHANGED, { phase, revision })
  );
  personalization?.onChange((state) =>
    broadcastState(IPC_CHANNELS.COMPOSER_PREDICTIONS_CHANGED, state)
  );
  personalization?.onPersonalizationChange((state) =>
    broadcastState(IPC_CHANNELS.PERSONALIZATION_CHANGED, state)
  );
  const voice = options.voice;
  const voiceUploads = new Map<
    WebContents,
    { id: string; controller: AbortController }
  >();
  function mutateVoice(
    event: IpcMainInvokeEvent,
    mutate: (check: () => void) => Promise<DesktopVoiceSettings>
  ) {
    return windowRequest(
      event,
      "voice_settings_unavailable",
      async (_signal, check) => {
        const state = await mutate(check);
        if (!isDesktopVoiceReady(state)) {
          for (const { controller } of voiceUploads.values())
            controller.abort();
        }
        broadcastState(IPC_CHANNELS.VOICE_SETTINGS_CHANGED, state);
        return state;
      },
      (_window, url) => ipc_sender.pathname(url) === "/desktop/settings",
      undefined,
      "voice-settings"
    );
  }
  guarded(IPC_CHANNELS.VOICE_SETTINGS_GET, (_event, ...args: unknown[]) => {
    if (!voice || args.length) throw new Error("voice_settings_unavailable");
    return voice.getSettings();
  });
  guarded(
    IPC_CHANNELS.VOICE_SETTINGS_UPDATE,
    (event, patch: unknown, ...args: unknown[]) => {
      if (!voice || args.length) throw new Error("voice_settings_unavailable");
      return mutateVoice(event, (check) => voice.updateSettings(patch, check));
    }
  );
  guarded(
    IPC_CHANNELS.VOICE_KEY_SAVE,
    (event, provider: unknown, key: unknown, ...args: unknown[]) => {
      if (!voice || args.length) throw new Error("voice_settings_unavailable");
      return mutateVoice(event, (check) => voice.saveKey(provider, key, check));
    }
  );
  guarded(IPC_CHANNELS.VOICE_KEY_REMOVE, (event, ...args: unknown[]) => {
    if (!voice || args.length) throw new Error("voice_settings_unavailable");
    return mutateVoice(event, (check) => voice.removeKey(check));
  });
  guarded(IPC_CHANNELS.VOICE_CANCEL, (event, id: unknown) => {
    const upload = voiceUploads.get(event.sender);
    if (upload && upload.id === id) upload.controller.abort();
  });
  guarded(IPC_CHANNELS.VOICE_TRANSCRIBE, async (event, request: unknown) => {
    if (!voice) return { ok: false, error: "unavailable" } as const;
    if (
      typeof request !== "object" ||
      !request ||
      !("id" in request) ||
      typeof request.id !== "string" ||
      request.id.length === 0 ||
      request.id.length > 64
    )
      return { ok: false, error: "invalid_audio" } as const;
    const sender = event.sender;
    if (voiceUploads.has(sender))
      return { ok: false, error: "unavailable" } as const;
    const controller = new AbortController();
    voiceUploads.set(sender, { id: request.id, controller });
    try {
      return await windowRequest(
        event,
        "voice_transcription_unavailable",
        (signal) =>
          voice.transcribe(
            request,
            AbortSignal.any([signal, controller.signal])
          ),
        (_window, url) =>
          ipc_admission.isVoiceComposer(ipc_sender.pathname(url)),
        undefined,
        "voice-composer"
      );
    } catch {
      return { ok: false, error: "cancelled" } as const;
    } finally {
      voiceUploads.delete(sender);
    }
  });
  const chatImageGeneration = options.chat_image_generation;
  const readChatImageAvailability = async (
    owner: NonNullable<typeof chatImageGeneration>
  ): Promise<Omit<DesktopChatImageGenerationSettings, "provider">> => {
    const [availableProviders, chatgptSubscription] = await Promise.all([
      owner.availableProviders().catch(() => []),
      owner.chatgptSubscription?.().catch(() => undefined),
    ]);
    return {
      availableProviders,
      ...(chatgptSubscription && { chatgptSubscription }),
    };
  };
  guarded(
    IPC_CHANNELS.CHAT_IMAGE_GENERATION_GET,
    async (_event, ...args: unknown[]) => {
      if (args.length)
        throw new Error("chat_image_generation_provider_invalid");
      if (!chatImageGeneration) return null;
      const availability = await readChatImageAvailability(chatImageGeneration);
      const provider =
        chatImageGeneration.preferences.getImageGenerationProvider();
      return {
        provider:
          provider === "chatgpt-subscription" &&
          !availability.chatgptSubscription
            ? null
            : provider,
        ...availability,
      };
    }
  );
  guarded(
    IPC_CHANNELS.CHAT_IMAGE_GENERATION_SET,
    (event, provider: unknown, ...args: unknown[]) => {
      if (args.length || !isDesktopChatImageGenerationPreference(provider))
        throw new Error("chat_image_generation_provider_invalid");
      if (!chatImageGeneration)
        throw new Error("chat_image_generation_unavailable");
      return windowRequest(
        event,
        "chat_image_generation_settings_denied",
        async (_signal, check) => {
          const availability =
            await readChatImageAvailability(chatImageGeneration);
          const eligible =
            provider === "chatgpt-subscription"
              ? availability.chatgptSubscription?.ready === true
              : provider === null ||
                provider === "auto" ||
                availability.availableProviders.includes(provider);
          if (!eligible)
            throw new Error("chat_image_generation_provider_unavailable");
          await chatImageGeneration.preferences.setImageGenerationProvider(
            provider,
            check
          );
          return { provider, ...availability };
        },
        (_window, url) => ipc_sender.pathname(url) === "/desktop/settings"
      );
    }
  );

  guarded(IPC_CHANNELS.PERSONALIZATION_GET, (_event, ...args: unknown[]) => {
    if (args.length) throw new Error("personalization_preference_invalid");
    if (!personalization) throw new Error("personalization_unavailable");
    return personalization.getPersonalization();
  });
  guarded(
    IPC_CHANNELS.PERSONALIZATION_SET,
    (event, change: unknown, ...args: unknown[]) => {
      if (args.length || !isPersonalizationChange(change))
        throw new Error("personalization_preference_invalid");
      if (!personalization) throw new Error("personalization_unavailable");
      return windowRequest(
        event,
        "personalization settings denied",
        (signal, check) =>
          personalization.setPersonalization(change, check, signal),
        (_window, url) => ipc_sender.pathname(url) === "/desktop/settings",
        undefined,
        "followUpBehavior" in change ? "follow-up-settings" : undefined
      );
    }
  );
  guarded(
    IPC_CHANNELS.COMPOSER_PREDICTIONS_GET,
    (_event, ...args: unknown[]) => {
      if (args.length)
        throw new Error("composer_predictions_preference_invalid");
      if (!personalization) throw new Error("composer_predictions_unavailable");
      return personalization.get();
    }
  );
  guarded(
    IPC_CHANNELS.COMPOSER_PREDICTIONS_SET,
    (event, enabled: unknown, ...args: unknown[]) => {
      if (typeof enabled !== "boolean" || args.length)
        throw new Error("composer_predictions_preference_invalid");
      if (!personalization) throw new Error("composer_predictions_unavailable");
      return windowRequest(
        event,
        "composer predictions settings denied",
        (signal, check) => personalization.set(enabled, check, signal),
        (_window, url) => ipc_sender.pathname(url) === "/desktop/settings"
      );
    }
  );
  const inspectGlobalHooks = (
    event: IpcMainInvokeEvent,
    ...args: unknown[]
  ) => {
    const owner = globalHooksOwner(event, args);
    return windowRequest(
      event,
      "global config read denied",
      () => owner.configuration(),
      (_window, url) => ipc_sender.pathname(url) === "/desktop/settings"
    );
  };
  guarded(IPC_CHANNELS.GLOBAL_HOOKS_INSPECT, inspectGlobalHooks);
  guarded(IPC_CHANNELS.GLOBAL_HOOKS_RELOAD, inspectGlobalHooks);
  guarded(
    IPC_CHANNELS.GLOBAL_HOOKS_OPEN_CONFIG,
    async (event, ...args: unknown[]) => {
      const owner = globalHooksOwner(event, args);
      return windowRequest(
        event,
        "global config open denied",
        async (signal, check) => {
          const file = await owner.ensureConfig(check, signal);
          check();
          if (await shell.openPath(file))
            throw new Error("native_hooks_open_config_failed");
        },
        (_window, url) => ipc_sender.pathname(url) === "/desktop/settings"
      );
    }
  );
  guarded(
    IPC_CHANNELS.GLOBAL_HOOKS_REVIEW,
    async (event, id: unknown, revision: unknown, ...args: unknown[]) => {
      const owner = globalHooksOwner(event, args);
      if (
        typeof id !== "string" ||
        id.length > 256 ||
        typeof revision !== "string" ||
        !/^[a-f0-9]{64}$/.test(revision)
      )
        throw new Error("native_hook_review_invalid");
      const review = await owner.reviewConfigured(id, revision);
      const window = admittedWindow(event.sender);
      if (!window) throw new Error("native_hooks_settings_denied");
      const hook = review.definition;
      const result = await dialog.showMessageBox(window, {
        type: "warning",
        message: `Trust global hook “${hook.id}”?`,
        detail: `${hook.event}${hook.tool ? ` · ${hook.tool}` : ""}\n${hook.executable}\nArguments: ${JSON.stringify(hook.arguments)}\nApplies to every workspace, within each task's read-only scope; no network. Timeout: ${hook.timeoutMs} ms. ${hook.mode === "required" ? "Failure blocks dependent work." : "Failures are recorded."} New connections use the trusted definition; existing work retains its captured hooks.`,
        buttons: ["Cancel", "Trust hook"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      globalHooksOwner(event);
      if (result.response !== 1) return null;
      await owner.trust(review);
      return inspectGlobalHooks(event);
    }
  );

  guarded(IPC_CHANNELS.WINDOW_OPEN_SETTINGS, (event, ...args: unknown[]) => {
    // Only the admitted top-level Desktop document can request this action.
    // Main owns the Settings URL and accepts only a known section.
    if (
      event.sender.isDestroyed() ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      throw new Error("settings window request denied");
    }
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (
      owner &&
      options.resolve_ipc_role(owner) === "voice-composer" &&
      (args.length !== 1 || args[0] !== "voice")
    )
      throw new Error("settings window request denied");
    if (args.length === 0) return options.open_settings();
    if (args.length === 1 && (args[0] === "models" || args[0] === "voice"))
      return options.open_settings(args[0]);
    throw new Error("settings window request denied");
  });

  guarded(IPC_CHANNELS.WINDOW_OPEN_TOOLS, (_event, ...args: unknown[]) => {
    if (args.length !== 0) throw new Error("tools window request denied");
    options.open_tools();
  });

  const projects = options.projects;
  guarded(IPC_CHANNELS.PROJECTS, (event, ...args: unknown[]) => {
    const parent = admittedWindow(event.sender);
    if (!projects || !parent) throw new Error("Projects are unavailable.");
    const [action, id] = args;
    const home = (_window: BrowserWindow, href: string) =>
      isDesktopHomePath(new URL(href).pathname);
    if (action === "list" && args.length === 1)
      return windowRequest(
        event,
        "Projects are unavailable.",
        () => projects.list(),
        home
      );
    if (
      action !== "open-recent" ||
      args.length !== 2 ||
      typeof id !== "string" ||
      !/^[a-f0-9]{64}$/.test(id)
    )
      throw new Error("Invalid project request.");
    return windowRequest<DesktopProjectOpenResult>(
      event,
      "Projects are unavailable.",
      async (_signal, check) => {
        const outcome = await projects.open(parent, { recentId: id }, check);
        if (outcome.kind === "cancelled") return outcome;
        if (outcome.kind !== "opened")
          return {
            kind: "failed",
            message: localOpenFailureMessage(outcome, "project"),
          };
        return {
          kind: "opened",
          href: DesktopProjects.href(outcome.destination),
          requiresFullLoad: outcome.destination.kind === "film",
        };
      },
      home,
      () => ({ kind: "cancelled" })
    );
  });

  guarded(IPC_CHANNELS.VIDEO_PROJECTS, (event, ...args: unknown[]) => {
    const video = options.video_projects;
    const parent = admittedWindow(event.sender);
    if (!projects || !video || !parent)
      throw new Error("Video projects are unavailable.");
    const [action, id, frame] = args;
    const projectUrl = (
      outcome: LocalOpenOutcome<DesktopProjects.Destination>
    ): LocalOpenOutcome<string> =>
      outcome.kind === "opened"
        ? {
            kind: "opened",
            destination: DesktopProjects.href(outcome.destination),
          }
        : outcome;
    return windowRequest<unknown>(
      event,
      "Video projects are unavailable outside the Videos tab.",
      async (signal, check) => {
        if (action === "list-examples" && args.length === 1)
          return projects.listExamples(parent, signal, check);
        if (
          action === "create-example" &&
          args.length === 2 &&
          typeof id === "string" &&
          id.length <= 128 &&
          /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)
        )
          return projectUrl(
            await projects.select(
              parent,
              { example: id, signal },
              check,
              "film"
            )
          );
        if (action === "list" && args.length === 1) {
          const rows = await projects.list();
          check();
          return Promise.all(
            rows
              .filter((entry) => entry.kind === "film")
              .map(async ({ id, name, path }) => ({
                id,
                name,
                path,
                hasCover: await video.covers.hasCover(id),
              }))
          );
        }
        if ((action === "create" || action === "open") && args.length === 1)
          return projectUrl(
            await projects.select(parent, action, check, "film")
          );
        if (typeof id === "string" && /^[a-f0-9]{64}$/.test(id)) {
          if (args.length === 2) {
            if (action === "open-recent")
              return projectUrl(
                await projects.open(parent, { recentId: id }, check, "film")
              );
            if (action === "remove-recent") {
              const rows = await projects.list();
              check();
              if (
                rows.some((entry) => entry.id === id && entry.kind === "film")
              )
                return projects.removeRecent(id, check);
              return { removed: false };
            }
            if (action === "load-cover")
              return video.covers.load(event.sender, id, signal, check);
            if (action === "cancel-cover-frame")
              return video.covers.cancel(event.sender, id);
          }
          if (
            action === "cover-frame" &&
            args.length === 3 &&
            typeof frame === "number" &&
            Number.isSafeInteger(frame) &&
            frame >= 0 &&
            frame <= 0xffffffff
          )
            return video.covers.frame(event.sender, id, frame, signal, check);
        }
        throw new Error("Invalid video project request.");
      },
      (window, href) =>
        video.admits(window) && isVideoProjectsPage(new URL(href)),
      action === "load-cover" || action === "cover-frame"
        ? () => null
        : action === "create" ||
            action === "create-example" ||
            action === "open" ||
            action === "open-recent"
          ? () => ({ kind: "cancelled" })
          : undefined
    );
  });

  guarded(
    IPC_CHANNELS.WINDOW_COMPLETE_ONBOARDING,
    async (event, workspaceId?: string) => {
      const senderUrl = event.senderFrame?.url;
      if (ipc_sender.pathname(senderUrl) !== "/desktop/onboarding") {
        throw new Error(
          "onboarding completion is only available to onboarding"
        );
      }
      if (
        workspaceId !== undefined &&
        (typeof workspaceId !== "string" ||
          workspaceId.length === 0 ||
          workspaceId.length > 1024)
      ) {
        throw new Error("invalid onboarding workspace id");
      }
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || !options.on_onboarding_complete) {
        throw new Error("onboarding completion is unavailable");
      }
      await options.on_onboarding_complete({
        window,
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
      });
    }
  );

  // GRIDA-SEC-005 — one global Grida-account sign-out transition. Only the
  // Settings account surface may request it; the controller additionally
  // validates current app role and resolves dirty auxiliary windows before
  // the shared cookie session changes.
  guarded(IPC_CHANNELS.ACCOUNT_SIGN_OUT, async (event) => {
    const senderUrl = event.senderFrame?.url;
    if (ipc_sender.pathname(senderUrl) !== "/desktop/settings") {
      throw new Error("account sign-out is only available from Settings");
    }
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || !options.on_account_sign_out) {
      throw new Error("account sign-out is unavailable");
    }
    await options.on_account_sign_out({ window });
  });

  guarded(IPC_CHANNELS.ACCOUNT_START_SIGN_IN, async () => {
    if (!options.start_account_sign_in)
      throw new Error("account sign-in is unavailable");
    await options.start_account_sign_in();
  });
  guarded(IPC_CHANNELS.ACCOUNT_OPEN, async () => {
    if (!options.open_account) throw new Error("account window is unavailable");
    await options.open_account();
  });
  guarded(IPC_CHANNELS.ACCOUNT_OPEN_ORGANIZATION_SETUP, async () => {
    if (!options.open_organization_setup)
      throw new Error("organization setup is unavailable");
    await options.open_organization_setup();
  });

  const workbench = options.workbench_services;
  guarded(IPC_CHANNELS.ACCOUNT_PROFILE, (event) => {
    if (!workbench) throw new Error("account_unavailable");
    return windowRequest(event, "account_unavailable", (signal) =>
      workbench.profile(signal)
    );
  });
  guarded(IPC_CHANNELS.ACCOUNT_BILLING_SUMMARY, (event) => {
    if (!workbench) throw new Error("summary_failed");
    return windowRequest(event, "summary_failed", (signal) =>
      workbench.billingSummary(signal)
    );
  });
  guarded(IPC_CHANNELS.LIBRARY_PAGE, (event, input: unknown) => {
    if (!workbench) throw new Error("library_page_unavailable");
    return windowRequest(event, "library_page_unavailable", (signal) =>
      workbench.libraryPage(input, signal)
    );
  });
  guarded(IPC_CHANNELS.LIBRARY_ATTACHMENT, (event, id: unknown) => {
    if (!workbench) throw new Error("library_image_unavailable");
    return windowRequest(event, "library_image_unavailable", (signal) =>
      workbench.libraryAttachment(id, signal)
    );
  });
  guarded(
    IPC_CHANNELS.LIBRARY_PREVIEW,
    (event, id: unknown, sha256?: unknown) => {
      if (!workbench) throw new Error("library_preview_unavailable");
      if (sha256 !== undefined && typeof sha256 !== "string")
        throw new Error("library_preview_unavailable");
      return windowRequest(event, "library_preview_unavailable", (signal) =>
        workbench.libraryPreview(id, signal, sha256)
      );
    }
  );
  guarded(IPC_CHANNELS.GG_ENSURE_SESSION, (event) => {
    if (!workbench) throw new Error("gateway_grant_unavailable");
    return windowRequest(event, "gateway_grant_unavailable", (signal) =>
      workbench.ensureGateway(signal)
    );
  });
  guarded(IPC_CHANNELS.GG_CLEAR_SESSION, () => {
    if (!workbench) throw new Error("gateway_grant_unavailable");
    return workbench.clearGateway();
  });
  guarded(IPC_CHANNELS.GG_SESSION_STATUS, () => {
    if (!workbench) throw new Error("gateway_grant_unavailable");
    return workbench.gatewayStatus();
  });

  guarded(IPC_CHANNELS.DIALOG_CONFIRM, async (event, opts: ConfirmOptions) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const options = {
      type: "question" as const,
      message: opts.message,
      detail: opts.detail,
      buttons: opts.buttons,
      defaultId: opts.default_id,
      cancelId: opts.cancel_id,
    };
    const result = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options);
    return result.response;
  });

  guarded(IPC_CHANNELS.DIALOG_OPEN, async (event, opts: OpenDialogOptions) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const options = {
      defaultPath: opts.default_path,
      filters: opts.filters,
      properties: opts.properties,
    };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled) return null;
    return result.filePaths;
  });

  guarded(
    IPC_CHANNELS.DIALOG_SAVE_AS,
    async (event, opts: SaveDialogOptions) => {
      const window = BrowserWindow.fromWebContents(event.sender);
      const options = {
        defaultPath: opts.default_path,
        filters: opts.filters,
      };
      const result = window
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return null;
      return result.filePath;
    }
  );

  guarded(IPC_CHANNELS.SHELL_OPEN_EXTERNAL, async (_event, url: string) => {
    if (typeof url !== "string" || !isSafeExternalUrl(url)) {
      throw new Error(
        `[grida] refused to open url: ${String(url).slice(0, 64)}`
      );
    }
    await shell.openExternal(url);
  });

  guarded(
    IPC_CHANNELS.SHELL_SHOW_ITEM_IN_FOLDER,
    (_event, filePath: string) => {
      if (typeof filePath !== "string" || filePath.length === 0) {
        throw new Error(
          `[grida] refused to reveal path: ${String(filePath).slice(0, 64)}`
        );
      }
      // `path.resolve` normalises `..` and treats the input as
      // already-absolute when it is; we never join against the
      // main process's cwd implicitly. If the path doesn't exist,
      // the OS silently opens the parent or no-ops.
      shell.showItemInFolder(path.resolve(filePath));
    }
  );

  // GRIDA-SEC-004 — recents stores path metadata. Opening a file has its
  // own trusted native admission.
  function guardedRecent<A extends unknown[], R>(
    channel: IpcChannel,
    operation: (...args: A) => Promise<R>
  ): void {
    guarded(channel, async ({ sender, senderFrame: frame }, ...args: A) => {
      const url = frame?.url;
      let revoked = false;
      const requireCurrent = () => {
        if (
          revoked ||
          !frame ||
          sender.isDestroyed() ||
          frame !== sender.mainFrame ||
          frame.url !== url ||
          !admittedWindow(sender)
        ) {
          throw new Error("recent_files_unavailable");
        }
      };
      requireCurrent();
      const unwatch = ipc_sender.watchNavigation(sender, () => {
        revoked = true;
      });
      try {
        const result = await operation(...args);
        requireCurrent();
        return result;
      } catch {
        throw new Error("recent_files_unavailable");
      } finally {
        unwatch();
      }
    });
  }
  function recentPath(value: unknown): string {
    if (
      typeof value !== "string" ||
      !path.isAbsolute(value) ||
      value.includes("\0") ||
      Buffer.byteLength(value, "utf8") > 4096
    ) {
      throw new Error("recent_file_path_invalid");
    }
    return value;
  }
  function recentFiles() {
    if (!options.recent_files) throw new Error("recent_files_unavailable");
    return options.recent_files;
  }
  guardedRecent(IPC_CHANNELS.RECENT_LIST, () => recentFiles().list());
  guardedRecent(IPC_CHANNELS.RECENT_TOUCH, (filePath: unknown) =>
    recentFiles().touch(recentPath(filePath))
  );
  guardedRecent(
    IPC_CHANNELS.RECENT_PIN,
    (filePath: unknown, pinned: unknown) => {
      if (typeof pinned !== "boolean")
        throw new Error("recent_file_pin_invalid");
      return recentFiles().pin(recentPath(filePath), pinned);
    }
  );
  guardedRecent(IPC_CHANNELS.RECENT_FORGET, (filePath: unknown) =>
    recentFiles().forget(recentPath(filePath))
  );

  // GRIDA-SEC-004 — durable media operations are path-free and admitted only
  // from the exact main-role `/desktop/tools` surface. `DesktopMediaHost`
  // resolves opaque ids and keeps every native path on this side of IPC.
  guarded(IPC_CHANNELS.MEDIA_LIST, () => mediaHost.list());
  guarded(IPC_CHANNELS.MEDIA_READ, (_event, id: string) => mediaHost.read(id));
  guarded(IPC_CHANNELS.MEDIA_SAVE_COPY, (event, id: unknown) => {
    const { sender, senderFrame: frame } = event;
    const window = admittedWindow(sender);
    if (!window || !frame || typeof id !== "string")
      throw new Error("media-save-copy-unavailable");
    let revoked = false;
    const requireCurrent = () => {
      if (
        revoked ||
        sender.isDestroyed() ||
        sender.isLoadingMainFrame() ||
        frame !== sender.mainFrame ||
        admittedWindow(sender) !== window ||
        !ipc_sender.isAllowed(frame.url, editorOrigin) ||
        ipc_sender.pathname(frame.url) !== "/desktop/tools"
      )
        throw new Error("media-save-copy-unavailable");
    };
    requireCurrent();
    const unwatch = ipc_sender.watchNavigation(sender, () => {
      revoked = true;
    });
    return mediaHost
      .saveCopy(
        id,
        async (fileName, extension) => {
          const result = await dialog.showSaveDialog(window, {
            title: "Save a copy",
            defaultPath: fileName,
            filters: [{ name: "Media file", extensions: [extension.slice(1)] }],
          });
          return result.canceled || !result.filePath ? null : result.filePath;
        },
        requireCurrent
      )
      .finally(unwatch);
  });
  guarded(IPC_CHANNELS.MEDIA_REVEAL, async (_event, id: string) => {
    await mediaHost.reveal(id);
  });
  guarded(IPC_CHANNELS.MEDIA_OPEN_FOLDER, async () => {
    await mediaHost.openFolder();
  });

  guarded(IPC_CHANNELS.WINDOW_NAVIGATION_STATE, (event) =>
    computeNavigationState(event.sender, editorOrigin)
  );

  guarded(IPC_CHANNELS.WINDOW_NAVIGATION_BACK, (event) => {
    const history = event.sender.navigationHistory;
    if (desktopNavigationTarget(history, -1, editorOrigin))
      history.goToOffset(-1);
  });

  guarded(IPC_CHANNELS.WINDOW_NAVIGATION_FORWARD, (event) => {
    const history = event.sender.navigationHistory;
    if (desktopNavigationTarget(history, 1, editorOrigin))
      history.goToOffset(1);
  });

  guarded(
    IPC_CHANNELS.HOST_APPS_RESOLVE_PREFERRED,
    async (
      _event,
      opts: { workspace_id: string; preferred_apps?: readonly unknown[] }
    ) => {
      await findWorkspaceOrThrow(opts.workspace_id);
      const preferred =
        opts.preferred_apps === undefined
          ? allHostAppIds()
          : parsePreferredApps(opts.preferred_apps);
      // Resolve after workspace validation so stale workspace ids fail
      // instead of returning app availability for an impossible action.
      return await resolvePreferredHostApps(preferred);
    }
  );

  guarded(
    IPC_CHANNELS.HOST_APPS_OPEN_WORKSPACE,
    async (_event, opts: { workspace_id: string; app_id: string }) => {
      if (!isHostAppId(opts.app_id)) {
        throw new Error(`unknown host app: ${opts.app_id}`);
      }
      const workspace = await findWorkspaceOrThrow(opts.workspace_id);
      await openWorkspaceInHostApp(opts.app_id, workspace);
    }
  );

  // GRIDA-SEC-004: move a workspace entry (file or folder) to the OS
  // trash. The workspace is resolved from its id through the sidecar
  // (same as host-apps), and `trashWorkspaceEntry` re-validates that
  // `relPath` lands inside the workspace root (and isn't the root itself)
  // before the native `shell.trashItem`. The renderer never passes a raw
  // absolute path, so a compromised renderer can't trash entries outside
  // an opened workspace.
  guarded(
    IPC_CHANNELS.WORKSPACE_TRASH_ENTRY,
    async (_event, opts: { workspace_id: string; rel_path: string }) => {
      const workspace = await findWorkspaceOrThrow(opts.workspace_id);
      await trashWorkspaceEntry(workspace, opts.rel_path);
    }
  );

  // GRIDA-SEC-004: human-interactive terminal. The PTY spawn cwd is the
  // workspace root resolved from the sidecar registry — the renderer
  // only ever names a workspace id, never a raw path. The PTY host
  // additionally binds each terminal to its creating WebContents (see
  // terminal-host.ts), so these guarded channels are the only way in.
  guarded(
    IPC_CHANNELS.TERMINAL_CREATE,
    async (
      event,
      opts: { id: string; workspace_id: string; cols: number; rows: number }
    ) => {
      const workspace = await findWorkspaceOrThrow(opts.workspace_id);
      await createTerminal(event.sender, {
        id: opts.id,
        cwd: workspace.root,
        cols: opts.cols,
        rows: opts.rows,
      });
    }
  );

  guarded(
    IPC_CHANNELS.TERMINAL_WRITE,
    (event, opts: { id: string; data: string }) => {
      writeTerminal(event.sender, opts.id, opts.data);
    }
  );

  guarded(
    IPC_CHANNELS.TERMINAL_RESIZE,
    (event, opts: { id: string; cols: number; rows: number }) => {
      resizeTerminal(event.sender, opts.id, opts.cols, opts.rows);
    }
  );

  guarded(IPC_CHANNELS.TERMINAL_KILL, (event, id: string) => {
    killTerminal(event.sender, id);
  });

  // Workspace file-change watcher. The watch root is the
  // workspace root resolved host-side from the sidecar registry; the
  // renderer only names a workspace id (never a raw path), exactly like
  // TERMINAL_CREATE and WORKSPACE_TRASH_ENTRY. The watcher host binds each
  // subscription to its creating WebContents (push + kill-on-close).
  guarded(
    IPC_CHANNELS.WORKSPACE_SUBSCRIBE_CHANGES,
    async (event, opts: { id: string; workspace_id: string }) => {
      const workspace = await findWorkspaceOrThrow(opts.workspace_id);
      await subscribeWorkspaceChanges(event.sender, {
        id: opts.id,
        root: workspace.root,
        workspaceId: opts.workspace_id,
      });
    }
  );

  guarded(IPC_CHANNELS.WORKSPACE_UNSUBSCRIBE_CHANGES, (_event, id: string) => {
    unsubscribeWorkspaceChanges(id);
  });
  return browserHost;
}

async function findWorkspaceOrThrow(workspaceId: string) {
  const workspace = await servicesSidecarClient.findWorkspace(workspaceId);
  if (!workspace) throw new Error(`workspace not found: ${workspaceId}`);
  return workspace;
}

function workspaceIdValue(id: unknown): id is string {
  return typeof id === "string" && /^[a-f0-9]{16}$/.test(id);
}

function parsePreferredApps(raw: readonly unknown[]): HostAppId[] {
  const ids: HostAppId[] = [];
  for (const item of raw) {
    if (typeof item === "string" && isHostAppId(item)) ids.push(item);
  }
  return ids;
}

/** Resolve the exact history step that this Desktop window can take. */
function desktopNavigationTarget(
  history: WebContents["navigationHistory"],
  offset: -1 | 1,
  editorOrigin: string
): string | null {
  // Chromium's goBack/goForward may skip intervening entries. Use the same
  // exact offset for the snapshot and the action, and recheck it on invoke.
  if (!history.canGoToOffset(offset)) return null;
  const url = history.getEntryAtIndex(history.getActiveIndex() + offset)?.url;
  return url && ipc_sender.isAllowed(url, editorOrigin) ? url : null;
}

function computeNavigationState(
  wc: WebContents,
  editorOrigin: string
): NavigationState {
  const history = wc.navigationHistory;
  const back = desktopNavigationTarget(history, -1, editorOrigin);
  const forward = desktopNavigationTarget(history, 1, editorOrigin);
  const home = `${editorOrigin}/desktop/welcome`;
  return {
    can_go_back: back !== null,
    can_go_forward: forward !== null,
    ...(back === home && { back_destination: "home" }),
    ...(forward === home && { forward_destination: "home" }),
  };
}

/**
 * Wire a window's webContents navigation events to the renderer.
 * Called once per `BrowserWindow` at creation time (see
 * `desktop/src/window.ts::create_main_window`).
 *
 * `did-navigate` fires on full-page loads; `did-navigate-in-page`
 * fires on SPA pushState/replaceState from Next.js client routing.
 * Both invalidate the back/forward state, so both push a fresh
 * snapshot to the renderer via `WINDOW_NAVIGATION_CHANGED`. The
 * renderer's preload fans out to React subscribers from there.
 *
 * The send is guarded by `isDestroyed()` because the event handlers
 * stay attached until the webContents is torn down, and Electron can
 * deliver a final event after the renderer process has gone away
 * (Chromium's teardown ordering is not deterministic).
 */
export function attachNavigationEvents(
  window: BrowserWindow,
  editorOrigin: string
): void {
  const wc = window.webContents;
  let last: NavigationState | null = null;
  let lastUrl: string | undefined;
  const publish = () => {
    if (wc.isDestroyed()) return;
    const next = computeNavigationState(wc, editorOrigin);
    const url = wc.getURL();
    // Route subscribers also revoke document-scoped owners. Publish a URL
    // change even when the back/forward booleans happen to remain identical.
    if (
      last &&
      lastUrl === url &&
      last.can_go_back === next.can_go_back &&
      last.can_go_forward === next.can_go_forward &&
      last.back_destination === next.back_destination &&
      last.forward_destination === next.forward_destination
    ) {
      return;
    }
    last = next;
    lastUrl = url;
    wc.send(IPC_CHANNELS.WINDOW_NAVIGATION_CHANGED, next);
  };
  wc.on("did-navigate", publish);
  wc.on("did-navigate-in-page", publish);
}
