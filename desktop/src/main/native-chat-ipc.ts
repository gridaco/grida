// GRIDA-SEC-004 — native chat attachments and delivery belong to the admitted frame.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from "electron";
import type { WorkspaceDirectoryIdentity } from "@grida/daemon/server";
import type { WorkspaceMediaGrant } from "./workspace-media-registry";
import type { NativeNestedDeckGrant } from "./native-workspace-catalog";
import {
  NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES,
  NATIVE_CHAT_GENERATED_VIDEO_MAX_BYTES,
  NATIVE_CHAT_MAX_SESSION_ATTACHMENTS,
  NativeEditorSelection,
  NativeEditorSurfaces,
  NativeEditorSvgText,
  type NativeEditorSurfaceSnapshot,
} from "@grida/desktop-bridge";
import { NativeEditorSvgReplies } from "./native-editor-svg-replies";
import { NativeDocumentIdentityBusy } from "./native-document-files";
import { NativeToolImages } from "./native-tool-images";
import type { DesktopMediaHost } from "./media-host";
import type { NativeChatOutputs } from "./native-chat-outputs";
import { NativeAttachmentBatch } from "./native-attachment-batch";
import type {
  DesktopComposerPredictionSettings,
  NativeChatAcceptance,
  NativeChatSkill,
  NativeChatAttachment,
  NativeChatApproval,
  NativeChatBackgroundProcess,
  NativeChatCatalogEntry,
  NativeChatLifecycleOutcome,
  NativeChatCommand,
  NativeChatCommandResult,
  NativeChatCompactionAdmission,
  NativeChatControlReceipt,
  NativeChatEffort,
  NativeChatDraftCheckpoint,
  NativeChatGoalObservation,
  NativeChatGoalReceipt,
  NativeChatImageArtifact,
  NativeChatLibrarySelection,
  NativeChatArtifactSaveResult,
  NativeChatControlResult,
  NativeChatObservation,
  NativeChatOperatingRegime,
  NativeChatPermissionState,
  NativeChatPermissionReview,
  NativeChatPage,
  NativeChatProfileCatalog,
  NativeChatProfileSelection,
  NativeChatQuestion,
  NativeChatQuestionAnswer,
  NativeChatSingleQuestionAnswer,
  NativeChatQueueChange,
  NativeChatQueueCheckoutRequest,
  NativeChatQueuePage,
  NativeChatQueueReceipt,
  NativeChatReadiness,
  NativeChatStartupResult,
  NativeChatRevisionReceipt,
  NativeChatRevisionTarget,
  NativeChatSideAttachment,
  NativeChatSnapshot,
  NativeChatSpeed,
  NativeChatTurnSummary,
  NativeChatTurnCapabilities,
  NativeChatUpdate,
  NativeWelcomeTurnCapabilities,
  NativeEditorObservation,
  NativeHookInfo,
  NativeHookInspection,
} from "@grida/desktop-bridge";
import { IPC_CHANNELS } from "../bridge/contract";
import { DesktopGatewayGrantUnavailable } from "./account-session";
import { ipc_sender } from "./ipc-sender";
import { KeyedSerialQueue } from "./keyed-serial-queue";
import { ChatStartupTiming } from "./chat-startup-timing";
import type {
  NativeAgentChat,
  NativeChatSession,
  NativeLibrarySelectionReview,
  NativeQuestionReview,
} from "./native-agent-chat";
import { configurationErrorMessage } from "./native-agent-config";
import type { NativeApprovalReview } from "./native-agent-permissions";
import {
  NativeAgentGoals,
  type NativeGoalInspection,
} from "./native-agent-goals";
import type { NativeSideChat } from "./native-agent-side-chats";
import type {
  NativeEditorSurfaceLease,
  NativeEditorSurfaceSelection,
} from "./native-editor-surfaces";
import { NativeAgentDeletion } from "./native-agent-deletion";
import { NativeAgentRevisions } from "./native-agent-revisions";
import { RetainedFileExport } from "./retained-file-export";
import { NativeChatProfiles } from "./native-chat-profiles";
import {
  validateSpeed,
  type NativeChatSelections,
} from "./native-chat-selections";
import type { DesktopBrowserTools } from "./desktop-browser-tools";

const MAX_ATTACHMENTS = NATIVE_CHAT_MAX_SESSION_ATTACHMENTS;
const MAX_ARCHIVE_UNDOS = 16;
const ARCHIVE_UNDO_TTL_MS = 60_000;
const MAX_OBSERVATIONS = 16;
const MAX_REVIEWS = 16;
const MAX_SUBSCRIPTIONS = 8;
const MAX_UPDATE_BYTES = 8 * 1024;
const MAX_DELIVERY_BYTES = 1024 * 1024;
const MAX_DELIVERY_CHUNKS = 4096;
const TOKEN = /^[a-f0-9-]{36}$/;
const PERMISSION_REVIEW_TTL_MS = 5 * 60_000;
const WELCOME_PERMISSION_UNVERIFIED = new Set([
  "native_agent_request_timeout",
  "native_agent_disconnected",
  "native_agent_input_failed",
  "native_agent_output_failed",
  "native_agent_invalid_response",
  "native_chat_permission_mode_invalid_response",
  "sqlite_commit_unconfirmed",
  "store_task_interrupted",
  "control_worker_interrupted",
]);

export type NativeChatWindowTarget =
  | Readonly<{ session: NativeChatSession; profileId?: string }>
  | Readonly<{
      draftId: string;
      checkpoint: NativeChatDraftCheckpoint;
      profileId?: string;
    }>;

export type NativeWelcomeWorkspace = Readonly<{
  workspaceId: string;
  workspaceName: string;
  directoryIdentity: WorkspaceDirectoryIdentity;
}>;

type WelcomePermissionReview = {
  mode: "approve_for_me" | "full_access";
  id: string;
  phase: "pending" | "confirmed" | "starting";
  workspace?: NativeWelcomeWorkspace;
  grant?: {
    sessionId: string;
    profileId: string | null;
    effort: NativeChatEffort | undefined;
    speed: NativeChatSpeed | undefined;
  };
  check(): void;
  stopExpiry(): void;
  release(): void;
};

export type ActiveNativeChat = Readonly<{
  workspaceId: string;
  /** Friendly project name supplied by the workspace owner. */
  workspaceName?: string;
  /** Actual live worker route; reading another chat does not select it. */
  profileId?: string | null;
  directoryIdentity?: WorkspaceDirectoryIdentity;
  chat: Pick<
    NativeAgentChat,
    | "list"
    | "catalogEntry"
    | "organize"
    | "create"
    | "load"
    | "openSideChat"
    | "closeSideChat"
    | "submit"
    | "enqueue"
    | "acceptsPng"
    | "submitImage"
    | "acceptsFile"
    | "submitFile"
    | "acceptsFileReference"
    | "submitFileReference"
    | "inputReceipt"
    | "observe"
    | "turnSummary"
    | "queue"
    | "queuedText"
    | "editQueue"
    | "goal"
    | "startGoal"
    | "controlGoal"
    | "approvals"
    | "answerApproval"
    | "questions"
    | "answerQuestion"
    | "transcript"
    | "transcriptPage"
    | "transcriptOutline"
    | "pause"
    | "stop"
    | "resume"
    | "subscribe"
  > &
    Partial<
      Pick<
        NativeAgentChat,
        | "reconsiderDenial"
        | "withQuestionBatchPreference"
        | "predictPrompt"
        | "messageActivityCatalog"
        | "archiveCatalog"
        | "unarchiveCatalog"
        | "acceptsSavedChatDeletion"
        | "deleteSavedChat"
        | "previewSavedChatDeletion"
        | "renameSavedChat"
        | "ownsSession"
        | "commands"
        | "runCommand"
        | "startCompaction"
        | "prepareRevision"
        | "revise"
        | "listSubagents"
        | "subagentActivity"
        | "subagentConversation"
        | "inspectSubagent"
        | "createSubagent"
        | "assignSubagent"
        | "stopSubagent"
        | "controlSubagentTurn"
        | "controlSubagentChild"
        | "readArtifact"
        | "readAttachmentPreview"
        | "readToolImage"
        | "requireGeneratedImage"
        | "openFxWorkflow"
        | "collectFxResult"
        | "fxActivity"
        | "requireGeneratedVideo"
        | "queuedMessage"
        | "acceptsQueuedTextReplacement"
        | "readQueuedAttachmentPreview"
        | "checkoutQueued"
        | "reinsertQueued"
        | "readQueueCheckout"
        | "readQueueCheckoutPreview"
        | "queueActionReceipt"
        | "steerQueued"
        | "steerFollowUp"
        | "acceptsSelectedImage"
        | "supportsSelectedImage"
        | "submitSelectedImage"
        | "acceptsAttachments"
        | "submitAttachments"
        | "acceptsLibrarySelection"
        | "acceptsLibraryReferences"
        | "submitWithLibrarySelection"
        | "librarySelections"
        | "answerLibrarySelection"
        | "acceptsEffort"
        | "acceptsGoalEffort"
        | "acceptsBackgroundProcesses"
        | "listBackgroundProcesses"
        | "stopBackgroundProcesses"
        | "registerEditorSurfaces"
        | "acceptsEditorContext"
        | "acceptsEditorToolContext"
        | "submitMessage"
        | "inspectHooks"
        | "reviewHook"
        | "installHook"
        | "removeHook"
        | "acceptsPermissionMode"
        | "permissionMode"
        | "setPermissionMode"
        | "acceptsInputRoutes"
        | "acceptsTurnCapabilities"
        | "acceptsSelection"
        | "selectionRequest"
        | "createSelected"
        | "modelId"
      >
    >;
}>;

type PermissionReview = {
  reviewId: string;
  requestId: string;
  revision: number;
  expiresAt: number;
};

type Attachment = {
  presented?: boolean;
  /** The renderer declared batch support on this attachment. */
  acceptsQuestionBatches?: true;
  permissionReview?: PermissionReview;
  id: string;
  session: NativeChatSession;
  latestObservation?: NativeChatSnapshot;
  observations: Map<string, NativeChatSnapshot>;
  /** Follow-ups bind to offered turns, independent of streaming revisions. */
  steerOffers: Map<string, NativeChatSnapshot>;
  approvals: Map<
    string,
    { review: NativeApprovalReview; declineOnly: boolean }
  >;
  questions: Map<string, NativeQuestionReview>;
  librarySelections: Map<string, NativeLibrarySelectionReview>;
  goals: Map<string, NativeGoalInspection>;
  artifacts?: { turnId: string; items: readonly NativeChatImageArtifact[] };
  readingArtifact?: boolean;
  fxViewer?: AbortController;
  fxCollection?: AbortController;
  deletion?: ReviewedDeletion;
  editorSurfaces?: NativeEditorSurfaceLease;
  deckEditorSurface?: NativeEditorSurfaceSnapshot;
  /** The side chats this chat opened in the same frame, open or opening. */
  sides?: Set<SideLink>;
  /** Set on a side chat's own attachment. */
  sideOf?: Readonly<{ parent: Attachment; side: NativeSideChat }>;
};

type ReviewedDeletion = {
  requestId: string;
  snapshot: NativeChatSnapshot;
  catalogRevision: number;
  expectedOwnedChildren?: string;
};

type SideLink = {
  opening?: Promise<Attachment>;
  attachment?: Attachment;
};

type Subscription = { attachment: Attachment; stop(): void };

type Owner = {
  sender: WebContents;
  frame: WebFrameMain;
  href: string;
  active: ActiveNativeChat;
  attachments: Map<string, Attachment>;
  archiveUndos: Map<
    string,
    Readonly<{ sessionId: string; revision: number; expiresAt: number }>
  >;
  retired: Set<string>;
  editorContexts: Map<
    string,
    {
      observation: NativeEditorObservation;
      inputId?: string;
      session?: NativeChatSession;
    }
  >;
  subscriptions: Map<string, Subscription>;
  pending: number;
  listing: boolean;
  reviewingHooks?: boolean;
  release(): void;
};

type Startup = {
  frame: WebFrameMain;
  href: string;
  workspaceId: string;
  result: Promise<NativeChatStartupResult>;
  release(): void;
};

export type NativeChatProfileOwner = Readonly<{
  turnCapabilities?(
    workspaceId: string,
    profileId: string | null,
    model: string
  ): Promise<NativeChatTurnCapabilities>;
  list(workspaceId: string): Promise<Omit<NativeChatProfileCatalog, "active">>;
  select(
    workspaceId: string,
    selection: NativeChatProfileSelection,
    requireCurrent: () => void
  ): Promise<void>;
  /** A usable connection when the default cannot start, if one exists. */
  fallback?(workspaceId: string): Promise<string | null>;
  /**
   * Choices whose identity does not depend on a workspace, listed before one
   * opens. Gateway models need a running workspace and are not included.
   */
  welcome?(): Promise<Omit<NativeChatProfileCatalog, "active" | "saved">>;
  welcomeSaved?(
    selected: Pick<NativeChatSelections.Selection, "connectionId" | "model">
  ): Promise<NativeChatProfileCatalog["saved"][number] | null>;
}>;

type SelectedProfile = Readonly<{
  id: string;
  frame: WebFrameMain;
  href: string;
  workspaceId: string;
  release(): void;
}>;

type DeckFrame = {
  frame: WebFrameMain;
  href: string;
  workspaceId: string;
  identity?: WorkspaceDirectoryIdentity;
  recheck(): Promise<void>;
  release(): void;
};

type DocumentFrame = {
  frame: WebFrameMain;
  href: string;
  key?: string;
  recheck(): Promise<void>;
  release(): void;
};

type NestedDeckFrame = {
  frame: WebFrameMain;
  href: string;
  parentWorkspaceId: string;
  grant?: NativeNestedDeckGrant;
  recheck(): Promise<void>;
  release(): void;
};

export type NativeChatNestedDeckOwner = Readonly<{
  grant(
    parentWorkspaceId: string,
    relativePath: string
  ): Promise<NativeNestedDeckGrant>;
  current(parentWorkspaceId: string, key: string): ActiveNativeChat | null;
  ensure(
    grant: NativeNestedDeckGrant,
    requireCurrent: () => Promise<void>
  ): Promise<void>;
  close(key: string): Promise<void>;
}>;

export type NativeChatDocumentOwner = Readonly<{
  identity(
    sender: WebContents,
    docId: string,
    owner: { signal: AbortSignal; check(): void }
  ): Promise<string>;
  current(key: string): ActiveNativeChat | null;
  ensure(key: string, requireCurrent: () => void): Promise<void>;
  close(key: string): Promise<void>;
}>;

const DOCUMENT_SURFACE = "/canvas.svg";

export class NativeChatIpc {
  private readingChatOutputs = 0;
  private readingChatOutputBytes = 0;
  private readonly owners = new Map<WebContents, Owner>();
  private readonly deckFrames = new Map<WebContents, DeckFrame>();
  private readonly nestedDeckFrames = new Map<WebContents, NestedDeckFrame>();
  private readonly documentFrames = new Map<WebContents, DocumentFrame>();
  private readonly startups = new Map<WebContents, Startup>();
  // Frame authority can expire before the shared workspace worker finishes opening.
  private readonly workspaceOpenings = new KeyedSerialQueue();
  private readonly deleting = new WeakSet<NativeChatSession>();
  private readonly reviewingDeletion = new WeakSet<NativeApprovalReview>();
  private readonly confirmedDeletion = new WeakSet<NativeApprovalReview>();
  private readonly savingArtifact = new WeakSet<WebContents>();
  private readonly readingInputImages = new WeakMap<Owner, number>();
  private readonly readingToolImages = new WeakMap<Owner, number>();
  private readonly selectedProfiles = new WeakMap<
    WebContents,
    SelectedProfile
  >();
  private readonly presentedSelections = new WeakMap<
    WebContents,
    { frame: WebFrameMain; href: string; state: NativeChatSelections.View }
  >();
  private readonly selectingProfile = new Map<
    WebContents,
    { workspaceId: string; release(): void }
  >();
  private readonly selectingPermissionMode = new WeakSet<Owner>();
  private readonly welcomePermissionReviews = new WeakMap<
    WebContents,
    WelcomePermissionReview
  >();
  private readonly svgTextReplies = new NativeEditorSvgReplies(
    NativeEditorSvgText.result,
    "native_chat_svg_text_unverified"
  );
  private readonly svgSelectionReplies = new NativeEditorSvgReplies(
    NativeEditorSelection.result,
    "native_chat_svg_selection_unverified"
  );
  /** Per window, the sessions it showed for each chat host. */
  private readonly shownSessions = new Map<
    WebContents,
    Map<ActiveNativeChat["chat"], Set<NativeChatSession>>
  >();

  constructor(
    private readonly editorOrigin: string,
    private readonly resolve: (
      sender: WebContents,
      workspaceId: string,
      profileId?: string
    ) => ActiveNativeChat | null,
    private readonly startup?: {
      admits(sender: WebContents): boolean;
      ensure(workspaceId: string, requireCurrent?: () => void): Promise<void>;
    },
    private readonly confirmDeletion?: (
      sender: WebContents,
      title: string | null,
      ownedChildren?: number,
      target?: Readonly<{ sessionId: string; cwd: string }>
    ) => Promise<boolean>,
    private readonly selectArtifactDestination?: (
      sender: WebContents
    ) => Promise<string | null>,
    private readonly profilesOwner?: NativeChatProfileOwner,
    private readonly deckWorkspace?: (
      id: string
    ) => Promise<WorkspaceMediaGrant>,
    private readonly disabled = false,
    private readonly documents?: NativeChatDocumentOwner,
    private readonly nestedDecks?: NativeChatNestedDeckOwner,
    private readonly hookReview?: {
      choose(sender: WebContents): Promise<string | null>;
      confirm(
        sender: WebContents,
        definition: NativeHookInfo,
        workspace: string,
        action: "install" | "remove"
      ): Promise<boolean>;
    },
    private readonly selections?: NativeChatSelections,
    private readonly browserTools?: DesktopBrowserTools,
    private readonly resolveWelcomeWorkspace?: (
      workspaceId: string
    ) => Promise<NativeWelcomeWorkspace>,
    private readonly composerPredictions?: {
      get(): Promise<DesktopComposerPredictionSettings>;
      capture(revision: number): AbortSignal | undefined;
    },
    private readonly skillCatalog?: (
      workspaceId?: string
    ) => Promise<readonly NativeChatSkill[]>,
    private readonly resolveChatExtension?: (
      event: IpcMainInvokeEvent,
      workspaceId: string
    ) => string | undefined
  ) {}

  async documentRequest<T>(
    { sender, senderFrame: frame }: IpcMainInvokeEvent,
    invoke: () => T
  ): Promise<Awaited<T>> {
    const href = frame?.url;
    const docId = ipc_sender.documentId(href);
    if (!frame || !href || !docId || !this.frameCurrent(sender, frame, href))
      throw new Error("native_chat_scope_changed");
    if (this.disabled) return await invoke();
    const documents = this.documents;
    if (!documents) throw new Error("native_chat_unavailable");
    const existing = this.documentFrames.get(sender);
    const binding =
      existing?.frame === frame && existing.href === href
        ? existing
        : this.bindDocument(sender, frame, href, docId, documents);
    await binding.recheck();
    const result = await invoke();
    await binding.recheck();
    return result;
  }

  private bindDocument(
    sender: WebContents,
    frame: WebFrameMain,
    href: string,
    docId: string,
    documents: NativeChatDocumentOwner
  ): DocumentFrame {
    this.documentFrames.get(sender)?.release();
    const controller = new AbortController();
    const check = () => {
      if (
        this.documentFrames.get(sender) !== binding ||
        !this.frameCurrent(sender, frame, href)
      )
        throw new Error("native_chat_scope_changed");
    };
    const binding: DocumentFrame = {
      frame,
      href,
      recheck: async () => {
        try {
          check();
          const key = await documents.identity(sender, docId, {
            signal: controller.signal,
            check,
          });
          check();
          if (binding.key && binding.key !== key)
            throw new Error("native_chat_scope_changed");
          binding.key = key;
        } catch (error) {
          if (error instanceof NativeDocumentIdentityBusy) throw error;
          binding.release();
          throw new Error("native_chat_scope_changed");
        }
      },
      release: () => {
        if (this.documentFrames.get(sender) !== binding) return;
        this.documentFrames.delete(sender);
        controller.abort();
        stopWatching();
        const owner = this.owners.get(sender);
        if (owner?.href === href) owner.release();
        const startup = this.startups.get(sender);
        if (startup?.href === href) startup.release();
        if (binding.key) void documents.close(binding.key).catch(() => {});
      },
    };
    const stopWatching = ipc_sender.watchNavigation(sender, binding.release);
    this.documentFrames.set(sender, binding);
    return binding;
  }

  private frameCurrent(sender: WebContents, frame: WebFrameMain, href: string) {
    return (
      frame.url === href &&
      !sender.isDestroyed() &&
      !sender.isLoadingMainFrame() &&
      frame === sender.mainFrame &&
      ipc_sender.isAllowed(href, this.editorOrigin) &&
      (!this.startup || this.startup.admits(sender))
    );
  }

  async deckRequest<T>(
    { sender, senderFrame: frame }: IpcMainInvokeEvent,
    invoke: () => T
  ): Promise<Awaited<T>> {
    const href = frame?.url;
    const nested = ipc_sender.nestedDeck(href);
    if (nested && frame && href && this.frameCurrent(sender, frame, href)) {
      if (!this.startup) return await invoke();
      const owner = this.nestedDecks;
      if (!owner) throw new Error("native_chat_unavailable");
      const binding =
        this.nestedDeckFrame(sender, frame) ??
        this.bindNestedDeck(sender, frame, href, nested, owner);
      await binding.recheck();
      const result = await invoke();
      await binding.recheck();
      return result;
    }
    const workspaceId = ipc_sender.rootDeckId(href);
    if (
      !frame ||
      !href ||
      !workspaceId ||
      !this.frameCurrent(sender, frame, href)
    )
      throw new Error("native_chat_scope_changed");
    if (!this.startup) return await invoke();
    if (!this.deckWorkspace) throw new Error("native_chat_unavailable");
    const binding = this.bindDeck(
      sender,
      frame,
      href,
      workspaceId,
      this.deckWorkspace
    );
    await binding.recheck();
    const result = await invoke();
    await binding.recheck();
    return result;
  }

  revokeWorkspace(workspaceId: string): void {
    for (const binding of this.deckFrames.values()) {
      if (binding.workspaceId === workspaceId) binding.release();
    }
    for (const binding of this.nestedDeckFrames.values()) {
      if (binding.parentWorkspaceId === workspaceId) binding.release();
    }
    for (const owner of this.owners.values()) {
      if (owner.active.workspaceId === workspaceId) owner.release();
    }
    for (const startup of this.startups.values()) {
      if (startup.workspaceId === workspaceId) startup.release();
    }
    for (const selection of this.selectingProfile.values()) {
      if (selection.workspaceId === workspaceId) selection.release();
    }
  }

  private bindNestedDeck(
    sender: WebContents,
    frame: WebFrameMain,
    href: string,
    {
      workspaceId: parentWorkspaceId,
      relativePath,
    }: NonNullable<ReturnType<typeof ipc_sender.nestedDeck>>,
    owner: NativeChatNestedDeckOwner
  ): NestedDeckFrame {
    this.nestedDeckFrames.get(sender)?.release();
    const checkFrame = () => {
      if (
        this.nestedDeckFrames.get(sender) !== binding ||
        !this.frameCurrent(sender, frame, href)
      )
        throw new Error("native_chat_scope_changed");
    };
    const binding: NestedDeckFrame = {
      frame,
      href,
      parentWorkspaceId,
      recheck: async () => {
        checkFrame();
        try {
          const grant = await owner.grant(parentWorkspaceId, relativePath);
          checkFrame();
          if (
            grant.parentWorkspaceId !== parentWorkspaceId ||
            (binding.grant && binding.grant.workspaceId !== grant.workspaceId)
          )
            throw new Error("native_chat_scope_changed");
          binding.grant ??= grant;
        } catch (error) {
          if (fileScopeBusy(error)) throw error;
          // A stale frame cannot revoke another frame's live grant. If the
          // same frame observed a retired generation, revoke all its users.
          if (
            binding.grant &&
            this.nestedDeckFrames.get(sender) === binding &&
            this.frameCurrent(sender, frame, href)
          ) {
            for (const current of this.nestedDeckFrames.values()) {
              if (current.grant?.workspaceId === binding.grant.workspaceId)
                current.release();
            }
          } else binding.release();
          throw new Error("native_chat_scope_changed");
        }
      },
      release: () => {
        if (this.nestedDeckFrames.get(sender) !== binding) return;
        this.nestedDeckFrames.delete(sender);
        stopWatching();
        const attached = this.owners.get(sender);
        if (attached?.href === href) attached.release();
        const startup = this.startups.get(sender);
        if (startup?.href === href) startup.release();
        const key = binding.grant?.workspaceId;
        if (
          key &&
          ![...this.nestedDeckFrames.values()].some(
            (other) => other.grant?.workspaceId === key
          )
        )
          void owner.close(key).catch(() => {});
      },
    };
    const stopWatching = ipc_sender.watchNavigation(sender, binding.release);
    this.nestedDeckFrames.set(sender, binding);
    return binding;
  }

  private bindDeck(
    sender: WebContents,
    frame: WebFrameMain,
    href: string,
    workspaceId: string,
    resolve: (id: string) => Promise<WorkspaceMediaGrant>
  ): DeckFrame {
    const existing = this.deckFrames.get(sender);
    if (existing?.frame === frame && existing.href === href) return existing;
    existing?.release();
    const binding: DeckFrame = {
      frame,
      href,
      workspaceId,
      recheck: async () => {
        const grant = await resolve(workspaceId).catch(() => null);
        if (
          this.deckFrames.get(sender) !== binding ||
          !this.frameCurrent(sender, frame, href) ||
          grant?.workspaceId !== workspaceId ||
          (binding.identity && !sameDirectory(binding.identity, grant.identity))
        ) {
          binding.release();
          throw new Error("native_chat_scope_changed");
        }
        binding.identity ??= grant.identity;
      },
      release: () => {
        if (this.deckFrames.get(sender) !== binding) return;
        this.deckFrames.delete(sender);
        stopWatching();
        const owner = this.owners.get(sender);
        if (owner?.href === href) owner.release();
        const startup = this.startups.get(sender);
        if (startup?.href === href) startup.release();
        const profile = this.selectedProfiles.get(sender);
        if (profile?.href === href) profile.release();
      },
    };
    const stopWatching = ipc_sender.watchNavigation(sender, binding.release);
    this.deckFrames.set(sender, binding);
    return binding;
  }

  async status(
    event: IpcMainInvokeEvent,
    start = false
  ): Promise<NativeChatReadiness> {
    if (typeof start !== "boolean")
      throw new Error("native_chat_start_invalid");
    return (await this.readiness(event, start)).readiness;
  }

  /** One cold-start intent selects a connection and opens the workspace. */
  async startWorkspaceChat(
    event: IpcMainInvokeEvent,
    preferred?: unknown
  ): Promise<NativeChatStartupResult> {
    if (ipc_sender.pathname(event.senderFrame?.url) !== "/desktop/workspace")
      throw new Error("native_chat_scope_changed");
    return ChatStartupTiming.measure("workspace-readiness", () =>
      this.readiness(
        event,
        true,
        preferred === undefined ? undefined : chatProfileSelection(preferred)
      )
    );
  }

  private async readiness(
    { sender, senderFrame: frame }: IpcMainInvokeEvent,
    start: boolean,
    preferred?: NativeChatProfileSelection
  ): Promise<NativeChatStartupResult> {
    const workspaceId = this.workspaceId(sender, frame);
    if (!frame || !workspaceId) throw new Error("native_chat_scope_changed");
    if (this.disabled) return { readiness: "native-unavailable" };
    const active = (): NativeChatStartupResult | undefined => {
      const owner = this.scope(sender, frame);
      if (!owner) return undefined;
      return {
        readiness: "native-ready",
        ...(owner.profileId && { selectedProfileId: owner.profileId }),
      };
    };
    // A connected worker may already be retiring. A new visit observes the
    // owner only after its workspace's pending profile change has settled.
    if (!this.workspaceOpenings.has(workspaceId)) {
      const connected = active();
      if (connected) return connected;
    }
    const startup = this.startup;
    if (!startup) return { readiness: "native-unavailable" };
    if (!start) return { readiness: "native-starting" };

    const href = frame.url;
    const existing = this.startups.get(sender);
    if (existing?.frame === frame && existing.href === href)
      return existing.result;
    existing?.release();
    const document = this.documentFrame(sender, frame);
    const nested = this.nestedDeckFrame(sender, frame);
    const requireCurrent = () => {
      if (
        this.startups.get(sender) !== pending ||
        frame.url !== href ||
        this.workspaceId(sender, frame) !== workspaceId
      )
        throw new Error("native_chat_scope_changed");
    };
    const release = () => {
      if (this.startups.get(sender) === pending) this.startups.delete(sender);
      stopWatching();
    };
    const open = async (): Promise<NativeChatStartupResult> => {
      requireCurrent();
      // Another admitted visit may have opened the workspace while we waited.
      const connected = active();
      if (connected) return connected;
      try {
        if (document && this.documents) {
          await document.recheck();
          await this.documents.ensure(workspaceId, requireCurrent);
          await document.recheck();
        } else if (nested?.grant && this.nestedDecks) {
          await this.nestedDecks.ensure(nested.grant, async () => {
            requireCurrent();
            await nested.recheck();
            requireCurrent();
          });
          await nested.recheck();
        } else {
          await this.openWorkspaceConnection(
            sender,
            frame,
            workspaceId,
            preferred,
            requireCurrent,
            () => startup.ensure(workspaceId, requireCurrent)
          );
        }
        requireCurrent();
        return active() ?? { readiness: "native-unavailable" };
      } catch (error) {
        requireCurrent();
        return { readiness: startupFailure(error) };
      }
    };
    const stopWatching = ipc_sender.watchNavigation(sender, release);
    const pending: Startup = {
      frame,
      href,
      workspaceId,
      release,
      result: (document || nested
        ? Promise.resolve().then(open)
        : this.workspaceOpenings.run(workspaceId, open)
      ).finally(release),
    };
    this.startups.set(sender, pending);
    return pending.result;
  }

  private async openWorkspaceConnection(
    sender: WebContents,
    frame: WebFrameMain,
    workspaceId: string,
    preferred: NativeChatProfileSelection | undefined,
    check: () => void,
    startDefault: () => Promise<void>
  ): Promise<void> {
    const profiles = this.profilesOwner;
    const selected = this.profile(sender, frame, workspaceId);
    let retiredSubscription = false;
    if (selected && profiles) {
      try {
        await profiles.select(
          workspaceId,
          { kind: "saved", id: selected.id },
          check
        );
        return;
      } catch (error) {
        check();
        if (
          !(error instanceof Error) ||
          ![
            "native_chat_profile_changed",
            "native_chat_profile_unavailable",
            "chatgpt_not_signed_in",
            "chatgpt_reauthentication_required",
          ].includes("code" in error ? String(error.code) : error.message)
        )
          throw error;
        const catalogue = await profiles
          .list(workspaceId)
          .catch(() => undefined);
        check();
        const saved = catalogue?.saved.find(({ id }) => id === selected.id);
        retiredSubscription = !!saved?.subscriptionModelId;
        if (!retiredSubscription) throw error;
        // The frame's retired worker can no longer attach the transcript.
        // Saved selections and accepted work keep their original binding.
        selected.release();
      }
    }
    let profileFailure: Error | undefined;
    const tryProfile = async (choice: NativeChatProfileSelection) => {
      if (!profiles || choice.kind === "default") return false;
      try {
        await profiles.select(workspaceId, choice, check);
      } catch (error) {
        check();
        if (
          error instanceof Error &&
          startupFailure(error) !== "native-unavailable"
        )
          profileFailure ??= error;
        return false;
      }
      check();
      if (
        this.resolve(sender, workspaceId, choice.id)?.workspaceId !==
        workspaceId
      )
        return false;
      this.adoptProfile(sender, frame, frame.url, workspaceId, choice.id);
      return true;
    };
    if (preferred && (await tryProfile(preferred))) return;
    check();
    try {
      await startDefault();
    } catch (error) {
      check();
      if (
        !(error instanceof DesktopGatewayGrantUnavailable) ||
        retiredSubscription ||
        !profiles?.fallback
      )
        throw profileFailure ?? error;
      const fallback = await profiles.fallback(workspaceId).catch(() => null);
      check();
      if (!fallback || !(await tryProfile({ kind: "new", id: fallback })))
        throw profileFailure ?? error;
    }
  }

  private adoptProfile(
    sender: WebContents,
    frame: WebFrameMain,
    href: string,
    workspaceId: string,
    id: string
  ): void {
    this.selectedProfiles.get(sender)?.release();
    const selected: SelectedProfile = {
      id,
      frame,
      href,
      workspaceId,
      release: () => {
        if (this.selectedProfiles.get(sender) !== selected) return;
        this.selectedProfiles.delete(sender);
        stopSelected();
      },
    };
    const stopSelected = ipc_sender.watchNavigation(sender, selected.release);
    this.selectedProfiles.set(sender, selected);
  }

  async list(
    event: IpcMainInvokeEvent,
    cursor?: string | null,
    archived = false
  ): Promise<NativeChatPage> {
    const owner = this.owner(event);
    if (owner.listing) throw new Error("native_chat_catalog_busy");
    owner.listing = true;
    try {
      const page = archived
        ? await owner.active.chat.list(cursor, true)
        : await owner.active.chat.list(cursor);
      this.revalidate(owner);
      return page;
    } finally {
      owner.listing = false;
    }
  }

  async profiles({
    sender,
    senderFrame: frame,
  }: IpcMainInvokeEvent): Promise<NativeChatProfileCatalog | null> {
    const owner = this.profilesOwner;
    if (
      !owner ||
      this.documentFrame(sender, frame) ||
      this.nestedDeckFrame(sender, frame)
    )
      return null;
    const workspaceId = this.workspaceId(sender, frame);
    if (!frame || !workspaceId) throw new Error("native_chat_scope_changed");
    const href = frame.url;
    const profile = this.profile(sender, frame, workspaceId);
    let admitted = true;
    const stopWatching = ipc_sender.watchNavigation(sender, () => {
      admitted = false;
    });
    try {
      const [result, newChatDefault] = await Promise.all([
        owner.list(workspaceId),
        this.newChatDefault(workspaceId),
      ]);
      const selected = this.selectedSettings({
        sender,
        senderFrame: frame,
      })?.selection;
      const missingSubscription =
        selected &&
        selected.profileId ===
          NativeChatProfiles.subscriptionPreference(selected.modelId) &&
        ![...result.choices, ...result.saved].some(
          ({ id }) => id === selected.profileId
        )
          ? await owner.welcomeSaved?.({
              connectionId: selected.profileId,
              model: selected.modelId,
            })
          : null;
      if (
        !admitted ||
        frame.url !== href ||
        this.workspaceId(sender, frame) !== workspaceId ||
        this.profile(sender, frame, workspaceId) !== profile
      )
        throw new Error("native_chat_scope_changed");
      const active = this.scope(sender, frame);
      return {
        ...result,
        ...(missingSubscription && {
          saved: [...result.saved, missingSubscription],
        }),
        ...(active?.chat.acceptsInputRoutes && { inputRoutes: true as const }),
        active:
          active?.profileId !== undefined
            ? active.profileId
            : active && profile
              ? profile.id
              : null,
        ...(newChatDefault && { newChatDefault }),
      };
    } finally {
      stopWatching();
    }
  }

  /**
   * The Welcome composer's connection choices. Admitted only for the current
   * Welcome main frame; it names no workspace, starts nothing and selects
   * nothing. The workspace that opens selects the choice as a new connection.
   */
  async welcomeProfiles(
    { sender, senderFrame: frame }: IpcMainInvokeEvent,
    priorChoice?: unknown
  ): Promise<NativeChatProfileCatalog | null> {
    const href = frame?.url;
    if (
      !frame ||
      !href ||
      sender.isDestroyed() ||
      sender.isLoadingMainFrame() ||
      frame !== sender.mainFrame ||
      !ipc_sender.isAllowed(href, this.editorOrigin) ||
      ipc_sender.pathname(href) !== "/desktop/welcome"
    )
      throw new Error("native_chat_scope_changed");
    const owner = this.profilesOwner;
    if (this.disabled || !owner?.welcome) return null;
    const prior = priorChoice === undefined ? null : record(priorChoice);
    if (
      priorChoice !== undefined &&
      (!prior ||
        Object.keys(prior).length !== 2 ||
        !NativeChatProfiles.validId(prior.profileId) ||
        typeof prior.modelId !== "string" ||
        !/^[A-Za-z0-9_.:@/-]{1,256}$/.test(prior.modelId))
    )
      throw new Error("native_chat_profiles_invalid");
    let admitted = true;
    const stopWatching = ipc_sender.watchNavigation(sender, () => {
      admitted = false;
    });
    try {
      const defaults = await this.selections?.presentedDefaults();
      const requested = prior && {
        connectionId: prior.profileId as string,
        model: prior.modelId as string,
      };
      const [result, previous, savedDefault] = await Promise.all([
        owner.welcome(),
        requested && owner.welcomeSaved?.(requested),
        defaults?.connectionId && owner.welcomeSaved?.(defaults),
      ]);
      if (!admitted || frame.url !== href)
        throw new Error("native_chat_scope_changed");
      const saved: NativeChatProfileCatalog["saved"][number][] = [];
      if (previous && !result.choices.some(({ id }) => id === previous.id)) {
        const { subscriptionPreferenceId, ...choice } = previous;
        const offered = result.choices.some(
          ({ id }) => id === subscriptionPreferenceId
        );
        const savedChoice = {
          ...choice,
          available: offered,
          ...(!offered && {
            subscriptionIssue:
              result.subscriptionIssue ??
              previous.subscriptionIssue ??
              ("unavailable" as const),
          }),
        };
        saved.push({
          ...savedChoice,
          ...(subscriptionPreferenceId && { subscriptionPreferenceId }),
        });
        // Home can switch its saved ID as soon as Main verifies the old choice,
        // even if a live offer is unavailable.
        if (!offered && subscriptionPreferenceId)
          saved.push({ ...savedChoice, id: subscriptionPreferenceId });
      }
      const currentDefault = isDeepStrictEqual(
        defaults,
        this.selections?.readDefaults()
      )
        ? defaults
        : null;
      if (
        currentDefault?.connectionId &&
        !saved.some(({ id }) => id === currentDefault.connectionId) &&
        !result.choices.some(({ id }) => id === currentDefault.connectionId)
      )
        saved.push({
          id: currentDefault.connectionId,
          connection: savedDefault
            ? savedDefault.connection
            : "Saved connection",
          model: savedDefault ? savedDefault.model : currentDefault.model,
          ...(savedDefault && {
            subscriptionModelId: savedDefault.subscriptionModelId,
            subscriptionIssue:
              result.subscriptionIssue ?? savedDefault.subscriptionIssue,
          }),
          available: false,
        });
      const newChatDefault = currentDefault && {
        profileId: currentDefault.connectionId,
        modelId: currentDefault.model,
        effort: currentDefault.effort,
        ...(currentDefault.speed && { speed: currentDefault.speed }),
      };
      return {
        ...result,
        active: null,
        saved,
        ...(newChatDefault && { newChatDefault }),
      };
    } finally {
      stopWatching();
    }
  }

  private async newChatDefault(workspaceId?: string) {
    const selected = await this.selections?.presentedDefaults(workspaceId);
    return selected
      ? {
          profileId: selected.connectionId,
          modelId: selected.model,
          effort: selected.effort,
        }
      : undefined;
  }

  async skills(
    { sender, senderFrame: frame }: IpcMainInvokeEvent,
    requestedWorkspace: unknown
  ): Promise<readonly NativeChatSkill[]> {
    const href = frame?.url;
    const route = ipc_sender.pathname(href);
    if (!frame || !href || !this.frameCurrent(sender, frame, href))
      throw new Error("native_chat_scope_changed");
    if (
      requestedWorkspace !== undefined &&
      !validWelcomeWorkspaceId(requestedWorkspace)
    )
      throw new Error("native_chat_skills_invalid");
    let workspace = requestedWorkspace;
    if (route === "/desktop/workspace") {
      const currentWorkspace = this.workspaceId(sender, frame);
      if (
        !currentWorkspace ||
        (workspace !== undefined && workspace !== currentWorkspace)
      )
        throw new Error("native_chat_scope_changed");
      workspace = currentWorkspace;
    } else if (route !== "/desktop/welcome") {
      throw new Error("native_chat_scope_changed");
    }
    if (this.disabled || !this.skillCatalog) return [];

    let current = true;
    const stopWatching = ipc_sender.watchNavigation(sender, () => {
      current = false;
    });
    try {
      const result = await this.skillCatalog(workspace);
      if (!current || !this.frameCurrent(sender, frame, href))
        throw new Error("native_chat_scope_changed");
      return result;
    } finally {
      stopWatching();
    }
  }

  /** Look up a new chat's turn options without launching or attaching it. */
  async welcomeTurnCapabilities(
    { sender, senderFrame: frame }: IpcMainInvokeEvent,
    workspaceId: unknown,
    profileId: unknown
  ): Promise<NativeWelcomeTurnCapabilities | null> {
    const href = frame?.url;
    if (
      !frame ||
      !href ||
      ipc_sender.pathname(href) !== "/desktop/welcome" ||
      !this.frameCurrent(sender, frame, href)
    )
      throw new Error("native_chat_scope_changed");
    if (
      !validWelcomeWorkspaceId(workspaceId) ||
      (profileId !== null && !NativeChatProfiles.validId(profileId))
    )
      throw new Error("native_chat_selection_invalid");
    const capabilities = this.profilesOwner?.turnCapabilities;
    const resolveWorkspace = this.resolveWelcomeWorkspace;
    if (this.disabled || !this.selections || !resolveWorkspace) return null;

    let current = true;
    const stopWatching = ipc_sender.watchNavigation(sender, () => {
      current = false;
    });
    const check = () => {
      if (!current || !this.frameCurrent(sender, frame, href))
        throw new Error("native_chat_scope_changed");
    };
    try {
      const workspace = await resolveWorkspace(workspaceId);
      check();
      if (workspace.workspaceId !== workspaceId) return null;
      const selected = await this.selections.resolveNewChatChoice(
        workspaceId,
        profileId
      );
      check();
      const active = this.resolve(sender, workspaceId, profileId ?? undefined);
      const offer =
        capabilities && active?.chat.acceptsTurnCapabilities !== false
          ? await capabilities(
              workspaceId,
              selected.connectionId,
              selected.model
            )
          : { status: "unsupported" as const, speeds: [], webSearch: false };
      check();
      const latest = await resolveWorkspace(workspaceId);
      check();
      if (
        latest.workspaceId !== workspaceId ||
        !sameDirectory(latest.directoryIdentity, workspace.directoryIdentity)
      )
        return null;
      return {
        profileId: selected.connectionId,
        modelId: selected.model,
        ...offer,
      };
    } catch {
      check();
      return null;
    } finally {
      stopWatching();
    }
  }

  /** A Welcome frame may reserve a review, never attach or submit to a workspace. */
  async prepareWelcomeFullAccess(
    event: IpcMainInvokeEvent,
    workspaceId: unknown
  ): Promise<NativeChatPermissionReview> {
    return this.prepareWelcomePermission(event, workspaceId, "full_access");
  }

  async prepareWelcomePermission(
    { sender, senderFrame: frame }: IpcMainInvokeEvent,
    workspaceId: unknown,
    mode: "approve_for_me" | "full_access"
  ): Promise<NativeChatPermissionReview> {
    const href = frame?.url;
    if (
      !frame ||
      !href ||
      ipc_sender.pathname(href) !== "/desktop/welcome" ||
      !this.frameCurrent(sender, frame, href)
    )
      throw new Error("native_chat_scope_changed");
    if (
      this.disabled ||
      !this.startup ||
      !this.selections ||
      !this.resolveWelcomeWorkspace
    )
      throw new Error("native_chat_permission_mode_unavailable");
    if (!validWelcomeWorkspaceId(workspaceId))
      throw new Error("native_chat_permission_mode_invalid");
    const existing = this.welcomePermissionReviews.get(sender);
    if (existing?.phase === "starting")
      throw new Error("native_chat_permission_mode_busy");
    existing?.release();
    const expiresAt = Date.now() + PERMISSION_REVIEW_TTL_MS;
    let currentHref = href;
    const review: WelcomePermissionReview = {
      mode,
      id: randomUUID(),
      phase: "pending",
      check: () => {
        if (
          this.welcomePermissionReviews.get(sender) !== review ||
          (review.phase === "pending" && Date.now() >= expiresAt) ||
          !this.frameCurrent(sender, frame, currentHref)
        )
          throw new Error("native_chat_permission_mode_review_changed");
      },
      stopExpiry: () => clearTimeout(timer),
      release: () => {
        if (this.welcomePermissionReviews.get(sender) === review)
          this.welcomePermissionReviews.delete(sender);
        review.stopExpiry();
        stopWatching();
      },
    };
    const stopWatching = ipc_sender.watchNavigation(
      sender,
      review.release,
      (url, stage) => {
        if (!welcomePresetChanged(currentHref, url)) return false;
        if (stage === "commit") {
          if (!this.frameCurrent(sender, frame, url)) return false;
          currentHref = url;
        }
        return true;
      }
    );
    const timer = setTimeout(review.release, PERMISSION_REVIEW_TTL_MS);
    timer.unref();
    this.welcomePermissionReviews.set(sender, review);
    try {
      const workspace = await this.resolveWelcomeWorkspace(workspaceId);
      review.check();
      if (workspace.workspaceId !== workspaceId)
        throw new Error("native_chat_scope_changed");
      review.workspace = workspace;
      return {
        reviewId: review.id,
        chatTitle: "New chat",
        workspaceName: workspace.workspaceName,
      };
    } catch (error) {
      review.release();
      throw error;
    }
  }

  /** Confirm or revoke the reservation without starting a worker. */
  async answerWelcomeFullAccess(
    event: IpcMainInvokeEvent,
    reviewId: unknown,
    confirmed: unknown
  ): Promise<void> {
    if (typeof confirmed !== "boolean")
      throw new Error("native_chat_permission_mode_invalid");
    const { review } = this.welcomePermissionReview(event, reviewId);
    if (
      review.phase === "starting" ||
      (confirmed && review.phase !== "pending")
    )
      throw new Error("native_chat_permission_mode_review_changed");
    if (!confirmed) {
      review.release();
      return;
    }
    review.phase = "confirmed";
    review.stopExpiry();
  }

  private welcomePermissionReview(
    { sender, senderFrame: frame }: IpcMainInvokeEvent,
    reviewId: unknown
  ) {
    if (!token(reviewId))
      throw new Error("native_chat_permission_mode_invalid");
    const review = this.welcomePermissionReviews.get(sender);
    const workspace = review?.workspace;
    if (
      !review ||
      review.id !== reviewId ||
      !workspace ||
      frame !== sender.mainFrame
    )
      throw new Error("native_chat_permission_mode_review_changed");
    review.check();
    return { review, workspace };
  }

  /** Create with the current model and apply the approved access before export. */
  async startWelcomeFullAccess(
    event: IpcMainInvokeEvent,
    reviewId: unknown,
    value: unknown
  ): Promise<{ sessionId: string; profileId: string | null }> {
    const { sender } = event;
    const { review, workspace } = this.welcomePermissionReview(event, reviewId);
    if (review.phase !== "confirmed")
      throw new Error("native_chat_permission_mode_review_changed");
    if (!this.startup || !this.selections || !this.resolveWelcomeWorkspace)
      throw new Error("native_chat_permission_mode_unavailable");
    const { workspaceId, profileId, effort, speed } =
      welcomePermissionChoice(value);
    const prior = review.grant;
    if (
      prior &&
      (profileId !== prior.profileId ||
        effort !== prior.effort ||
        speed !== prior.speed)
    )
      throw new Error("native_chat_permission_mode_review_changed");
    review.phase = "starting";
    try {
      const { directoryIdentity } = workspace;
      if (workspaceId !== workspace.workspaceId)
        throw new Error("native_chat_scope_changed");
      const startup = this.startup;
      const resolveWorkspace = this.resolveWelcomeWorkspace;
      await this.workspaceOpenings.run(workspaceId, async () => {
        review.check();
        const latest = await resolveWorkspace(workspaceId);
        review.check();
        if (
          latest.workspaceId !== workspaceId ||
          !sameDirectory(latest.directoryIdentity, directoryIdentity)
        )
          throw new Error("native_chat_scope_changed");
        const existing = this.resolve(
          sender,
          workspaceId,
          profileId ?? undefined
        );
        if (existing?.chat.acceptsInputRoutes) return;
        if (profileId === null) await startup.ensure(workspaceId, review.check);
        else {
          if (!this.profilesOwner)
            throw new Error("native_chat_profiles_unavailable");
          await this.profilesOwner.select(
            workspaceId,
            { kind: "new", id: profileId },
            review.check
          );
        }
      });
      review.check();
      const active = this.resolve(sender, workspaceId, profileId ?? undefined);
      const chat = active?.chat;
      if (
        !active ||
        active.workspaceId !== workspaceId ||
        (!chat?.acceptsInputRoutes && active.profileId !== profileId) ||
        !active.directoryIdentity ||
        !sameDirectory(active.directoryIdentity, directoryIdentity) ||
        !chat?.createSelected ||
        !chat.acceptsSelection ||
        !chat.acceptsPermissionMode ||
        !chat.permissionMode ||
        !chat.setPermissionMode
      )
        throw new Error("native_chat_permission_mode_unavailable");
      if (speed && speed !== "standard" && !chat.acceptsTurnCapabilities)
        throw new Error("native_chat_selection_unsupported");
      const check = () => {
        review.check();
        if (
          !sameActive(
            active,
            this.resolve(sender, workspaceId, profileId ?? undefined)
          )
        )
          throw new Error("native_chat_scope_changed");
      };
      let session: NativeChatSession;
      if (prior) {
        session = await chat.load(prior.sessionId);
        check();
        if (session.id !== prior.sessionId)
          throw new Error("native_chat_permission_mode_invalid_response");
      } else {
        const creation = await this.selections.prepareNewChat(
          workspaceId,
          review.id,
          {
            profileId,
            effort:
              effort ?? this.selections.readDefaults()?.effort ?? "medium",
            ...(speed && { speed }),
          },
          check
        );
        try {
          check();
          session = await chat.createSelected(creation);
        } finally {
          // Finalize the creation receipt even if its native reply was lost.
          await this.selections.finishCreation(workspaceId, review.id);
        }
        check();
        if (session.id !== creation.sessionId)
          throw new Error("native_chat_permission_mode_invalid_response");
        const state = await chat.permissionMode(session);
        check();
        if (
          state.sessionId !== session.id ||
          state.revision !== 0 ||
          state.mode !== "restricted" ||
          !state.available.includes(review.mode)
        )
          throw new Error("native_chat_permission_mode_unavailable");
        review.grant = { sessionId: session.id, profileId, effort, speed };
      }
      // A current review authorizes exactly one revision-0 grant. Native can
      // replay its receipt using the same session and operation identities.
      const updated = await chat.setPermissionMode(
        session,
        0,
        review.id,
        review.mode
      );
      check();
      if (
        updated.sessionId !== session.id ||
        updated.revision !== 1 ||
        updated.mode !== review.mode
      )
        throw new Error("native_chat_permission_mode_invalid_response");
      if (prior) {
        const current = await chat.permissionMode(session);
        check();
        if (
          current.sessionId !== session.id ||
          current.revision !== updated.revision ||
          current.mode !== updated.mode
        )
          throw new Error("native_chat_permission_mode_review_changed");
      }
      return { sessionId: session.id, profileId };
    } catch (error) {
      if (
        review.grant &&
        error instanceof Error &&
        WELCOME_PERMISSION_UNVERIFIED.has(error.message)
      ) {
        review.check();
        review.phase = "confirmed";
        throw new Error("native_chat_permission_mode_unverified");
      }
      throw error;
    } finally {
      if (review.phase === "starting") review.release();
    }
  }

  async selectProfile(
    { sender, senderFrame: frame }: IpcMainInvokeEvent,
    selection: unknown
  ): Promise<void> {
    const owner = this.profilesOwner;
    const workspaceId = this.workspaceId(sender, frame);
    if (
      !owner ||
      !frame ||
      !workspaceId ||
      this.documentFrame(sender, frame) ||
      this.nestedDeckFrame(sender, frame)
    )
      throw new Error("native_chat_profiles_unavailable");
    const href = frame.url;
    const chosen = chatProfileSelection(selection);
    if (this.selectingProfile.has(sender))
      throw new Error("native_chat_profile_selection_busy");
    const release = () => {
      if (this.selectingProfile.get(sender)?.release === release)
        this.selectingProfile.delete(sender);
      stopWatching();
    };
    const stopWatching = ipc_sender.watchNavigation(sender, release);
    this.selectingProfile.set(sender, { workspaceId, release });
    const requireCurrent = () => {
      if (
        this.selectingProfile.get(sender)?.release !== release ||
        frame.url !== href ||
        this.workspaceId(sender, frame) !== workspaceId
      )
        throw new Error("native_chat_scope_changed");
    };
    try {
      await this.workspaceOpenings.run(workspaceId, async () => {
        requireCurrent();
        await owner.select(workspaceId, chosen, requireCurrent);
        requireCurrent();
        const id = chosen.kind === "default" ? undefined : chosen.id;
        if (this.resolve(sender, workspaceId, id)?.workspaceId !== workspaceId)
          throw new Error("native_chat_profile_unavailable");
        const previous = this.profile(sender, frame, workspaceId);
        if (previous?.id === id) return;
        this.owners.get(sender)?.release();
        previous?.release();
        if (id) this.adoptProfile(sender, frame, href, workspaceId, id);
      });
    } finally {
      release();
    }
  }

  create(event: IpcMainInvokeEvent): Promise<NativeChatAttachment> {
    return this.attach(event, async (chat, checkOwner) => {
      const workspaceId = this.workspaceId(event.sender, event.senderFrame);
      if (!workspaceId) throw new Error("native_chat_scope_changed");
      const extension = this.chatExtensionScope(event, workspaceId);
      const session = await chat.create(extension.id);
      checkOwner();
      extension.check();
      return session;
    });
  }

  private chatExtensionScope(event: IpcMainInvokeEvent, workspaceId: string) {
    const id = this.resolveChatExtension?.(event, workspaceId);
    return {
      id,
      check: () => {
        if (this.resolveChatExtension?.(event, workspaceId) !== id)
          throw new Error("native_chat_extension_scope_changed");
      },
    };
  }

  acceptsPermissionMode(event: IpcMainInvokeEvent): boolean {
    const chat = this.owner(event).active.chat;
    return (
      chat.acceptsPermissionMode === true &&
      !!chat.permissionMode &&
      !!chat.setPermissionMode
    );
  }

  async permissionMode(
    event: IpcMainInvokeEvent,
    attachmentId: string
  ): Promise<NativeChatPermissionState> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (
      !chat.acceptsPermissionMode ||
      !chat.permissionMode ||
      attachment.sideOf
    )
      throw new Error("native_chat_permission_mode_unavailable");
    const state = await chat.permissionMode(attachment.session);
    this.revalidate(owner, attachment);
    return state;
  }

  async reviewPermissionMode(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    expectedRevision: unknown,
    requestId: unknown
  ): Promise<NativeChatPermissionReview> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (
      !chat.acceptsPermissionMode ||
      !chat.permissionMode ||
      !chat.setPermissionMode ||
      attachment.sideOf
    )
      throw new Error("native_chat_permission_mode_unavailable");
    if (
      !Number.isSafeInteger(expectedRevision) ||
      (expectedRevision as number) < 0 ||
      !token(requestId)
    )
      throw new Error("native_chat_permission_mode_invalid");
    const state = await chat.permissionMode(attachment.session);
    this.revalidate(owner, attachment);
    if (state.revision !== expectedRevision)
      throw new Error("permission_mode_revision_changed");
    if (!state.available.includes("full_access"))
      throw new Error("native_chat_permission_mode_unavailable");
    const catalog = await chat.catalogEntry(attachment.session);
    this.revalidate(owner, attachment);
    const review = {
      reviewId: randomUUID(),
      requestId,
      revision: expectedRevision as number,
      expiresAt: Date.now() + PERMISSION_REVIEW_TTL_MS,
    };
    attachment.permissionReview = review;
    return {
      reviewId: review.reviewId,
      chatTitle: catalog.title?.trim() || "New chat",
      workspaceName: owner.active.workspaceName || "This project",
    };
  }

  async setPermissionMode(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    expectedRevision: unknown,
    requestId: unknown,
    mode: unknown,
    answer?: unknown
  ): Promise<NativeChatPermissionState | null> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (
      !chat.acceptsPermissionMode ||
      !chat.permissionMode ||
      !chat.setPermissionMode ||
      attachment.sideOf
    )
      throw new Error("native_chat_permission_mode_unavailable");
    if (
      !Number.isSafeInteger(expectedRevision) ||
      (expectedRevision as number) < 0 ||
      !token(requestId) ||
      (mode !== "restricted" &&
        mode !== "full_access" &&
        mode !== "approve_for_me")
    )
      throw new Error("native_chat_permission_mode_invalid");
    const response = answer as
      | { reviewId?: unknown; confirmed?: unknown }
      | undefined;
    if (
      response !== undefined &&
      (!response ||
        typeof response !== "object" ||
        Array.isArray(response) ||
        Object.keys(response).length !== 2 ||
        !token(response.reviewId) ||
        typeof response.confirmed !== "boolean")
    )
      throw new Error("native_chat_permission_mode_invalid");
    const review = attachment.permissionReview;
    const reviewed =
      response &&
      review &&
      response.reviewId === review.reviewId &&
      review.requestId === requestId &&
      review.revision === expectedRevision &&
      Date.now() < review.expiresAt;
    if (response?.confirmed === false) {
      if (!reviewed)
        throw new Error("native_chat_permission_mode_review_changed");
      attachment.permissionReview = undefined;
      return null;
    }
    if (this.selectingPermissionMode.has(owner))
      throw new Error("native_chat_permission_mode_busy");
    this.selectingPermissionMode.add(owner);
    try {
      const state = await chat.permissionMode(attachment.session);
      this.revalidate(owner, attachment);
      if ((expectedRevision as number) > state.revision)
        throw new Error("permission_mode_revision_changed");
      if (!state.available.includes(mode))
        throw new Error("native_chat_permission_mode_unavailable");
      // A lost response can leave the app holding a consumed review token.
      // Already-Full retries still need the native exact request/revision proof;
      // they do not authorize a fresh transition from restricted access.
      if (
        response &&
        !reviewed &&
        !(mode === "full_access" && state.mode === "full_access")
      )
        throw new Error("native_chat_permission_mode_review_changed");
      if (
        mode === "full_access" &&
        state.mode !== "full_access" &&
        (!reviewed || response?.confirmed !== true)
      )
        throw new Error("native_chat_permission_mode_confirmation_required");
      const result = await chat.setPermissionMode(
        attachment.session,
        expectedRevision as number,
        requestId,
        mode
      );
      this.revalidate(owner, attachment);
      attachment.permissionReview = undefined;
      return result;
    } finally {
      this.selectingPermissionMode.delete(owner);
    }
  }

  async turnCapabilities(
    event: IpcMainInvokeEvent,
    value: unknown
  ): Promise<NativeChatTurnCapabilities> {
    const { workspaceId, check } = this.selectionScope(event);
    const target = selectionTarget(value);
    // A packaged worker may predate these optional fields. Its normal
    // selection support alone cannot establish support for either feature.
    if (
      this.scope(event.sender, event.senderFrame)?.chat
        .acceptsTurnCapabilities === false
    )
      return { status: "unsupported", speeds: [], webSearch: false };
    const read = () =>
      this.selections!.read(
        workspaceId,
        "sessionId" in target ? target.sessionId : null,
        "draftId" in target ? target.draftId : undefined,
        check
      );
    const selected = await read();
    check();
    if (!selected.available || !selected.selection)
      return { status: "unavailable", speeds: [], webSearch: false };
    const capabilities = this.profilesOwner?.turnCapabilities;
    if (!capabilities)
      return { status: "unsupported", speeds: [], webSearch: false };
    const result = await capabilities(
      workspaceId,
      selected.selection.profileId,
      selected.selection.modelId
    );
    check();
    // Switching a draft or session while discovery was in flight cannot publish
    // an authorization preview for the previously selected route.
    const latest = await read();
    check();
    if (
      !latest.available ||
      latest.revision !== selected.revision ||
      !isDeepStrictEqual(latest.selection, selected.selection)
    )
      return { status: "unavailable", speeds: [], webSearch: false };
    return result;
  }

  async selection(event: IpcMainInvokeEvent, value: unknown) {
    const { workspaceId, check } = this.selectionScope(event);
    const target = selectionTarget(value);
    const result = await ChatStartupTiming.measure("saved-selection", () =>
      this.selections!.read(
        workspaceId,
        "sessionId" in target ? target.sessionId : null,
        "draftId" in target ? target.draftId : undefined,
        check
      )
    );
    check();
    this.presentedSelections.set(event.sender, {
      frame: event.senderFrame!,
      href: event.senderFrame!.url,
      state: result,
    });
    return result;
  }

  async updateSelection(
    event: IpcMainInvokeEvent,
    value: unknown,
    expectedRevision: unknown,
    operationId: unknown,
    choice: unknown
  ) {
    const { workspaceId, check } = this.selectionScope(event);
    const target = selectionTarget(value);
    if (
      !Number.isSafeInteger(expectedRevision) ||
      (expectedRevision as number) < 0 ||
      !token(operationId) ||
      !choice ||
      typeof choice !== "object" ||
      Array.isArray(choice)
    )
      throw new Error("native_chat_selection_invalid");
    const selected = choice as {
      profileId?: unknown;
      effort?: unknown;
      speed?: unknown;
    };
    if (
      Object.keys(selected).length !==
        2 + Number(selected.speed !== undefined) ||
      (selected.profileId !== null &&
        !NativeChatProfiles.validId(selected.profileId))
    )
      throw new Error("native_chat_selection_invalid");
    if (selected.speed !== undefined) validateSpeed(selected.speed);
    const effort = agentEffort(selected.effort);
    if (!effort) throw new Error("native_chat_selection_invalid");
    const result = await this.selections!.update(
      workspaceId,
      target,
      expectedRevision as number,
      operationId,
      {
        profileId: selected.profileId as string | null,
        effort,
        ...(selected.speed && { speed: selected.speed }),
      },
      check
    );
    check();
    this.presentedSelections.set(event.sender, {
      frame: event.senderFrame!,
      href: event.senderFrame!.url,
      state: result,
    });
    return result;
  }

  private selectedSettings({
    sender,
    senderFrame,
  }: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">):
    | NativeChatSelections.View
    | undefined {
    const shown = this.presentedSelections.get(sender);
    return shown?.frame === senderFrame && shown.href === senderFrame?.url
      ? shown.state
      : undefined;
  }

  async createFromDraft(
    event: IpcMainInvokeEvent,
    draftId: unknown,
    manualApproval?: unknown
  ) {
    const { workspaceId, check: checkScope } = this.selectionScope(event);
    if (
      !token(draftId) ||
      (manualApproval !== undefined && manualApproval !== true)
    )
      throw new Error("native_chat_selection_invalid");
    const extension = this.chatExtensionScope(event, workspaceId);
    const check = () => {
      checkScope();
      extension.check();
    };
    const project =
      ipc_sender.pathname(event.senderFrame?.url) === "/desktop/workspace" &&
      !this.nestedDeckFrame(event.sender, event.senderFrame) &&
      !this.documentFrame(event.sender, event.senderFrame);
    const shown = this.selectedSettings(event);
    const creation = await this.selections!.prepareCreation(
      workspaceId,
      draftId,
      check,
      project ? (manualApproval ? "manual" : "automatic") : undefined,
      extension.id,
      shown?.target &&
        "draftId" in shown.target &&
        shown.target.draftId === draftId
        ? shown.revision
        : undefined
    );
    check();
    const active = this.scope(event.sender, event.senderFrame);
    const selected =
      active?.profileId !== undefined
        ? active.profileId
        : (this.profile(event.sender, event.senderFrame, workspaceId)?.id ??
          null);
    if (
      !active?.chat.acceptsInputRoutes &&
      selected !== creation.selection.connectionId
    )
      throw new Error("native_chat_selection_route_changed");
    const attached = await this.attach(event, async (chat, checkOwner) => {
      if (!chat.createSelected)
        throw new Error("native_chat_selection_unsupported");
      const checkCurrent = () => {
        checkOwner();
        check();
      };
      checkCurrent();
      const session = await chat.createSelected(creation);
      checkCurrent();
      if (project && creation.initialPermissionMode)
        await this.applyInitialPermissionMode(
          chat,
          session,
          creation.requestId,
          creation.initialPermissionMode,
          checkCurrent
        );
      if (project && creation.verifyManualApproval) {
        const state = chat.acceptsPermissionMode
          ? await chat.permissionMode?.(session)
          : undefined;
        checkCurrent();
        if (state?.sessionId !== session.id || state.mode !== "restricted")
          throw new Error("native_chat_permission_mode_initial_choice_changed");
      }
      return session;
    });
    check();
    await this.selections!.finishCreation(workspaceId, draftId);
    check();
    return { ...attached, firstInputId: creation.firstInputId };
  }

  private async applyInitialPermissionMode(
    chat: ActiveNativeChat["chat"],
    session: NativeChatSession,
    requestId: string,
    mode: "approve_for_me" | "restricted",
    check: () => void
  ): Promise<void> {
    if (
      !chat.acceptsPermissionMode ||
      !chat.permissionMode ||
      !chat.setPermissionMode
    )
      return;
    let state = await chat.permissionMode(session);
    check();
    for (let attempt = 0; attempt < 2; attempt++) {
      if (state.sessionId !== session.id)
        throw new Error("native_chat_permission_mode_invalid_response");
      if (mode === "approve_for_me") {
        if (
          state.revision !== 0 ||
          state.mode !== "restricted" ||
          !state.available.includes(mode)
        )
          return;
      } else if (state.mode === "restricted" && state.revision > 0) return;
      // A deliberate Ask choice advances even revision zero. A delayed Auto
      // update still expects revision zero and cannot undo it.
      const operation =
        mode === "restricted"
          ? `manual/${requestId}/${state.revision}`
          : requestId;
      let updated: NativeChatPermissionState;
      try {
        updated = await chat.setPermissionMode(
          session,
          state.revision,
          operation,
          mode
        );
      } catch (error) {
        check();
        const current = await chat
          .permissionMode(session)
          .catch(() => undefined);
        check();
        if (
          current?.sessionId !== session.id ||
          current.revision <= state.revision
        )
          throw error;
        // A lost reply or an explicit selection can advance native state.
        // Never repeat the Auto default. Ask may narrow a racing Auto update.
        if (mode === "approve_for_me" || current.mode === "restricted") return;
        if (attempt === 1) throw error;
        state = current;
        continue;
      }
      check();
      if (
        updated.sessionId !== session.id ||
        updated.revision !== state.revision + 1 ||
        updated.mode !== mode
      )
        throw new Error("native_chat_permission_mode_invalid_response");
      return;
    }
  }

  private selectionScope({ sender, senderFrame: frame }: IpcMainInvokeEvent) {
    const workspaceId = this.workspaceId(sender, frame);
    if (!this.selections || !frame || !workspaceId || this.disabled)
      throw new Error("native_chat_selection_unavailable");
    const href = frame.url;
    const check = () => {
      if (frame.url !== href || this.workspaceId(sender, frame) !== workspaceId)
        throw new Error("native_chat_scope_changed");
    };
    check();
    return { workspaceId, check };
  }

  private async retryReceipt(
    owner: Owner,
    attachment: Attachment,
    inputId: string,
    webSearch: unknown
  ): Promise<NativeChatAcceptance | null> {
    if (webSearch !== undefined && webSearch !== true)
      throw new Error("web_search_invalid");
    try {
      return await owner.active.chat.inputReceipt(
        attachment.session,
        inputId,
        webSearch === true
      );
    } catch (error) {
      if (error instanceof Error && error.message === "input_unavailable")
        return null;
      throw error;
    } finally {
      this.revalidate(owner, attachment);
    }
  }

  private async selectionAdmission(
    owner: Owner,
    attachment: Attachment,
    inputId: string,
    selectionRevision: unknown,
    webSearch?: unknown,
    image?: "inline" | "selected"
  ): Promise<{ prior: NativeChatAcceptance | null; revision: unknown }> {
    // A selected file's temporary custody can already be retired, independently
    // of selection revisions, model support or a side chat's inherited route.
    if (image === "selected") {
      const prior = await this.retryReceipt(
        owner,
        attachment,
        inputId,
        webSearch
      );
      if (prior) return { prior, revision: selectionRevision };
    }
    if (attachment.sideOf) return { prior: null, revision: selectionRevision };
    const shown = this.selectedSettings({
      sender: owner.sender,
      senderFrame: owner.frame,
    });
    const legacy =
      selectionRevision === undefined &&
      owner.active.chat.acceptsInputRoutes &&
      shown?.available &&
      shown.revision === 0 &&
      "sessionId" in shown.target &&
      shown.target.sessionId === attachment.session.id;
    if (selectionRevision === undefined && !legacy) {
      const requested =
        this.profile(owner.sender, owner.frame, owner.active.workspaceId)?.id ??
        null;
      if (
        (owner.active.profileId !== undefined
          ? owner.active.profileId
          : requested) !== requested
      )
        throw new Error("native_chat_selection_route_changed");
      return { prior: null, revision: selectionRevision };
    }
    if (
      (!legacy &&
        (!Number.isSafeInteger(selectionRevision) ||
          (selectionRevision as number) < 1)) ||
      !this.selections
    )
      throw new Error("native_chat_selection_invalid");
    // An accepted retry observes its original capture before newer settings.
    if (image !== "selected") {
      const prior = await this.retryReceipt(
        owner,
        attachment,
        inputId,
        webSearch
      );
      if (prior) return { prior, revision: selectionRevision };
    }
    const state = await this.selections.prepareInput(
      owner.active.workspaceId,
      attachment.session.id,
      legacy ? 0 : (selectionRevision as number),
      () => this.revalidate(owner, attachment),
      owner.active.chat.acceptsInputRoutes === true
    );
    this.revalidate(owner, attachment);
    const active =
      owner.active.profileId !== undefined
        ? owner.active.profileId
        : (this.profile(owner.sender, owner.frame, owner.active.workspaceId)
            ?.id ?? null);
    if (
      !owner.active.chat.acceptsInputRoutes &&
      state.selection.connectionId !== active
    )
      throw new Error("native_chat_selection_revision_changed");
    if (image && owner.active.chat.acceptsInputRoutes) {
      const supported = await this.modelAcceptsImage(owner, {
        profileId: state.selection.connectionId,
        modelId: state.selection.model,
        effort: state.selection.effort,
      });
      state.check();
      if (!supported) throw new Error("image_input_unavailable");
    }
    state.check();
    return { prior: null, revision: state.revision || undefined };
  }

  load(
    event: IpcMainInvokeEvent,
    sessionId: string
  ): Promise<NativeChatAttachment> {
    return ChatStartupTiming.measure("session-attach", () =>
      this.attach(event, (chat) => chat.load(sessionId), sessionId)
    );
  }

  async openWindow(
    event: IpcMainInvokeEvent,
    open:
      | ((
          workspaceId: string,
          target: NativeChatWindowTarget,
          current: () => boolean
        ) => boolean | Promise<boolean>)
      | undefined,
    ...args: unknown[]
  ): Promise<void> {
    const [id] = args;
    if (args.length !== 1)
      throw new Error("native_chat_window_request_invalid");
    if (
      !open ||
      ipc_sender.pathname(event.senderFrame?.url) !== "/desktop/workspace"
    )
      throw new Error("native_chat_window_unavailable");
    const draft = record(id);
    const checkpoint = record(draft?.checkpoint);
    if (
      draft &&
      token(draft.draftId) &&
      checkpoint &&
      (checkpoint.document === null || token(checkpoint.document)) &&
      (checkpoint.attachment === null || token(checkpoint.attachment))
    ) {
      const { workspaceId, check } = this.selectionScope(event);
      const draftId = draft.draftId;
      const profileId = this.selectedSettings(event)?.selection?.profileId;
      const current = () => {
        try {
          check();
          const target = this.selectedSettings(event)?.target;
          return !!target && "draftId" in target && target.draftId === draftId;
        } catch {
          return false;
        }
      };
      if (
        !current() ||
        !(await open(
          workspaceId,
          {
            draftId,
            ...(profileId && { profileId }),
            checkpoint: {
              document: checkpoint.document,
              attachment: checkpoint.attachment,
            },
          },
          current
        ))
      )
        throw new Error("native_chat_window_unavailable");
      return;
    }
    if (!token(id)) throw new Error("native_chat_window_request_invalid");
    const { owner, attachment } = this.requireAttachment(event, id);
    if (attachment.sideOf) throw new Error("native_chat_window_unavailable");

    const { workspaceId, chat } = owner.active;
    const session = attachment.session;
    const wasPresented = attachment.presented === true;
    const check = () => {
      this.revalidate(owner, attachment);
      if (this.deleting.has(session) || chat.ownsSession?.(session) === false)
        throw new Error("native_chat_session_deleted");
    };
    check();
    const saved = await this.selections?.read(
      workspaceId,
      session.id,
      undefined,
      check
    );
    check();
    const sourceProfileId =
      owner.active.profileId !== undefined
        ? owner.active.profileId
        : this.profile(owner.sender, owner.frame, workspaceId)?.id;
    const profileId = saved?.selection
      ? saved.selection.profileId
      : sourceProfileId;
    const resolveRoute = () => {
      const active = this.resolve(
        owner.sender,
        workspaceId,
        profileId ?? undefined
      );
      if (
        active?.workspaceId === workspaceId &&
        (active.chat.acceptsInputRoutes ||
          (active.profileId ?? null) === (profileId ?? null))
      )
        return active;
    };
    let targetRoute = owner.active;
    if ((profileId ?? null) !== (sourceProfileId ?? null)) {
      // Starting another connection can drain this workspace's live worker.
      const resolved = resolveRoute();
      if (!resolved) throw new Error("native_chat_window_unavailable");
      targetRoute = resolved;
    }
    const target =
      targetRoute.chat === chat
        ? session
        : await targetRoute.chat.load(session.id);
    const targetCurrent = () =>
      (targetRoute === owner.active ||
        sameActive(targetRoute, resolveRoute() ?? null)) &&
      !this.deleting.has(target) &&
      targetRoute.chat.ownsSession?.(target) !== false;
    check();
    if (!targetCurrent()) throw new Error("native_chat_window_unavailable");
    if (
      !(await open(
        workspaceId,
        { session: target, ...(profileId && { profileId }) },
        () => {
          try {
            check();
            return (
              targetCurrent() &&
              (!wasPresented || attachment.presented === true)
            );
          } catch {
            return false;
          }
        }
      ))
    )
      throw new Error("native_chat_window_unavailable");
  }

  commands(
    event: IpcMainInvokeEvent,
    attachmentId: string
  ): readonly NativeChatCommand[] {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    return owner.active.chat.commands?.(attachment.session) ?? [];
  }

  async runCommand(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    command: unknown,
    requestId: unknown
  ): Promise<NativeChatCommandResult> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    if ((command !== "compact" && command !== "fork") || !token(requestId))
      throw new Error("native_chat_command_invalid");
    const chat = owner.active.chat;
    if (!chat.runCommand) throw new Error("native_chat_command_unavailable");
    const result = await chat.runCommand(
      attachment.session,
      command,
      requestId,
      () => this.revalidate(owner, attachment)
    );
    this.revalidate(owner, attachment);
    return result;
  }

  async startCompaction(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    requestId: unknown
  ): Promise<NativeChatCompactionAdmission> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    if (!token(requestId)) throw new Error("native_chat_command_invalid");
    const chat = owner.active.chat;
    if (!chat.startCompaction)
      throw new Error("native_chat_command_unavailable");
    const admission = await chat.startCompaction(
      attachment.session,
      requestId,
      () => this.revalidate(owner, attachment)
    );
    try {
      this.revalidate(owner, attachment);
    } catch (cause) {
      throw new Error("native_chat_command_unverified", { cause });
    }
    return admission;
  }

  prepareRevision(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: unknown,
    messageId: unknown
  ): Promise<NativeChatRevisionTarget> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const snapshot = requireObservation(attachment, observationId);
    const chat = owner.active.chat;
    if (!chat.prepareRevision || typeof messageId !== "string")
      throw new Error("native_chat_revision_unavailable");
    return chat.prepareRevision(
      attachment,
      attachment.session,
      snapshot,
      messageId,
      (expected) =>
        this.revalidateRevision(owner, attachment, "prepare", expected)
    );
  }

  revise(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    value: unknown
  ): Promise<NativeChatRevisionReceipt> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    const revise = chat.revise;
    const input = record(value);
    if (
      !revise ||
      !input ||
      Object.keys(input).length !== (input.effort === undefined ? 3 : 4) ||
      !token(input.reviewId) ||
      typeof input.text !== "string" ||
      (input.operatingRegime !== "act" && input.operatingRegime !== "plan")
    )
      throw new Error("native_chat_revision_unavailable");
    const { reviewId, text, operatingRegime } = input;
    const effort = agentEffort(input.effort);
    return this.admit(owner, attachment, () =>
      revise.call(
        chat,
        attachment,
        attachment.session,
        {
          reviewId,
          text,
          operatingRegime,
          ...(effort && { effort }),
        },
        (expected) =>
          this.revalidateRevision(owner, attachment, "apply", expected)
      )
    );
  }

  async subagentActivity(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    afterChildId: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (
      !chat.subagentActivity ||
      (afterChildId !== undefined && typeof afterChildId !== "string")
    )
      throw new Error("native_chat_subagent_activity_unavailable");
    const result = await chat.subagentActivity(
      attachment.session,
      afterChildId,
      () => this.revalidate(owner, attachment)
    );
    this.revalidate(owner, attachment);
    return result;
  }

  async subagentConversation(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    childId: unknown,
    before: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (
      !chat.subagentConversation ||
      typeof childId !== "string" ||
      (before !== undefined && typeof before !== "string")
    )
      throw new Error("native_chat_subagent_activity_unavailable");
    const result = await chat.subagentConversation(
      attachment,
      attachment.session,
      childId,
      before,
      () => this.revalidate(owner, attachment)
    );
    this.revalidate(owner, attachment);
    return result;
  }

  listSubagents(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    afterChildId: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (
      !chat.listSubagents ||
      (afterChildId !== undefined && typeof afterChildId !== "string")
    )
      throw new Error("native_chat_subagent_unavailable");
    return chat.listSubagents(attachment.session, afterChildId, () =>
      this.revalidate(owner, attachment)
    );
  }

  inspectSubagent(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    childId: unknown,
    inputId: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (
      !chat.inspectSubagent ||
      typeof childId !== "string" ||
      (inputId !== undefined && typeof inputId !== "string")
    )
      throw new Error("native_chat_subagent_unavailable");
    return chat.inspectSubagent(
      attachment,
      attachment.session,
      childId,
      inputId,
      () => this.revalidate(owner, attachment)
    );
  }

  createSubagent(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    value: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    const input = record(value);
    if (
      !chat.createSubagent ||
      !input ||
      Object.keys(input).length !== 3 ||
      !token(input.requestId) ||
      typeof input.name !== "string" ||
      typeof input.workTurns !== "number"
    )
      throw new Error("native_chat_subagent_invalid_input");
    return chat.createSubagent(
      attachment.session,
      {
        requestId: input.requestId,
        name: input.name,
        workTurns: input.workTurns,
      },
      () => this.revalidate(owner, attachment)
    );
  }

  assignSubagent(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    value: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    const input = record(value);
    if (
      !chat.assignSubagent ||
      !input ||
      Object.keys(input).length !== 4 ||
      typeof input.childId !== "string" ||
      !token(input.parentObservationId) ||
      !token(input.inputId) ||
      typeof input.instructions !== "string"
    )
      throw new Error("native_chat_subagent_invalid_input");
    const assignment = {
      childId: input.childId,
      parentObservationId: input.parentObservationId,
      inputId: input.inputId,
      instructions: input.instructions,
    };
    return chat.assignSubagent(
      attachment,
      attachment.session,
      assignment,
      () => requireObservation(attachment, assignment.parentObservationId),
      () => this.revalidate(owner, attachment)
    );
  }

  stopSubagent(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    stopObservationId: unknown,
    requestId: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (!chat.stopSubagent || !token(stopObservationId) || !token(requestId))
      throw new Error("native_chat_subagent_invalid_input");
    return chat.stopSubagent(
      attachment,
      attachment.session,
      stopObservationId,
      requestId,
      () => this.revalidate(owner, attachment)
    );
  }

  controlSubagentTurn(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: unknown,
    requestId: unknown,
    control: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (!chat.controlSubagentTurn || !token(observationId) || !token(requestId))
      throw new Error("native_chat_subagent_invalid_input");
    return chat.controlSubagentTurn(
      attachment,
      attachment.session,
      observationId,
      requestId,
      control,
      () => this.revalidate(owner, attachment)
    );
  }

  controlSubagentChild(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: unknown,
    requestId: unknown,
    control: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (
      !chat.controlSubagentChild ||
      !token(observationId) ||
      !token(requestId)
    )
      throw new Error("native_chat_subagent_invalid_input");
    return chat.controlSubagentChild(
      attachment,
      attachment.session,
      observationId,
      requestId,
      control,
      () => this.revalidate(owner, attachment)
    );
  }

  async catalogEntry(
    event: IpcMainInvokeEvent,
    attachmentId: string
  ): Promise<NativeChatCatalogEntry> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const { chat } = owner.active;
    try {
      if (chat.ownsSession && !chat.ownsSession(attachment.session))
        throw new Error("session_missing");
      const entry = await chat.catalogEntry(attachment.session);
      this.revalidate(owner, attachment);
      return this.deletableEntry(owner, entry);
    } catch (error) {
      if (
        error instanceof Error &&
        ["session_missing", "session_catalog_entry_missing"].includes(
          error.message
        )
      ) {
        this.revalidate(owner, attachment);
        this.retireAttachments(owner.active, attachment.session);
        throw new Error("native_chat_session_deleted");
      }
      throw error;
    }
  }

  async organize(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    change: unknown
  ): Promise<
    NativeChatCatalogEntry &
      NativeChatLifecycleOutcome & { archiveUndo?: string }
  > {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const { chat } = owner.active;
    const archiveRevision =
      chat.unarchiveCatalog &&
      !attachment.sideOf &&
      ipc_sender.pathname(owner.href) === "/desktop/workspace" &&
      typeof change === "object" &&
      change !== null &&
      "archived" in change &&
      change.archived === true &&
      "revision" in change &&
      typeof change.revision === "number"
        ? change.revision
        : undefined;
    const previous =
      archiveRevision === undefined
        ? null
        : await chat.catalogEntry(attachment.session).catch(() => null);
    if (archiveRevision !== undefined) this.revalidate(owner, attachment);
    const entry = await chat.organize(attachment.session, change);
    this.revalidate(owner, attachment);
    const result = this.deletableEntry(owner, entry);
    if (
      !previous ||
      previous.archived ||
      previous.revision !== archiveRevision ||
      !entry.archived ||
      previous.sessionId !== attachment.session.id ||
      entry.sessionId !== attachment.session.id ||
      entry.revision <= previous.revision
    )
      return result;

    const receipt = randomUUID();
    owner.archiveUndos.set(receipt, {
      sessionId: entry.sessionId,
      revision: entry.revision,
      expiresAt: Date.now() + ARCHIVE_UNDO_TTL_MS,
    });
    if (owner.archiveUndos.size > MAX_ARCHIVE_UNDOS) {
      const oldest = owner.archiveUndos.keys().next().value;
      if (oldest) owner.archiveUndos.delete(oldest);
    }
    return { ...result, archiveUndo: receipt };
  }

  async renameSavedChat(
    event: IpcMainInvokeEvent,
    id: unknown,
    change?: unknown
  ): Promise<NativeChatCatalogEntry> {
    const owner = this.owner(event);
    const { chat } = owner.active;
    if (
      ipc_sender.pathname(owner.href) !== "/desktop/workspace" ||
      !chat.renameSavedChat ||
      typeof id !== "string"
    )
      throw new Error("native_chat_lifecycle_unavailable");
    const result = await chat.renameSavedChat(id, change);
    this.revalidate(owner);
    return result;
  }

  async undoArchive(
    event: IpcMainInvokeEvent,
    receipt: unknown
  ): Promise<NativeChatLifecycleOutcome | undefined> {
    const owner = this.owners.get(event.sender);
    if (
      !owner ||
      owner.frame !== event.senderFrame ||
      ipc_sender.pathname(owner.href) !== "/desktop/workspace" ||
      !token(receipt)
    )
      throw new Error("native_chat_archive_undo_unavailable");
    this.revalidate(owner);
    const target = owner.archiveUndos.get(receipt);
    owner.archiveUndos.delete(receipt);
    const { chat } = owner.active;
    if (!target || target.expiresAt <= Date.now() || !chat.unarchiveCatalog)
      throw new Error("native_chat_archive_undo_unavailable");
    const result = await chat.unarchiveCatalog(
      target.sessionId,
      target.revision
    );
    this.revalidate(owner);
    return result;
  }

  async deleteSavedChat(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: unknown,
    catalogRevision: unknown
  ): Promise<boolean> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    const session = attachment.session;
    const confirm = this.confirmDeletion;
    if (!confirm || !chat.acceptsSavedChatDeletion || !chat.deleteSavedChat)
      throw new Error("native_chat_deletion_unavailable");
    if (
      !token(observationId) ||
      typeof catalogRevision !== "number" ||
      !Number.isSafeInteger(catalogRevision) ||
      catalogRevision < 0
    )
      throw new Error("native_chat_deletion_invalid");
    if (this.deleting.has(session))
      throw new Error("native_chat_deletion_in_progress");
    this.deleting.add(session);
    try {
      let reviewed = attachment.deletion;
      const retry = !!reviewed;
      if (!reviewed) {
        const snapshot = requireObservation(attachment, observationId);
        if (snapshot.current || snapshot.queuedInputs)
          throw new Error("session_deletion_requires_idle");
        const entry = await chat.catalogEntry(session);
        this.revalidate(owner, attachment);
        if (
          entry.sessionId !== session.id ||
          entry.revision !== catalogRevision
        )
          throw new Error("session_catalog_revision_changed");
        const preview = await chat.previewSavedChatDeletion?.(session);
        const checkReview = () => {
          this.revalidate(owner, attachment);
          if (
            preview &&
            attachment.latestObservation?.sessionRevision !==
              snapshot.sessionRevision
          )
            throw new Error("stale_session_revision");
        };
        checkReview();
        const confirmed = await confirm(
          owner.sender,
          entry.title,
          ...(preview?.ownedChildren ? [preview.ownedChildren] : [])
        );
        if (!confirmed) {
          this.revalidate(owner, attachment);
          return false;
        }
        checkReview();
        reviewed = {
          requestId: randomUUID(),
          snapshot,
          catalogRevision,
          ...(preview && { expectedOwnedChildren: preview.ownedChildrenBasis }),
        };
        attachment.deletion = reviewed;
      }
      try {
        await chat.deleteSavedChat(
          session,
          reviewed.snapshot,
          reviewed.catalogRevision,
          reviewed.requestId,
          ...(reviewed.expectedOwnedChildren
            ? [reviewed.expectedOwnedChildren]
            : [])
        );
      } catch (error) {
        const pending =
          retry &&
          error instanceof Error &&
          (error.message === "session_deletion_in_progress" ||
            error.message === "session_deletion_observation_in_progress");
        if (!pending && !NativeAgentDeletion.isUnverified(error))
          attachment.deletion = undefined;
        throw error;
      }
      this.retireAttachments(owner.active, session);
      this.revalidate(owner);
      return true;
    } finally {
      this.deleting.delete(session);
    }
  }

  /**
   * Open a new side chat of an attached chat in the same frame. A chat can
   * have several; the host bounds how many. Each side chat becomes an
   * ordinary attachment of that frame: every chat method takes it, and no
   * other frame can name it.
   */
  async openSideChat(
    event: IpcMainInvokeEvent,
    attachmentId: string
  ): Promise<NativeChatSideAttachment> {
    const { owner, attachment: parent } = this.requireAttachment(
      event,
      attachmentId
    );
    if (parent.sideOf) throw new Error("native_chat_side_nested_unavailable");
    if (owner.pending + owner.attachments.size >= MAX_ATTACHMENTS)
      throw new Error("native_chat_attachment_limit");
    const link: SideLink = {};
    const sides = (parent.sides ??= new Set());
    sides.add(link);
    owner.pending += 1;
    const chat = owner.active.chat;
    link.opening = (async () => {
      const opened = await chat.openSideChat(parent.session);
      try {
        this.revalidate(owner, parent);
        if (!parent.sides?.has(link))
          throw new Error("native_chat_side_unavailable");
      } catch (error) {
        await chat.closeSideChat(opened.session).catch(() => {});
        throw error;
      }
      const side: Attachment = {
        ...emptyAttachment(opened.session),
        sideOf: { parent, side: opened.side },
      };
      link.attachment = side;
      owner.attachments.set(side.id, side);
      this.recordShown(owner, opened.session);
      return side;
    })()
      .catch((error: unknown) => {
        parent.sides?.delete(link);
        throw error;
      })
      .finally(() => {
        owner.pending -= 1;
        link.opening = undefined;
      });
    return sideAttachment(await link.opening);
  }

  setPresented(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    visible: unknown
  ): void {
    if (typeof visible !== "boolean")
      throw new Error("native_chat_presentation_invalid");
    this.requireAttachment(event, attachmentId).attachment.presented = visible;
  }

  /** Undefined for any surface that does not own this precise native session. */
  chatPresentation(
    sender: WebContents,
    session: NativeChatSession
  ): boolean | undefined {
    const owner = this.owners.get(sender);
    if (!owner) return;
    const attachment = [...owner.attachments.values()].find(
      (item) => item.session === session
    );
    if (!attachment) return;
    try {
      this.revalidate(owner, attachment);
      return attachment.presented === true;
    } catch {
      return;
    }
  }

  /** Discard a side chat by its own attachment. */
  async closeSideChat(
    event: IpcMainInvokeEvent,
    sideAttachmentId: string
  ): Promise<void> {
    const { owner, attachment } = this.requireAttachment(
      event,
      sideAttachmentId
    );
    const side = sideLink(attachment);
    if (!side) throw new Error("native_chat_side_unavailable");
    await this.releaseSide(owner, side.parent, side.link);
    this.revalidate(owner);
  }

  detach(event: IpcMainInvokeEvent, attachmentId: string): void {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    // A side chat lives only through its attachment; detaching discards it.
    const side = sideLink(attachment);
    if (side) {
      void this.releaseSide(owner, side.parent, side.link).catch(() => {});
      return;
    }
    this.dropAttachment(owner, attachment);
    void this.releaseSides(owner, attachment).catch(() => {});
  }

  publishEditorSurfaces(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    value: unknown,
    revision?: unknown
  ): void {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const document = this.documentFrame(owner.sender, owner.frame);
    const rootDeck = this.deckFrames.get(owner.sender);
    const deck =
      this.nestedDeckFrame(owner.sender, owner.frame) ??
      (rootDeck?.frame === owner.frame && rootDeck.href === owner.href
        ? rootDeck
        : undefined);
    const file = document ?? deck;
    const snapshot = NativeEditorSurfaces.parse(value);
    if (
      !snapshot ||
      (revision !== undefined &&
        (typeof revision !== "number" ||
          !Number.isSafeInteger(revision) ||
          revision < 1))
    )
      throw new Error("native_chat_editor_surfaces_invalid");
    if (
      snapshot.selection?.kind === "document" &&
      snapshot.selection.placement?.boardPath === "/" &&
      !deck
    )
      throw new Error("native_chat_editor_surfaces_invalid");
    if (
      file &&
      (revision !== undefined ||
        snapshot.truncated ||
        (snapshot.active === null
          ? snapshot.open.length !== 0
          : snapshot.open.length !== 1 ||
            (document
              ? snapshot.active !== DOCUMENT_SURFACE
              : !NativeEditorSurfaces.isSvgPath(snapshot.active))))
    )
      throw new Error("native_chat_editor_surfaces_invalid");
    if (deck) attachment.deckEditorSurface = snapshot;
    if (attachment.editorSurfaces) {
      attachment.editorSurfaces.update(snapshot, revision);
    } else {
      attachment.editorSurfaces = owner.active.chat.registerEditorSurfaces?.(
        attachment.session,
        snapshot,
        () => this.revalidate(owner, attachment),
        file
          ? undefined
          : (request) =>
              owner.frame.send(IPC_CHANNELS.NATIVE_CHAT_EDITOR_SURFACE_OPEN, {
                attachmentId: attachment.id,
                ...request,
              }),
        revision,
        async (request, signal) => {
          const slide = attachment.deckEditorSurface;
          if (deck && !slide?.active) return { kind: "unavailable" };
          if (file) await file.recheck();
          const result = await this.svgTextReplies.dispatch(
            attachment.id,
            request,
            () => {
              this.revalidate(owner, attachment);
              owner.frame.send(IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_TEXT, {
                attachmentId: attachment.id,
                ...request,
              });
            },
            signal
          );
          if (file) await file.recheck();
          if (
            deck &&
            (attachment.deckEditorSurface !== slide ||
              ("path" in result && result.path !== slide?.active))
          )
            throw new Error("native_chat_svg_text_unverified");
          return result;
        },
        file
          ? undefined
          : this.browserTools?.lease(owner.sender, owner.frame, () =>
              this.revalidate(owner, attachment)
            ),
        async (request, signal) => {
          const slide = attachment.deckEditorSurface;
          if (
            deck &&
            (!slide ||
              (slide.selection
                ? !NativeEditorSelection.sameSubject(
                    slide.selection,
                    request.subject
                  )
                : !slide.active || request.path !== slide.active))
          )
            return { kind: "stale" };
          try {
            if (file) await file.recheck();
            this.revalidate(owner, attachment);
          } catch {
            return { kind: "stale" };
          }
          if (deck && attachment.deckEditorSurface !== slide)
            return { kind: "stale" };
          const result = await this.svgSelectionReplies.dispatch(
            attachment.id,
            request,
            () =>
              owner.frame.send(IPC_CHANNELS.NATIVE_CHAT_EDITOR_SVG_SELECTION, {
                attachmentId: attachment.id,
                ...request,
              }),
            signal
          );
          if (file) await file.recheck();
          this.revalidate(owner, attachment);
          if (
            deck &&
            (attachment.deckEditorSurface !== slide ||
              ("path" in result && result.path !== request.path))
          )
            throw new Error("native_chat_svg_selection_unverified");
          return result;
        }
      );
    }
  }

  replyEditorSvgText(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    callId: unknown,
    value: unknown
  ): void {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    if (this.documentFrame(owner.sender, owner.frame)) {
      const result = NativeEditorSvgText.result(value);
      if (result && "path" in result && result.path !== DOCUMENT_SURFACE)
        return this.svgTextReplies.respond(attachment.id, callId, null);
    }
    this.svgTextReplies.respond(attachment.id, callId, value);
  }

  replyEditorSvgSelection(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    callId: unknown,
    value: unknown
  ): void {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const result = NativeEditorSelection.result(value);
    if (
      result &&
      "path" in result &&
      this.documentFrame(owner.sender, owner.frame) &&
      result.path !== DOCUMENT_SURFACE
    )
      return this.svgSelectionReplies.respond(attachment.id, callId, null);
    this.svgSelectionReplies.respond(attachment.id, callId, result);
  }

  async captureEditorContext(
    event: IpcMainInvokeEvent
  ): Promise<string | null> {
    if (
      ipc_sender.pathname(event.senderFrame?.url) !== "/desktop/workspace" ||
      !this.scope(event.sender, event.senderFrame)?.chat.acceptsEditorContext
    )
      return null;
    const owner = this.owner(event);
    const observation = await this.browserTools?.captureEditorObservation(
      owner.sender
    );
    this.revalidate(owner);
    if (!observation) return null;
    const encoded = JSON.stringify(observation);
    const identifier = /^[a-z][a-z0-9-]{0,63}$/;
    if (
      Buffer.byteLength(encoded) > MAX_UPDATE_BYTES ||
      !identifier.test(observation.kind) ||
      !identifier.test(observation.surface) ||
      !Number.isSafeInteger(observation.sampledAt) ||
      observation.sampledAt < 1 ||
      !record(observation.payload)
    )
      throw new Error("native_chat_editor_context_invalid");
    const id = randomUUID();
    if (owner.editorContexts.size >= MAX_ATTACHMENTS) {
      const oldest = owner.editorContexts.keys().next().value;
      if (oldest) owner.editorContexts.delete(oldest);
    }
    owner.editorContexts.set(id, {
      observation: JSON.parse(encoded) as NativeEditorObservation,
    });
    return id;
  }

  private editorContext(
    owner: Owner,
    attachment: Attachment,
    inputId: string,
    id: unknown
  ): NativeEditorObservation | undefined {
    if (id === undefined) return undefined;
    const capture = token(id) ? owner.editorContexts.get(id) : undefined;
    if (
      !capture ||
      !owner.active.chat.acceptsEditorContext ||
      (capture.inputId !== undefined && capture.inputId !== inputId) ||
      (capture.session !== undefined && capture.session !== attachment.session)
    )
      throw new Error("native_chat_editor_context_unavailable");
    capture.inputId = inputId;
    capture.session = attachment.session;
    return capture.observation;
  }

  private editorToolContext(
    owner: Owner,
    inputId: string,
    text: string,
    mode: NativeChatOperatingRegime | undefined,
    value: unknown
  ) {
    if (value === undefined) return;
    const capture = NativeEditorSelection.capture(value);
    const targetId = capture?.targetId ?? value;
    if (
      !NativeEditorSelection.isId(targetId) ||
      mode !== "act" ||
      typeof inputId !== "string" ||
      !/^[A-Za-z0-9_.:@/-]{1,256}$/.test(inputId) ||
      typeof text !== "string" ||
      text.trim().length === 0
    )
      throw new Error("native_chat_editor_tool_context_invalid");
    if (owner.active.chat.acceptsEditorToolContext)
      return {
        targetId,
        inputId,
        ...(capture && { subject: capture.subject }),
      };
  }

  private admit<T>(owner: Owner, attachment: Attachment, action: () => T): T {
    const { chat } = owner.active;
    return chat.withQuestionBatchPreference
      ? chat.withQuestionBatchPreference(
          attachment.acceptsQuestionBatches === true,
          action
        )
      : action();
  }

  async submit(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    inputId: string,
    text: string,
    regime?: unknown,
    effort?: unknown,
    svgTargetId?: unknown,
    selectionRevision?: unknown,
    editorContextId?: unknown,
    editorToolContextId?: unknown,
    webSearch?: unknown,
    skills?: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const mode = operatingRegime(regime);
    const context = this.editorToolContext(
      owner,
      inputId,
      text,
      mode,
      editorToolContextId
    );
    const { prior, revision } = await this.selectionAdmission(
      owner,
      attachment,
      inputId,
      selectionRevision,
      webSearch
    );
    this.revalidate(owner, attachment);
    if (prior && !owner.active.chat.acceptsEditorToolContext) return prior;
    if (
      svgTargetId !== undefined &&
      (mode !== "act" || !NativeEditorSvgText.isId(svgTargetId))
    )
      throw new Error("native_chat_svg_text_target_invalid");
    const selected = agentEffort(effort);
    const surfaces =
      mode === "act"
        ? attachment.editorSurfaces?.selection(svgTargetId, context)
        : undefined;
    const result = await this.admit(owner, attachment, () =>
      owner.active.chat.submit(
        attachment.session,
        inputId,
        text,
        mode,
        ...submitSelections(
          surfaces,
          selected,
          revision,
          this.editorContext(owner, attachment, inputId, editorContextId),
          webSearch,
          skills
        )
      )
    ).catch((error: unknown) => receiptAfterBrowserChange(error, prior));
    this.revalidate(owner, attachment);
    return result;
  }

  async submitMessage(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    input: unknown
  ): Promise<NativeChatAcceptance> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const data = record(input);
    if (typeof data?.inputId !== "string")
      throw new Error("native_chat_message_context_invalid");
    const { chat } = owner.active;
    const submit = chat.submitMessage;
    if (!submit) throw new Error("native_chat_message_context_unavailable");
    // Apply the same route and provider choice checks as other submits. A
    // captured retry still reaches the host to verify its accepted context.
    const { revision } = await this.selectionAdmission(
      owner,
      attachment,
      data.inputId,
      data.selectionRevision,
      data.webSearch
    );
    this.revalidate(owner, attachment);
    const result = await this.admit(owner, attachment, () =>
      submit.call(
        chat,
        attachment.session,
        withInputRevision(input, revision),
        data.operatingRegime === "act"
          ? attachment.editorSurfaces?.selection()
          : undefined
      )
    );
    this.revalidate(owner, attachment);
    return result;
  }

  async enqueue(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    inputId: string,
    text: string,
    regime?: unknown,
    effort?: unknown,
    svgTargetId?: unknown,
    selectionRevision?: unknown,
    editorContextId?: unknown,
    editorToolContextId?: unknown,
    webSearch?: unknown,
    skills?: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const mode = operatingRegime(regime);
    const context = this.editorToolContext(
      owner,
      inputId,
      text,
      mode,
      editorToolContextId
    );
    const { prior, revision } = await this.selectionAdmission(
      owner,
      attachment,
      inputId,
      selectionRevision,
      webSearch
    );
    this.revalidate(owner, attachment);
    if (prior && !owner.active.chat.acceptsEditorToolContext) return prior;
    if (
      svgTargetId !== undefined &&
      (mode !== "act" || !NativeEditorSvgText.isId(svgTargetId))
    )
      throw new Error("native_chat_svg_text_target_invalid");
    const selected = agentEffort(effort);
    const surfaces =
      mode === "act"
        ? attachment.editorSurfaces?.selection(svgTargetId, context)
        : undefined;
    const result = await this.admit(owner, attachment, () =>
      owner.active.chat.enqueue(
        attachment.session,
        inputId,
        text,
        mode,
        ...submitSelections(
          surfaces,
          selected,
          revision,
          this.editorContext(owner, attachment, inputId, editorContextId),
          webSearch,
          skills
        )
      )
    ).catch((error: unknown) => receiptAfterBrowserChange(error, prior));
    this.revalidate(owner, attachment);
    return result;
  }

  acceptsLibrarySelection(event: IpcMainInvokeEvent): boolean {
    const { chat } = this.owner(event).active;
    return chat.acceptsLibrarySelection === true;
  }

  acceptsLibraryReferences(event: IpcMainInvokeEvent): boolean {
    return this.owner(event).active.chat.acceptsLibraryReferences === true;
  }

  async submitWithLibrarySelection(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    inputId: string,
    text: string,
    regime?: unknown,
    effort?: unknown,
    selectionRevision?: unknown,
    editorContextId?: unknown,
    webSearch?: unknown,
    skills?: unknown
  ): Promise<NativeChatAcceptance> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const { prior, revision } = await this.selectionAdmission(
      owner,
      attachment,
      inputId,
      selectionRevision,
      webSearch
    );
    if (prior) return prior;
    const { chat } = owner.active;
    const submit = chat.submitWithLibrarySelection;
    if (!chat.acceptsLibrarySelection || !submit)
      throw new Error("native_chat_library_selection_unavailable");
    const mode = operatingRegime(regime);
    const surfaces =
      mode === "act" ? attachment.editorSurfaces?.selection() : undefined;
    const result = await this.admit(owner, attachment, () =>
      submit.call(
        chat,
        attachment.session,
        inputId,
        text,
        mode,
        ...submitSelections(
          surfaces,
          agentEffort(effort),
          revision,
          this.editorContext(owner, attachment, inputId, editorContextId),
          webSearch,
          skills
        )
      )
    );
    this.revalidate(owner, attachment);
    return result;
  }

  acceptsEffort(event: IpcMainInvokeEvent): boolean {
    return this.owner(event).active.chat.acceptsEffort === true;
  }

  acceptsBackgroundProcesses(event: IpcMainInvokeEvent): boolean {
    const { chat } = this.owner(event).active;
    return (
      chat.acceptsBackgroundProcesses === true &&
      !!chat.listBackgroundProcesses &&
      !!chat.stopBackgroundProcesses
    );
  }

  async backgroundProcesses(
    event: IpcMainInvokeEvent,
    attachmentId: string
  ): Promise<readonly NativeChatBackgroundProcess[]> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const list = owner.active.chat.listBackgroundProcesses;
    if (!list) throw new Error("native_chat_background_processes_unavailable");
    const processes = await list.call(owner.active.chat, attachment.session);
    this.revalidate(owner, attachment);
    return processes;
  }

  async stopBackgroundProcesses(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    processIds?: unknown
  ): Promise<readonly number[]> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const stop = owner.active.chat.stopBackgroundProcesses;
    if (!stop) throw new Error("native_chat_background_processes_unavailable");
    // Stopping is not undone by a frame that navigates while it runs.
    return stop.call(owner.active.chat, attachment.session, processIds);
  }

  acceptsGoalEffort(event: IpcMainInvokeEvent): boolean {
    return this.owner(event).active.chat.acceptsGoalEffort === true;
  }

  async inputReceipt(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    inputId: string
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const result = await owner.active.chat.inputReceipt(
      attachment.session,
      inputId
    );
    this.revalidate(owner, attachment);
    return result;
  }

  acceptsPng(event: IpcMainInvokeEvent, attachmentId?: string) {
    return this.imageCapability(event, attachmentId, "png");
  }

  async acceptsSelectedImage(
    event: IpcMainInvokeEvent,
    attachmentId?: string
  ): Promise<boolean> {
    return this.imageCapability(event, attachmentId, "selected");
  }

  private imageCapability(
    event: IpcMainInvokeEvent,
    attachmentId: string | undefined,
    kind: "png" | "selected"
  ) {
    const { owner, attachment } =
      attachmentId === undefined
        ? { owner: this.owner(event), attachment: undefined }
        : this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    const launch =
      kind === "png" ? chat.acceptsPng : chat.acceptsSelectedImage === true;
    if (attachment?.sideOf) {
      const image = attachment.session.sideImageInput;
      if (image === undefined) return launch;
      return image && (kind === "png" || chat.supportsSelectedImage === true);
    }
    const desired = this.selectedSettings(event);
    if (!desired || (kind === "png" && !chat.acceptsInputRoutes)) return launch;
    if (
      (kind === "selected" && !chat.supportsSelectedImage) ||
      !desired.available ||
      !desired.selection ||
      (attachment &&
        "sessionId" in desired.target &&
        desired.target.sessionId !== attachment.session.id)
    )
      return false;
    return this.modelAcceptsImage(owner, desired.selection).then(
      (supported) => {
        this.revalidate(owner, attachment);
        return this.selectedSettings(event) === desired && supported;
      }
    );
  }

  private async modelAcceptsImage(
    owner: Owner,
    selection: NonNullable<NativeChatSelections.View["selection"]>
  ) {
    if (selection.profileId === null) {
      if (
        (owner.active.profileId ?? null) === null &&
        owner.active.chat.modelId === selection.modelId
      )
        return (
          owner.active.chat.acceptsPng ||
          owner.active.chat.acceptsSelectedImage === true
        );
      return NativeChatProfiles.gatewayImageInput(selection.modelId);
    }
    const catalogue = await this.profilesOwner?.list(owner.active.workspaceId);
    return (
      catalogue?.choices.some(
        (choice) =>
          choice.id === selection.profileId && choice.imageInput === true
      ) === true
    );
  }

  acceptsFile(event: IpcMainInvokeEvent): boolean {
    return this.owner(event).active.chat.acceptsFile;
  }

  acceptsFileReference(event: IpcMainInvokeEvent): boolean {
    return this.owner(event).active.chat.acceptsFileReference;
  }

  acceptsAttachments(event: IpcMainInvokeEvent): boolean {
    return this.owner(event).active.chat.acceptsAttachments === true;
  }

  async submitAttachments(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    value: unknown
  ): Promise<NativeChatAcceptance> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const input = record(value);
    const chat = owner.active.chat;
    const submit = chat.submitAttachments;
    if (!submit || !chat.acceptsAttachments)
      throw new Error("native_chat_attachments_unavailable");
    if (
      !input ||
      typeof input.inputId !== "string" ||
      !Array.isArray(input.attachments)
    )
      throw new Error("native_chat_attachments_invalid");
    const { prior, revision } = await this.selectionAdmission(
      owner,
      attachment,
      input.inputId,
      input.selectionRevision,
      input.webSearch,
      NativeAttachmentBatch.hasImage(input.attachments) ? "selected" : undefined
    );
    if (prior) return prior;
    const requireCurrent = () => this.revalidate(owner, attachment);
    const result = await this.admit(owner, attachment, () =>
      submit.call(
        chat,
        attachment.session,
        withInputRevision(input, revision),
        requireCurrent
      )
    );
    requireCurrent();
    return result;
  }

  async inspectHooks(
    event: IpcMainInvokeEvent,
    attachmentId?: string
  ): Promise<NativeHookInspection> {
    const owner = this.owner(event);
    const session =
      attachmentId === undefined
        ? undefined
        : this.requireAttachment(event, attachmentId).attachment.session;
    if (!owner.active.chat.inspectHooks)
      throw new Error("native_hooks_unavailable");
    const result = await owner.active.chat.inspectHooks(session?.id);
    this.revalidate(owner);
    return result;
  }

  async importHook(
    event: IpcMainInvokeEvent
  ): Promise<NativeHookInspection | null> {
    const owner = this.owner(event);
    const chat = owner.active.chat;
    if (
      !this.hookReview ||
      !chat.reviewHook ||
      !chat.installHook ||
      !chat.inspectHooks
    )
      throw new Error("native_hooks_unavailable");
    if (owner.reviewingHooks) throw new Error("native_hook_review_busy");
    owner.reviewingHooks = true;
    try {
      const file = await this.hookReview.choose(owner.sender);
      this.revalidate(owner);
      if (file === null) return null;
      const review = await chat.reviewHook(file);
      this.revalidate(owner);
      const accepted = await this.hookReview.confirm(
        owner.sender,
        review.definition,
        review.workspace,
        "install"
      );
      this.revalidate(owner);
      if (!accepted) return null;
      await chat.installHook(review);
      this.revalidate(owner);
      return await this.inspectHooks(event);
    } finally {
      owner.reviewingHooks = false;
    }
  }

  async removeHook(
    event: IpcMainInvokeEvent,
    id: unknown,
    revision: unknown
  ): Promise<NativeHookInspection> {
    const owner = this.owner(event);
    const chat = owner.active.chat;
    if (
      !this.hookReview ||
      !chat.inspectHooks ||
      !chat.removeHook ||
      typeof id !== "string" ||
      typeof revision !== "string"
    )
      throw new Error("native_hooks_unavailable");
    if (owner.reviewingHooks) throw new Error("native_hook_review_busy");
    owner.reviewingHooks = true;
    try {
      const inspection = await chat.inspectHooks();
      this.revalidate(owner);
      const definition = inspection.saved.find(
        (hook) => hook.id === id && hook.revision === revision
      );
      if (!definition) throw new Error("native_hook_revision_changed");
      const accepted = await this.hookReview.confirm(
        owner.sender,
        definition,
        "Current workspace",
        "remove"
      );
      this.revalidate(owner);
      if (!accepted) return inspection;
      await chat.removeHook(id, revision);
      this.revalidate(owner);
      return await this.inspectHooks(event);
    } finally {
      owner.reviewingHooks = false;
    }
  }

  async submitImage(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    input: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const data = record(input);
    const { prior, revision } = await this.selectionAdmission(
      owner,
      attachment,
      String(data?.inputId ?? ""),
      data?.selectionRevision,
      data?.webSearch,
      "inline"
    );
    if (prior) return prior;
    const result = await this.admit(owner, attachment, () =>
      owner.active.chat.submitImage(
        attachment.session,
        withInputRevision(input, revision)
      )
    );
    this.revalidate(owner, attachment);
    return result;
  }

  async submitSelectedImage(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    value: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("native_chat_selected_image_unavailable");
    const input = value as Record<string, unknown>;
    if (typeof input.inputId !== "string")
      throw new Error("native_chat_selected_image_unavailable");
    const { prior, revision } = await this.selectionAdmission(
      owner,
      attachment,
      input.inputId,
      input.selectionRevision,
      input.webSearch,
      "selected"
    );
    if (prior) return prior;
    const chat = owner.active.chat;
    const routed = revision !== undefined && chat.acceptsInputRoutes;
    const modelAcceptsImage =
      attachment.session.sideImageInput ??
      (routed || chat.acceptsSelectedImage);
    const transport = chat.supportsSelectedImage ?? chat.acceptsSelectedImage;
    const submit = chat.submitSelectedImage;
    if (!modelAcceptsImage || !transport || !submit)
      throw new Error("image_input_unavailable");
    const result = await this.admit(owner, attachment, () =>
      submit.call(chat, attachment.session, withInputRevision(input, revision))
    );
    this.revalidate(owner, attachment);
    return result;
  }

  async submitFile(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    input: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const data = record(input);
    const { prior, revision } = await this.selectionAdmission(
      owner,
      attachment,
      String(data?.inputId ?? ""),
      data?.selectionRevision,
      data?.webSearch
    );
    if (prior) return prior;
    const result = await this.admit(owner, attachment, () =>
      owner.active.chat.submitFile(
        attachment.session,
        withInputRevision(input, revision)
      )
    );
    this.revalidate(owner, attachment);
    return result;
  }

  async submitFileReference(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    input: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const data = record(input);
    const { prior, revision } = await this.selectionAdmission(
      owner,
      attachment,
      String(data?.inputId ?? ""),
      data?.selectionRevision,
      data?.webSearch
    );
    if (prior) return prior;
    const result = await this.admit(owner, attachment, () =>
      owner.active.chat.submitFileReference(
        attachment.session,
        withInputRevision(input, revision)
      )
    );
    this.revalidate(owner, attachment);
    return result;
  }

  async observe(
    event: IpcMainInvokeEvent,
    attachmentId: string
  ): Promise<NativeChatObservation> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const snapshot = await ChatStartupTiming.measure("session-snapshot", () =>
      owner.active.chat.observe(attachment.session)
    );
    this.revalidate(owner, attachment);
    if (
      !attachment.latestObservation ||
      snapshot.sessionRevision >= attachment.latestObservation.sessionRevision
    )
      attachment.latestObservation = snapshot;
    if (snapshot.steerTarget && !attachment.sideOf) {
      const offers = attachment.steerOffers;
      offers.set(snapshot.steerTarget.turnId, snapshot);
      const oldest = offers.keys().next().value;
      if (oldest && offers.size > MAX_OBSERVATIONS) offers.delete(oldest);
    }
    for (const [id, observed] of attachment.observations) {
      if (sameBasis(snapshot, observed)) return { observationId: id, snapshot };
    }
    const oldest = attachment.observations.keys().next().value;
    if (oldest && attachment.observations.size >= MAX_OBSERVATIONS)
      attachment.observations.delete(oldest);
    const observationId = randomUUID();
    attachment.observations.set(observationId, snapshot);
    return { observationId, snapshot };
  }

  async predictPrompt(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string
  ): Promise<string | null> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const observed = requireObservation(attachment, observationId);
    const preferences = this.composerPredictions;
    const chat = owner.active.chat;
    if (!preferences || !chat.predictPrompt) return null;

    const current = () => {
      this.revalidate(owner, attachment);
      return (
        attachment.presented === true &&
        !observed.side &&
        !observed.current &&
        observed.queuedInputs === 0 &&
        observed.latest?.disposition === "settled" &&
        observed.latest.status === "succeeded" &&
        !!attachment.latestObservation &&
        sameBasis(observed, attachment.latestObservation)
      );
    };
    if (!current()) return null;
    const settings = await preferences.get();
    const permission = preferences.capture(settings.revision);
    if (!permission || !current()) return null;
    const text = await chat.predictPrompt(
      attachment.session,
      observed,
      permission
    );
    return permission.aborted || !current() ? null : text;
  }

  async turnSummary(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string,
    refreshGatewayAttempt?: unknown,
    childBillingAfter?: unknown
  ): Promise<NativeChatTurnSummary> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const snapshot = requireObservation(attachment, observationId);
    const latest = snapshot.latest;
    if (
      latest?.disposition !== "settled" ||
      latest.status === null ||
      attachment.latestObservation?.latest?.turnId !== latest.turnId
    )
      throw new Error("native_chat_turn_summary_unavailable");
    const requireCurrent = () => {
      this.revalidate(owner, attachment);
      if (attachment.latestObservation?.latest?.turnId !== latest.turnId)
        throw new Error("native_chat_turn_summary_unavailable");
    };
    const summary =
      refreshGatewayAttempt === undefined && childBillingAfter === undefined
        ? await owner.active.chat.turnSummary(attachment.session, snapshot)
        : await owner.active.chat.turnSummary(attachment.session, snapshot, {
            attempt: refreshGatewayAttempt,
            childBillingAfter,
            requireCurrent,
          });
    requireCurrent();
    attachment.artifacts = summary.artifacts?.length
      ? { turnId: latest.turnId, items: summary.artifacts }
      : undefined;
    return summary;
  }

  async readAttachmentPreview(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    previewId: unknown
  ): Promise<ArrayBuffer> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const read = owner.active.chat.readAttachmentPreview;
    if (typeof previewId !== "string" || !TOKEN.test(previewId) || !read)
      throw new Error("native_chat_input_image_unavailable");
    const reading = this.readingInputImages.get(owner) ?? 0;
    if (reading >= 8) throw new Error("native_chat_input_image_busy");
    this.readingInputImages.set(owner, reading + 1);
    try {
      const bytes = await read.call(
        owner.active.chat,
        attachment.session,
        previewId
      );
      this.revalidate(owner, attachment);
      return bytes;
    } finally {
      this.readingInputImages.set(
        owner,
        (this.readingInputImages.get(owner) ?? 1) - 1
      );
    }
  }

  async readToolImage(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    previewId: unknown
  ): Promise<ArrayBuffer> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const read = owner.active.chat.readToolImage;
    if (typeof previewId !== "string" || !TOKEN.test(previewId) || !read)
      throw new Error("native_chat_tool_image_unavailable");
    const reading = this.readingToolImages.get(owner) ?? 0;
    if (reading >= 8) throw new Error("native_chat_tool_image_busy");
    this.readingToolImages.set(owner, reading + 1);
    try {
      const bytes = await read.call(
        owner.active.chat,
        attachment.session,
        previewId
      );
      this.revalidate(owner, attachment);
      if (
        !(bytes instanceof ArrayBuffer) ||
        bytes.byteLength < 33 ||
        bytes.byteLength > NativeToolImages.maxBytes
      )
        throw new Error("native_chat_tool_image_unavailable");
      return bytes;
    } finally {
      this.readingToolImages.set(
        owner,
        (this.readingToolImages.get(owner) ?? 1) - 1
      );
    }
  }

  async readGeneratedImage(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    previewId: unknown,
    media: Pick<DesktopMediaHost, "readGeneratedImage">,
    chatOutputs?: Pick<NativeChatOutputs, "read">
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const require = owner.active.chat.requireGeneratedImage;
    if (typeof previewId !== "string" || !TOKEN.test(previewId) || !require)
      throw new Error("native_chat_generated_image_unavailable");
    const image = require.call(
      owner.active.chat,
      attachment.session,
      previewId
    );
    let result;
    if (image.sha256) {
      const file = await this.readChatOutput(
        attachment.session.id,
        { ...image, sha256: image.sha256 },
        chatOutputs
      );
      result = {
        bytes: Uint8Array.from(file.bytes).buffer,
        mimeType: image.mimeType,
      };
    } else {
      result = await media.readGeneratedImage(image);
    }
    this.revalidate(owner, attachment);
    if (
      require.call(owner.active.chat, attachment.session, previewId) !== image
    )
      throw new Error("native_chat_generated_image_unavailable");
    return result;
  }

  async collectFxResult(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    turnId: unknown,
    callId: unknown,
    operationId: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (
      !chat.collectFxResult ||
      attachment.fxCollection ||
      typeof turnId !== "string" ||
      !turnId ||
      turnId.length > 256 ||
      typeof callId !== "string" ||
      !callId ||
      callId.length > 256 ||
      typeof operationId !== "string" ||
      !/^[a-f0-9]{32}$/.test(operationId)
    )
      throw new Error("fx_chat_collection_unavailable");
    const abort = new AbortController();
    attachment.fxCollection = abort;
    try {
      const result = await chat.collectFxResult(
        attachment.session,
        turnId,
        callId,
        operationId,
        abort.signal
      );
      this.revalidate(owner, attachment);
      return result;
    } finally {
      attachment.fxCollection = undefined;
    }
  }

  async openFxResult(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    turnId: unknown,
    callId: unknown,
    operationId: unknown,
    actions: {
      openWorkflow: (url: string) => Promise<void>;
      showFile: (path: string) => void;
      outputs?: Pick<NativeChatOutputs, "read">;
    },
    outputName?: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    if (
      typeof turnId !== "string" ||
      !turnId ||
      turnId.length > 256 ||
      typeof callId !== "string" ||
      !callId ||
      callId.length > 256 ||
      typeof operationId !== "string" ||
      !/^[a-f0-9]{32}$/.test(operationId)
    )
      throw new Error("fx_chat_viewer_unavailable");
    if (outputName !== undefined) {
      if (
        typeof outputName !== "string" ||
        !outputName ||
        outputName.length > 64 * 1024
      )
        throw new Error("fx_chat_output_unavailable");
      const output = () =>
        owner.active.chat
          .fxActivity?.(attachment.session, turnId, callId)
          .find((operation) => operation.id === operationId)
          ?.outputs?.find((file) => file.name === outputName);
      const receipt = output();
      if (!receipt) throw new Error("fx_chat_output_unavailable");
      const verified = await this.readChatOutput(
        attachment.session.id,
        { ...receipt, mimeType: receipt.mediaType },
        actions.outputs
      ).catch(() => {
        throw new Error("fx_chat_output_unavailable");
      });
      this.revalidate(owner, attachment);
      const current = output();
      if (
        current?.id !== receipt.id ||
        current.sha256 !== receipt.sha256 ||
        receipt.path !== verified.path
      )
        throw new Error("fx_chat_output_unavailable");
      actions.showFile(verified.path);
      return;
    }
    if (!owner.active.chat.openFxWorkflow)
      throw new Error("fx_chat_viewer_unavailable");
    attachment.fxViewer?.abort();
    const abort = new AbortController();
    attachment.fxViewer = abort;
    try {
      const viewer = await owner.active.chat.openFxWorkflow(
        attachment.session,
        turnId,
        callId,
        operationId,
        abort.signal
      );
      this.revalidate(owner, attachment);
      abort.signal.throwIfAborted();
      await actions.openWorkflow(viewer.url);
    } catch (error) {
      abort.abort();
      throw error;
    }
  }

  async readGeneratedVideo(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    previewId: unknown,
    chatOutputs?: Pick<NativeChatOutputs, "read">
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const require = owner.active.chat.requireGeneratedVideo;
    if (typeof previewId !== "string" || !TOKEN.test(previewId) || !require)
      throw new Error("native_chat_generated_video_unavailable");
    const video = require.call(
      owner.active.chat,
      attachment.session,
      previewId
    );
    const { bytes } = await this.readChatOutput(
      attachment.session.id,
      video,
      chatOutputs
    );
    this.revalidate(owner, attachment);
    if (
      require.call(owner.active.chat, attachment.session, previewId) !== video
    )
      throw new Error("native_chat_generated_video_unavailable");
    return { bytes: Uint8Array.from(bytes).buffer, mimeType: video.mimeType };
  }

  private async readChatOutput(
    sessionId: string,
    item: { id: string; mimeType: string; bytes: number; sha256: string },
    chatOutputs?: Pick<NativeChatOutputs, "read">
  ) {
    if (
      !chatOutputs ||
      this.readingChatOutputs >= 2 ||
      this.readingChatOutputBytes + item.bytes >
        Math.max(
          NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES,
          NATIVE_CHAT_GENERATED_VIDEO_MAX_BYTES
        )
    )
      throw new Error(
        item.mimeType === "video/mp4"
          ? "native_chat_generated_video_unavailable"
          : "native_chat_generated_image_unavailable"
      );
    this.readingChatOutputs++;
    this.readingChatOutputBytes += item.bytes;
    try {
      return await chatOutputs.read(sessionId, {
        id: item.id,
        mediaType: item.mimeType,
        bytes: item.bytes,
        sha256: item.sha256,
      });
    } finally {
      this.readingChatOutputs--;
      this.readingChatOutputBytes -= item.bytes;
    }
  }

  async readArtifact(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string,
    artifactId: unknown
  ): Promise<ArrayBuffer> {
    return this.captureArtifact(
      event,
      attachmentId,
      observationId,
      artifactId
    ).read();
  }

  async saveArtifact(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string,
    artifactId: unknown
  ): Promise<NativeChatArtifactSaveResult> {
    const select = this.selectArtifactDestination;
    if (!select) throw new Error("native_chat_artifact_unavailable");
    const { owner, requireCurrent, read } = this.captureArtifact(
      event,
      attachmentId,
      observationId,
      artifactId
    );
    const { sender } = owner;
    if (this.savingArtifact.has(sender))
      throw new Error("native_chat_artifact_busy");
    this.savingArtifact.add(sender);
    try {
      const destination = await select(sender).catch(() => undefined);
      requireCurrent();
      if (destination === undefined) return "failed";
      if (destination === null) return "cancelled";
      const bytes = await read();
      try {
        await RetainedFileExport.publish(
          destination,
          ".png",
          new Uint8Array(bytes),
          requireCurrent
        );
        return "saved";
      } catch {
        requireCurrent();
        return "failed";
      }
    } finally {
      this.savingArtifact.delete(sender);
    }
  }

  private captureArtifact(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string,
    artifactId: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const snapshot = requireObservation(attachment, observationId);
    const turnId = snapshot.latest?.turnId;
    const projection = attachment.artifacts;
    const chat = owner.active.chat;
    const read = chat.readArtifact;
    const artifact = projection?.items.find((item) => item.id === artifactId);
    if (
      !read ||
      !artifact ||
      !turnId ||
      snapshot.current ||
      projection?.turnId !== turnId
    )
      throw new Error("native_chat_artifact_unavailable");
    const requireCurrent = () => {
      this.revalidate(owner, attachment);
      if (
        attachment.latestObservation?.current ||
        attachment.latestObservation?.latest?.turnId !== turnId
      )
        throw new Error("native_chat_artifact_unavailable");
    };
    requireCurrent();
    return {
      owner,
      requireCurrent,
      read: async () => {
        if (attachment.readingArtifact)
          throw new Error("native_chat_artifact_busy");
        attachment.readingArtifact = true;
        try {
          const bytes = await read.call(
            chat,
            attachment.session,
            snapshot,
            artifact
          );
          requireCurrent();
          return bytes;
        } finally {
          attachment.readingArtifact = false;
        }
      },
    };
  }

  async transcript(event: IpcMainInvokeEvent, attachmentId: string) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const messages = await owner.active.chat.transcript(attachment.session);
    this.revalidate(owner, attachment);
    return messages;
  }

  async transcriptOutline(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    before?: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const page = await owner.active.chat.transcriptOutline(
      attachment.session,
      before
    );
    this.revalidate(owner, attachment);
    return page;
  }

  async transcriptPage(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    before?: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const page = await ChatStartupTiming.measure("session-transcript", () =>
      owner.active.chat.transcriptPage(attachment.session, before)
    );
    this.revalidate(owner, attachment);
    return page;
  }

  async queue(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string,
    offset: number
  ): Promise<NativeChatQueuePage> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const snapshot = requireObservation(attachment, observationId);
    const page = await owner.active.chat.queue(
      attachment.session,
      snapshot,
      offset
    );
    this.revalidate(owner, attachment);
    return page;
  }

  acceptsQueuedTextReplacement(event: IpcMainInvokeEvent): boolean {
    return this.owner(event).active.chat.acceptsQueuedTextReplacement === true;
  }

  async queuedText(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string,
    inputId: string
  ): Promise<string> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const snapshot = requireObservation(attachment, observationId);
    const text = await owner.active.chat.queuedText(
      attachment.session,
      snapshot,
      inputId
    );
    this.revalidate(owner, attachment);
    return text;
  }

  async queuedMessage(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string,
    inputId: string
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const snapshot = requireObservation(attachment, observationId);
    const read = owner.active.chat.queuedMessage;
    if (!read || typeof inputId !== "string")
      throw new Error("native_chat_queued_message_unavailable");
    const requireCurrent = () => {
      this.revalidate(owner, attachment);
      if (
        attachment.latestObservation?.sessionRevision !==
        snapshot.sessionRevision
      )
        throw new Error("native_chat_queue_changed");
    };
    requireCurrent();
    const message = await read.call(
      owner.active.chat,
      attachment.session,
      snapshot,
      inputId
    );
    requireCurrent();
    return message;
  }

  async readQueuedAttachmentPreview(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string,
    inputId: string,
    previewId: unknown
  ): Promise<ArrayBuffer> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const snapshot = requireObservation(attachment, observationId);
    const read = owner.active.chat.readQueuedAttachmentPreview;
    if (
      !read ||
      typeof inputId !== "string" ||
      typeof previewId !== "string" ||
      !TOKEN.test(previewId)
    )
      throw new Error("native_chat_queued_message_unavailable");
    const requireCurrent = () => {
      this.revalidate(owner, attachment);
      if (
        attachment.latestObservation?.sessionRevision !==
        snapshot.sessionRevision
      )
        throw new Error("native_chat_queue_changed");
    };
    requireCurrent();
    const reading = this.readingInputImages.get(owner) ?? 0;
    if (reading >= 8) throw new Error("native_chat_input_image_busy");
    this.readingInputImages.set(owner, reading + 1);
    try {
      const bytes = await read.call(
        owner.active.chat,
        attachment.session,
        snapshot,
        inputId,
        previewId
      );
      requireCurrent();
      return bytes;
    } finally {
      this.readingInputImages.set(
        owner,
        (this.readingInputImages.get(owner) ?? 1) - 1
      );
    }
  }

  async checkoutQueued(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    value: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const input = queuedAction(value);
    const snapshot = requireObservation(attachment, input.observationId);
    const checkout = owner.active.chat.checkoutQueued;
    if (!checkout) throw new Error("native_chat_queue_checkout_unavailable");
    const result = await this.admit(owner, attachment, () =>
      checkout.call(owner.active.chat, attachment.session, snapshot, input)
    );
    this.revalidate(owner, attachment);
    return result;
  }

  async reinsertQueued(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    input: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const value = record(input);
    if (
      !value ||
      !Object.hasOwn(value, "checkoutId") ||
      typeof value.checkoutId !== "string" ||
      !Object.hasOwn(value, "requestId") ||
      typeof value.requestId !== "string" ||
      (value.text !== undefined && typeof value.text !== "string") ||
      (value.attachments !== undefined && !Array.isArray(value.attachments)) ||
      Object.keys(value).some(
        (key) =>
          key !== "checkoutId" &&
          key !== "requestId" &&
          key !== "text" &&
          key !== "attachments"
      )
    )
      throw new Error("native_chat_queue_change_invalid");
    const reinsert = owner.active.chat.reinsertQueued;
    if (!reinsert) throw new Error("native_chat_queue_checkout_unavailable");
    const request = {
      checkoutId: value.checkoutId,
      requestId: value.requestId,
      ...(value.text !== undefined && { text: value.text }),
      ...(value.attachments !== undefined && {
        attachments: value.attachments,
      }),
    };
    const requireCurrent = () => this.revalidate(owner, attachment);
    const result = await this.admit(owner, attachment, () =>
      reinsert.call(
        owner.active.chat,
        attachment.session,
        request,
        ...(request.attachments === undefined ? [] : [requireCurrent])
      )
    );
    requireCurrent();
    return result;
  }

  async readQueueCheckout(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    checkoutId: unknown,
    inputId: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const read = owner.active.chat.readQueueCheckout;
    if (!read || typeof checkoutId !== "string" || typeof inputId !== "string")
      throw new Error("native_chat_queue_checkout_unavailable");
    const result = await read.call(
      owner.active.chat,
      attachment.session,
      checkoutId,
      inputId
    );
    this.revalidate(owner, attachment);
    return result;
  }

  async readQueueCheckoutPreview(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    checkoutId: unknown,
    previewId: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const read = owner.active.chat.readQueueCheckoutPreview;
    if (!read || typeof checkoutId !== "string" || !token(previewId))
      throw new Error("native_chat_queue_checkout_unavailable");
    const reading = this.readingInputImages.get(owner) ?? 0;
    if (reading >= 8) throw new Error("native_chat_input_image_busy");
    this.readingInputImages.set(owner, reading + 1);
    try {
      const result = await read.call(
        owner.active.chat,
        attachment.session,
        checkoutId,
        previewId
      );
      this.revalidate(owner, attachment);
      return result;
    } finally {
      this.readingInputImages.set(
        owner,
        (this.readingInputImages.get(owner) ?? 1) - 1
      );
    }
  }

  async queueActionReceipt(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    requestId: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const read = owner.active.chat.queueActionReceipt;
    if (!read || typeof requestId !== "string")
      throw new Error("native_chat_queue_checkout_unavailable");
    const receipt = await read.call(
      owner.active.chat,
      attachment.session,
      requestId
    );
    this.revalidate(owner, attachment);
    return receipt;
  }

  async steerQueued(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    value: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const input = queuedAction(value);
    const snapshot = requireObservation(attachment, input.observationId);
    const steer = owner.active.chat.steerQueued;
    if (!steer) throw new Error("native_chat_queued_steering_unavailable");
    const receipt = await this.admit(owner, attachment, () =>
      steer.call(owner.active.chat, attachment.session, snapshot, input)
    );
    this.revalidate(owner, attachment);
    return receipt;
  }

  async editQueue(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    input: unknown
  ): Promise<NativeChatQueueReceipt> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const change = queueChange(input);
    const snapshot = requireObservation(attachment, change.observationId);
    const receipt = await this.admit(owner, attachment, () =>
      owner.active.chat.editQueue(attachment.session, snapshot, change, () =>
        this.revalidate(owner, attachment)
      )
    );
    this.revalidate(owner, attachment);
    return receipt;
  }

  async steerFollowUp(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    input: unknown
  ): Promise<NativeChatAcceptance> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const value = record(input);
    if (typeof value?.expectedTurnId !== "string")
      throw new Error("native_chat_steering_invalid");
    // Progress can replace an observation. Only a turn actually offered on
    // this attachment is addressable, even when a successor is now running.
    const snapshot = attachment.steerOffers.get(value.expectedTurnId);
    const { chat } = owner.active;
    const steer = chat.steerFollowUp;
    if (!steer || !snapshot || attachment.sideOf)
      throw new Error("native_chat_steering_unavailable");
    const requireCurrent = () => this.revalidate(owner, attachment);
    const send = (request: unknown) =>
      this.admit(owner, attachment, () =>
        steer.call(chat, attachment.session, snapshot, request, {
          requireCurrent,
          editorSurfaces:
            value.attachments === undefined
              ? attachment.editorSurfaces?.selection()
              : undefined,
        })
      );
    const receipt = await send(value).catch(async (error: unknown) => {
      requireCurrent();
      // Native resolves a provider only after steering can no longer happen
      // and the input needs an independent queue item. Exact receipt checks
      // precede any renewal, including on the retry of this admission.
      if (
        !(error instanceof Error) ||
        error.message !== "chat_selection_route_unavailable" ||
        typeof value.inputId !== "string"
      )
        throw error;
      const { prior, revision } = await this.selectionAdmission(
        owner,
        attachment,
        value.inputId,
        value.selectionRevision,
        value.webSearch
      );
      if (prior) return prior;
      if (revision === value.selectionRevision) throw error;
      return send(withInputRevision(value, revision));
    });
    requireCurrent();
    return receipt;
  }

  async goal(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string
  ): Promise<NativeChatGoalObservation> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const snapshot = requireObservation(attachment, observationId);
    const inspection = await owner.active.chat.goal(
      attachment.session,
      snapshot
    );
    this.revalidate(owner, attachment);
    const token =
      inspection.goal &&
      retainReview(
        attachment.goals,
        inspection,
        (left, right) =>
          left.sessionId === right.sessionId &&
          left.sessionRevision === right.sessionRevision &&
          left.stateRevision === right.stateRevision &&
          left.basis?.goal === right.basis?.goal &&
          left.basis?.revision === right.basis?.revision
      );
    return {
      observationId: token,
      goal: inspection.goal,
      ...(inspection.basis && { goalRevision: inspection.basis.revision }),
    };
  }

  async startGoal(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    inputId: string,
    request: unknown
  ) {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const { prior, revision } = await this.selectionAdmission(
      owner,
      attachment,
      inputId,
      record(request)?.selectionRevision
    );
    if (prior) return prior;
    const accepted = await this.admit(owner, attachment, () =>
      owner.active.chat.startGoal(
        attachment.session,
        inputId,
        withInputRevision(request, revision)
      )
    );
    this.revalidate(owner, attachment);
    return accepted;
  }

  async controlGoal(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    input: unknown
  ): Promise<NativeChatGoalReceipt> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const change = record(input);
    if (
      !change ||
      Object.keys(change).length !== (change.action === "revise" ? 4 : 3) ||
      !token(change.observationId) ||
      typeof change.requestId !== "string" ||
      (change.action !== "pause" &&
        change.action !== "resume" &&
        change.action !== "confirm_completion" &&
        change.action !== "reconcile_review" &&
        change.action !== "revise" &&
        change.action !== "clear")
    )
      throw new Error("native_chat_goal_control_invalid");
    const inspection = attachment.goals.get(change.observationId);
    if (!inspection)
      throw new Error("native_chat_goal_observation_unavailable");
    const reference = {
      observationId: change.observationId,
      requestId: change.requestId,
    };
    const receipt = await owner.active.chat.controlGoal(
      attachment.session,
      inspection,
      change.action === "revise"
        ? {
            ...reference,
            action: change.action,
            objective: NativeAgentGoals.readObjective(change.objective),
          }
        : { ...reference, action: change.action }
    );
    this.revalidate(owner, attachment);
    return receipt;
  }

  async approvals(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string,
    acceptsCommandRetries?: unknown,
    acceptsManagedOutbound?: unknown,
    acceptsCommandSessions?: unknown,
    acceptsChatDelivery?: unknown,
    acceptsChatLifecycle?: unknown
  ): Promise<readonly NativeChatApproval[]> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const snapshot = requireObservation(attachment, observationId);
    const reviews = await owner.active.chat.approvals(
      attachment.session,
      snapshot
    );
    this.revalidate(owner, attachment);
    // An older approval card could mistake delivery for file access. Withhold
    // the action and revoke any delivery token previously shown here.
    const canDisplay = (review: NativeApprovalReview) => {
      const { tool } = review;
      if (tool === "saved_chat_lifecycle")
        return (
          acceptsChatLifecycle === true &&
          (review.action.kind !== "delete" || !!this.confirmDeletion)
        );
      return (
        acceptsChatDelivery === true ||
        (tool !== "create_thread" && tool !== "send_message_to_thread")
      );
    };
    for (const [id, previous] of attachment.approvals)
      if (!canDisplay(previous.review)) attachment.approvals.delete(id);
    const visible = reviews.filter(canDisplay).slice(0, MAX_REVIEWS);
    return visible.map((review) => {
      const declineOnly =
        review.tool === "exec_command" &&
        (review.sandboxPermissions === "require_escalated"
          ? acceptsCommandRetries !== true ||
            (review.network?.kind === "managed" &&
              acceptsManagedOutbound !== true)
          : (review.process !== undefined || review.managedNetwork === true) &&
            acceptsCommandSessions !== true);
      // A wait whose displayed action changed needs a new decision.
      for (const [id, previous] of attachment.approvals)
        if (
          previous.review.turnId === review.turnId &&
          previous.review.waitId === review.waitId &&
          !isDeepStrictEqual(previous.review, review)
        )
          attachment.approvals.delete(id);
      const reviewId = retainReview(
        attachment.approvals,
        { review, declineOnly },
        isDeepStrictEqual,
        { preserveValue: review.tool === "saved_chat_lifecycle" }
      );
      const basis = {
        reviewId,
        root: review.root,
        ...(review.reviewHandoff && { reviewHandoff: review.reviewHandoff }),
        ...(review.reviewFailure && { reviewFailure: review.reviewFailure }),
      };
      if (review.tool === "saved_chat_lifecycle") {
        const { tool, cwd, threadId, title, action } = review;
        return { ...basis, tool, cwd, threadId, title, action };
      }
      if (
        review.tool === "create_thread" ||
        review.tool === "send_message_to_thread"
      ) {
        const { cwd, message, model, reasoningEffort } = review;
        const details = {
          ...basis,
          cwd,
          message,
          ...(model && { model }),
          ...(reasoningEffort && { reasoningEffort }),
        };
        return review.tool === "create_thread"
          ? {
              ...details,
              tool: review.tool,
              ...(review.title && { title: review.title }),
              ...(review.speed && { speed: review.speed }),
            }
          : {
              ...details,
              tool: review.tool,
              threadId: review.threadId,
              ...(review.ownerId && { ownerId: review.ownerId }),
            };
      }
      if (review.tool === "exec_command") {
        const { tool, command, cwd, executable, scope } = review;
        const common = { ...basis, tool, command, cwd, executable };
        if (review.sandboxPermissions === "require_escalated") {
          // An older card assumes any network object has an outbound host
          // and enables Allow once whenever it sees a filesystem scope.
          return {
            ...common,
            sandboxPermissions: review.sandboxPermissions,
            justification: review.justification,
            environmentNames: review.environmentNames,
            ...(declineOnly
              ? {}
              : { access: review.access, network: review.network, scope }),
          };
        }
        return {
          ...common,
          access: review.access,
          network: review.network,
          ...(review.process && { process: review.process }),
          ...(review.managedNetwork && {
            managedNetwork: review.managedNetwork,
          }),
          scope: declineOnly ? undefined : scope,
        };
      }
      const { tool, relativePath, query } = review;
      return {
        ...basis,
        tool,
        relativePath,
        ...(query === undefined ? {} : { query }),
      };
    });
  }

  async questions(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string
  ): Promise<readonly NativeChatQuestion[]> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const snapshot = requireObservation(attachment, observationId);
    const reviews = await owner.active.chat.questions(
      attachment.session,
      snapshot
    );
    this.revalidate(owner, attachment);
    return reviews.slice(0, MAX_REVIEWS).map((review) => ({
      questionId: JSON.stringify([review.task.turnId, review.waitId]),
      reviewId: retainReview(attachment.questions, review, sameQuestion),
      style: review.style,
      ...(review.expiresWithTurn && { expiresWithTurn: true }),
      ...("questions" in review
        ? {
            questions: review.questions,
            // The installed app can load a hosted view with the old singleton card.
            // Give it display-only text. The review still requires an exact batch.
            question:
              "Open this chat in the latest chat view to answer these questions.",
            options: [],
          }
        : { question: review.question, options: review.options }),
    }));
  }

  async answerQuestion(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    reviewId: string,
    input: unknown
  ): Promise<NativeChatControlReceipt> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const review = token(reviewId)
      ? attachment.questions.get(reviewId)
      : undefined;
    if (!review) throw new Error("native_chat_question_unavailable");
    const answer = questionAnswer(input, review);
    const receipt = await owner.active.chat.answerQuestion(
      attachment.session,
      review,
      answer
    );
    this.revalidate(owner, attachment);
    return receipt;
  }

  async librarySelections(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    observationId: string
  ): Promise<readonly NativeChatLibrarySelection[]> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const { chat } = owner.active;
    if (!chat.acceptsLibrarySelection || !chat.librarySelections) return [];
    const snapshot = requireObservation(attachment, observationId);
    const reviews = await chat.librarySelections(attachment.session, snapshot);
    this.revalidate(owner, attachment);
    return reviews.slice(0, MAX_REVIEWS).map((review) => ({
      selectionId: JSON.stringify([review.task.turnId, review.waitId]),
      reviewId: retainReview(
        attachment.librarySelections,
        review,
        isDeepStrictEqual,
        { preserveValue: true }
      ),
      initialSearchQuery: review.initialSearchQuery,
      ...(review.references && { references: review.references }),
    }));
  }

  async answerLibrarySelection(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    reviewId: string,
    answer: unknown
  ): Promise<NativeChatControlReceipt> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const { chat } = owner.active;
    const review = token(reviewId)
      ? attachment.librarySelections.get(reviewId)
      : undefined;
    if (
      !review ||
      !chat.acceptsLibrarySelection ||
      !chat.answerLibrarySelection
    )
      throw new Error("native_chat_library_selection_unavailable");
    const receipt = await chat.answerLibrarySelection(
      attachment.session,
      review,
      answer
    );
    this.revalidate(owner, attachment);
    return receipt;
  }

  async reconsiderDenial(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    turnId: string,
    reviewId: string
  ): Promise<void> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const chat = owner.active.chat;
    if (!chat.reconsiderDenial)
      throw new Error("native_chat_reconsideration_unavailable");
    await chat.reconsiderDenial(attachment.session, turnId, reviewId);
    this.revalidate(owner, attachment);
  }

  async answerApproval(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    reviewId: string,
    decision: unknown
  ): Promise<NativeChatControlReceipt> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    if (decision !== "approve_once" && decision !== "decline")
      throw new Error("native_chat_approval_decision_invalid");
    const retained = token(reviewId)
      ? attachment.approvals.get(reviewId)
      : undefined;
    if (!retained || (retained.declineOnly && decision !== "decline"))
      throw new Error("native_chat_approval_unavailable");
    const review = retained.review;
    if (
      decision === "approve_once" &&
      review.tool === "saved_chat_lifecycle" &&
      review.action.kind === "delete"
    ) {
      if (!this.confirmDeletion || this.reviewingDeletion.has(review))
        throw new Error("native_chat_approval_unavailable");
      this.reviewingDeletion.add(review);
      try {
        let answer: "approve_once" | "decline" = decision;
        if (!this.confirmedDeletion.has(review)) {
          const confirmed = await this.confirmDeletion(
            owner.sender,
            review.title,
            review.action.ownedChildren,
            { sessionId: review.threadId, cwd: review.cwd }
          );
          this.revalidate(owner, attachment);
          if (attachment.approvals.get(reviewId) !== retained)
            throw new Error("native_chat_approval_unavailable");
          if (confirmed) this.confirmedDeletion.add(review);
          else answer = "decline";
        }
        return await this.submitApproval(owner, attachment, review, answer);
      } finally {
        this.reviewingDeletion.delete(review);
      }
    }
    return this.submitApproval(owner, attachment, review, decision);
  }

  private async submitApproval(
    owner: Owner,
    attachment: Attachment,
    review: NativeApprovalReview,
    decision: "approve_once" | "decline"
  ): Promise<NativeChatControlReceipt> {
    const receipt = await owner.active.chat.answerApproval(
      attachment.session,
      review,
      decision
    );
    this.revalidate(owner, attachment);
    return receipt;
  }

  async control(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    input: unknown
  ): Promise<NativeChatControlResult> {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    const control = record(input);
    const action = control?.action;
    if (
      (action !== "pause" && action !== "stop" && action !== "resume") ||
      !token(control?.observationId) ||
      typeof control?.requestId !== "string"
    )
      throw new Error("native_chat_control_invalid");
    const snapshot = attachment.observations.get(control.observationId);
    if (!snapshot) throw new Error("native_chat_observation_unavailable");
    const { chat } = owner.active;
    const result =
      action === "resume"
        ? ({
            action,
            turn: await chat.resume(
              attachment.session,
              snapshot,
              control.requestId
            ),
          } as const)
        : ({
            action,
            receipt: await chat[action](
              attachment.session,
              snapshot,
              control.requestId
            ),
          } as const);
    this.revalidate(owner, attachment);
    return result;
  }

  subscribe(
    event: IpcMainInvokeEvent,
    attachmentId: string,
    subscriptionId: string,
    acceptsQuestionBatches?: unknown,
    acceptsCompactionItems?: unknown
  ): void {
    const { owner, attachment } = this.requireAttachment(event, attachmentId);
    if (
      !token(subscriptionId) ||
      owner.subscriptions.has(subscriptionId) ||
      owner.subscriptions.size >= MAX_SUBSCRIPTIONS
    )
      throw new Error("native_chat_subscription_unavailable");
    const subscription: Subscription = { attachment, stop: () => {} };
    owner.subscriptions.set(subscriptionId, subscription);
    const file =
      this.documentFrame(owner.sender, owner.frame) ??
      this.nestedDeckFrame(owner.sender, owner.frame);
    let delivery = Promise.resolve();
    let delivered = 0;
    let chunks = 0;
    let accepting = true;
    try {
      const stop = owner.active.chat.subscribe(attachment.session, (update) => {
        if (
          !accepting ||
          owner.subscriptions.get(subscriptionId) !== subscription ||
          (update.kind === "compaction" && acceptsCompactionItems !== true)
        )
          return;
        const bytes =
          update.kind === "text"
            ? Buffer.byteLength(update.text)
            : update.kind === "compaction" && update.item.summary !== undefined
              ? Buffer.byteLength(update.item.summary)
              : 0;
        if (update.kind === "text" && bytes > MAX_UPDATE_BYTES) return;
        delivered +=
          bytes +
          (update.kind === "text" && update.displayParts
            ? Buffer.byteLength(JSON.stringify(update.displayParts))
            : 0);
        const limited =
          ++chunks > MAX_DELIVERY_CHUNKS || delivered > MAX_DELIVERY_BYTES;
        if (limited) accepting = false;
        const send = () => {
          if (owner.subscriptions.get(subscriptionId) !== subscription) return;
          this.revalidate(owner, attachment);
          if (limited) this.unsubscribeOwned(owner, subscriptionId);
          const payload: NativeChatUpdate = limited
            ? { kind: "closed", reason: "delivery_limit" }
            : update;
          owner.frame.send(IPC_CHANNELS.NATIVE_CHAT_UPDATE, {
            subscriptionId,
            attachmentId,
            update: payload,
          });
        };
        if (file) {
          delivery = delivery
            .then(async () => {
              if (owner.subscriptions.get(subscriptionId) !== subscription)
                return;
              await file.recheck();
              send();
            })
            .catch((error: unknown) => {
              if (limited || !fileScopeBusy(error))
                this.unsubscribeOwned(owner, subscriptionId);
            });
          return;
        }
        try {
          send();
        } catch {
          this.unsubscribeOwned(owner, subscriptionId);
        }
      });
      if (owner.subscriptions.get(subscriptionId) === subscription) {
        subscription.stop = stop;
        if (acceptsQuestionBatches === true)
          attachment.acceptsQuestionBatches = true;
      } else stop();
    } catch (error) {
      this.unsubscribeOwned(owner, subscriptionId);
      throw error;
    }
  }

  unsubscribe(event: IpcMainInvokeEvent, id: string): void {
    const owner = this.owners.get(event.sender);
    if (
      !owner ||
      owner.frame !== event.senderFrame ||
      !token(id) ||
      !owner.subscriptions.has(id)
    )
      throw new Error("native_chat_subscription_unavailable");
    this.revalidate(owner);
    this.unsubscribeOwned(owner, id);
  }

  private async attach(
    event: IpcMainInvokeEvent,
    open: (
      chat: ActiveNativeChat["chat"],
      check: () => void
    ) => Promise<NativeChatSession>,
    sessionId?: string
  ): Promise<NativeChatAttachment> {
    const owner = this.owner(event);
    if (owner.pending + owner.attachments.size >= MAX_ATTACHMENTS) {
      const existing = [...owner.attachments.values()].find(
        (entry) => !entry.sideOf && entry.session.id === sessionId
      );
      if (!existing) throw new Error("native_chat_attachment_limit");
      const chat = owner.active.chat;
      if (chat.ownsSession && !chat.ownsSession(existing.session))
        throw new Error("native_chat_session_deleted");
      return { attachmentId: existing.id, sessionId: existing.session.id };
    }
    owner.pending += 1;
    try {
      const session = await open(owner.active.chat, () =>
        this.revalidate(owner)
      );
      this.revalidate(owner);
      if (
        owner.active.chat.ownsSession &&
        !owner.active.chat.ownsSession(session)
      )
        throw new Error("native_chat_session_deleted");
      const existing = [...owner.attachments.values()].find(
        (entry) => entry.session === session
      );
      const attachment = existing ?? emptyAttachment(session);
      owner.attachments.set(attachment.id, attachment);
      this.recordShown(owner, session);
      return { attachmentId: attachment.id, sessionId: session.id };
    } finally {
      owner.pending -= 1;
    }
  }

  private owner(event: IpcMainInvokeEvent): Owner {
    const { sender, senderFrame: frame } = event;
    const active = this.scope(sender, frame);
    if (!frame || !active) throw new Error("native_chat_unavailable");
    const existing = this.owners.get(sender);
    if (
      existing &&
      existing.frame === frame &&
      existing.href === frame.url &&
      sameActive(existing.active, active)
    )
      return existing;
    existing?.release();
    const owner: Owner = {
      sender,
      frame,
      href: frame.url,
      active,
      attachments: new Map(),
      archiveUndos: new Map(),
      retired: new Set(),
      editorContexts: new Map(),
      subscriptions: new Map(),
      pending: 0,
      listing: false,
      release: () => {
        if (this.owners.get(sender) !== owner) return;
        this.owners.delete(sender);
        stopWatching();
        for (const id of owner.subscriptions.keys())
          this.unsubscribeOwned(owner, id);
        const attachments = [...owner.attachments.values()];
        owner.attachments.clear();
        for (const attachment of attachments) {
          attachment.fxViewer?.abort();
          attachment.fxCollection?.abort();
          attachment.editorSurfaces?.close();
          void this.releaseSides(owner, attachment).catch(() => {});
        }
      },
    };
    this.owners.set(sender, owner);
    const stopWatching = ipc_sender.watchNavigation(sender, owner.release);
    return owner;
  }

  private requireAttachment(
    event: IpcMainInvokeEvent,
    id: string
  ): { owner: Owner; attachment: Attachment } {
    const owner = this.owners.get(event.sender);
    const attachment = token(id) ? owner?.attachments.get(id) : undefined;
    if (owner && owner.frame === event.senderFrame && owner.retired.has(id)) {
      this.revalidate(owner);
      throw new Error("native_chat_session_deleted");
    }
    if (!owner || owner.frame !== event.senderFrame || !attachment)
      throw new Error("native_chat_attachment_unavailable");
    this.revalidate(owner, attachment);
    return { owner, attachment };
  }

  private revalidateRevision(
    owner: Owner,
    attachment: Attachment,
    phase: "prepare" | "apply",
    expected?: number
  ): void {
    this.revalidate(owner, attachment);
    if (expected === undefined) return;
    const latest = attachment.latestObservation;
    if (latest?.sessionRevision !== expected)
      throw new Error("stale_session_revision");
    if (
      !NativeAgentRevisions.canPrepare(latest) ||
      (phase === "apply" && latest.current)
    )
      throw new Error("history_revision_requires_idle");
  }

  private revalidate(owner: Owner, attachment?: Attachment): void {
    if (this.owners.get(owner.sender) !== owner)
      throw new Error("native_chat_attachment_unavailable");
    if (attachment && owner.attachments.get(attachment.id) !== attachment)
      throw new Error(
        owner.retired.has(attachment.id)
          ? "native_chat_session_deleted"
          : "native_chat_attachment_unavailable"
      );
    if (
      owner.href !== owner.frame.url ||
      !sameActive(owner.active, this.scope(owner.sender, owner.frame))
    ) {
      owner.release();
      throw new Error("native_chat_scope_changed");
    }
  }

  private unsubscribeOwned(owner: Owner, id: string): void {
    const subscription = owner.subscriptions.get(id);
    owner.subscriptions.delete(id);
    subscription?.stop();
  }

  private deletableEntry(
    owner: Owner,
    entry: NativeChatCatalogEntry
  ): NativeChatCatalogEntry {
    return this.confirmDeletion &&
      owner.active.chat.acceptsSavedChatDeletion &&
      owner.active.chat.deleteSavedChat
      ? { ...entry, deletionAvailable: true }
      : entry;
  }

  private retireAttachments(
    active: ActiveNativeChat,
    session: NativeChatSession
  ): void {
    for (const owner of this.owners.values()) {
      if (!sameActive(active, owner.active)) continue;
      for (const attachment of owner.attachments.values()) {
        // The host discards a deleted chat's side chats with it.
        if (
          attachment.session !== session &&
          attachment.sideOf?.parent.session !== session
        )
          continue;
        attachment.sides = undefined;
        owner.attachments.delete(attachment.id);
        attachment.fxViewer?.abort();
        attachment.fxCollection?.abort();
        attachment.editorSurfaces?.close();
        owner.retired.add(attachment.id);
        if (owner.retired.size > MAX_ATTACHMENTS) {
          const oldest = owner.retired.values().next().value;
          if (oldest) owner.retired.delete(oldest);
        }
        for (const [subscriptionId, subscription] of owner.subscriptions) {
          if (subscription.attachment !== attachment) continue;
          this.unsubscribeOwned(owner, subscriptionId);
          try {
            this.revalidate(owner);
            owner.frame.send(IPC_CHANNELS.NATIVE_CHAT_UPDATE, {
              subscriptionId,
              attachmentId: attachment.id,
              update: { kind: "closed", reason: "session_deleted" },
            });
          } catch {
            // The frame can navigate after the host commits its deletion.
          }
        }
      }
    }
  }

  /**
   * Remembers that this window showed a chat. Only the window's destruction
   * stops the chat's background processes: a reload, a navigation or a
   * renderer crash re-attaches in the same window, and the processes survive.
   */
  private recordShown(owner: Owner, session: NativeChatSession): void {
    const { sender } = owner;
    const { chat } = owner.active;
    let shown = this.shownSessions.get(sender);
    if (!shown) {
      shown = new Map();
      this.shownSessions.set(sender, shown);
      sender.once("destroyed", () => this.stopClosedProcesses(sender));
    }
    let sessions = shown.get(chat);
    if (!sessions) {
      sessions = new Set();
      shown.set(chat, sessions);
    }
    sessions.add(session);
  }

  /**
   * A chat's background processes end with the last window that showed it.
   * Switching chats inside a window detaches without stopping anything, and a
   * session another live window has shown keeps its processes.
   */
  private stopClosedProcesses(sender: WebContents): void {
    const shown = this.shownSessions.get(sender);
    this.shownSessions.delete(sender);
    for (const [chat, sessions] of shown ?? []) {
      if (!chat.acceptsBackgroundProcesses || !chat.stopBackgroundProcesses)
        continue;
      for (const session of sessions) {
        if (chat.ownsSession && !chat.ownsSession(session)) continue;
        const elsewhere = [...this.shownSessions].some(
          ([other, record]) =>
            !other.isDestroyed() && record.get(chat)?.has(session)
        );
        if (elsewhere) continue;
        void chat.stopBackgroundProcesses(session).catch(() => {});
      }
    }
  }

  /**
   * Discard one of `parent`'s side chats: its attachment and subscriptions go
   * first, so nothing more is delivered for it, then the child discards the
   * session. A side chat still opening is discarded when it opens.
   */
  private async releaseSide(
    owner: Owner,
    parent: Attachment,
    link: SideLink
  ): Promise<void> {
    if (!parent.sides?.delete(link)) return;
    const side = link.attachment;
    if (!side) {
      await link.opening?.catch(() => {});
      return;
    }
    this.dropAttachment(owner, side);
    await owner.active.chat.closeSideChat(side.session);
  }

  /** Discard every side chat `parent` opened; the first failure is reported. */
  private async releaseSides(owner: Owner, parent: Attachment): Promise<void> {
    const results = await Promise.allSettled(
      [...(parent.sides ?? [])].map((link) =>
        this.releaseSide(owner, parent, link)
      )
    );
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  private dropAttachment(owner: Owner, attachment: Attachment): void {
    if (owner.attachments.get(attachment.id) === attachment)
      owner.attachments.delete(attachment.id);
    attachment.fxViewer?.abort();
    attachment.fxCollection?.abort();
    attachment.editorSurfaces?.close();
    for (const [id, subscription] of owner.subscriptions) {
      if (subscription.attachment === attachment)
        this.unsubscribeOwned(owner, id);
    }
  }

  private scope(
    sender: WebContents,
    frame: WebFrameMain | null
  ): ActiveNativeChat | null {
    const id = this.workspaceId(sender, frame);
    if (!id) return null;
    if (this.documentFrame(sender, frame)?.key === id) {
      const active = this.documents?.current(id);
      return active?.workspaceId === id ? active : null;
    }
    const nested = this.nestedDeckFrame(sender, frame)?.grant;
    if (nested) {
      const active = this.nestedDecks?.current(nested.parentWorkspaceId, id);
      return active?.workspaceId === id &&
        active.directoryIdentity &&
        sameDirectory(nested.identity, active.directoryIdentity)
        ? active
        : null;
    }
    const active = this.resolve(
      sender,
      id,
      this.profile(sender, frame, id)?.id
    );
    if (active?.workspaceId !== id) return null;
    if (ipc_sender.pathname(frame?.url) === "/desktop/file") {
      const deck = this.deckFrames.get(sender);
      if (
        !deck?.identity ||
        !active.directoryIdentity ||
        !sameDirectory(deck.identity, active.directoryIdentity)
      )
        return null;
    }
    return active;
  }

  private profile(
    sender: WebContents,
    frame: WebFrameMain | null,
    workspaceId: string
  ) {
    const profile = this.selectedProfiles.get(sender);
    return profile?.frame === frame &&
      profile.href === frame?.url &&
      profile.workspaceId === workspaceId
      ? profile
      : undefined;
  }

  private documentFrame(sender: WebContents, frame: WebFrameMain | null) {
    const document = this.documentFrames.get(sender);
    return document?.frame === frame && document.href === frame?.url
      ? document
      : undefined;
  }

  private nestedDeckFrame(sender: WebContents, frame: WebFrameMain | null) {
    const nested = this.nestedDeckFrames.get(sender);
    return nested?.frame === frame && nested.href === frame?.url
      ? nested
      : undefined;
  }

  private workspaceId(
    sender: WebContents,
    frame: WebFrameMain | null
  ): string | null {
    if (
      !frame ||
      sender.isDestroyed() ||
      sender.isLoadingMainFrame() ||
      frame !== sender.mainFrame ||
      (this.startup && !this.startup.admits(sender))
    )
      return null;
    const raw = frame.url;
    if (!ipc_sender.isAllowed(raw, this.editorOrigin)) return null;
    const url = new URL(raw);
    if (url.pathname === "/desktop/file") {
      const docId = ipc_sender.documentId(raw);
      if (docId) {
        if (this.disabled) return docId;
        return this.documentFrame(sender, frame)?.key ?? null;
      }
      const nested = ipc_sender.nestedDeck(raw);
      if (nested)
        return this.startup
          ? (this.nestedDeckFrame(sender, frame)?.grant?.workspaceId ?? null)
          : nested.workspaceId;
      const id = ipc_sender.rootDeckId(raw);
      const deck = this.deckFrames.get(sender);
      return id &&
        (!this.startup ||
          (deck?.frame === frame &&
            deck.href === raw &&
            deck.workspaceId === id &&
            deck.identity))
        ? id
        : null;
    }
    if (url.pathname !== "/desktop/workspace") return null;
    const [id, duplicate] = url.searchParams.getAll("id");
    return id && id.length <= 1024 && duplicate === undefined ? id : null;
  }
}

/** Only fixed recovery states cross the renderer boundary. */
function startupFailure(error: unknown): NativeChatReadiness {
  if (error instanceof DesktopGatewayGrantUnavailable)
    return "native-gateway-unavailable";
  const message = error instanceof Error ? error.message : null;
  if (message && configurationErrorMessage(message))
    return "native-configuration-invalid";
  switch (message) {
    case "native_provider_byok_key_missing":
      return "native-provider-key-required";
    case "native_chat_profile_unavailable":
    case "native_chat_profile_changed":
    case "native_provider_model_unavailable":
      return "native-provider-model-unavailable";
    case "native_hooks_review_required":
      return "native-hooks-review-required";
    case "native_hooks_configuration_invalid":
      return "native-hooks-configuration-invalid";
    case "native_provider_endpoint_https_required":
      return "native-provider-endpoint-https-required";
    case "native_provider_endpoint_not_approved":
      return "native-provider-endpoint-approval-required";
    case "native_workspace_capacity_reached":
      return "native-workspace-capacity";
    default:
      return "native-unavailable";
  }
}

function fileScopeBusy(error: unknown): boolean {
  return (
    error instanceof NativeDocumentIdentityBusy ||
    (error instanceof Error && error.message === "workspace_catalog_busy")
  );
}

function sameDirectory(
  first: WorkspaceDirectoryIdentity,
  second: WorkspaceDirectoryIdentity
): boolean {
  return (
    first.device === second.device &&
    first.inode === second.inode &&
    first.birthTimeNs === second.birthTimeNs
  );
}

function chatProfileSelection(value: unknown): NativeChatProfileSelection {
  if (value && typeof value === "object") {
    const selection = value as { kind?: unknown; id?: unknown };
    const keys = Object.keys(value).length;
    if (keys === 1 && selection.kind === "default") return { kind: "default" };
    if (
      keys === 2 &&
      (selection.kind === "new" || selection.kind === "saved") &&
      NativeChatProfiles.validId(selection.id)
    )
      return { kind: selection.kind, id: selection.id };
  }
  throw new Error("native_chat_profile_selection_invalid");
}

function validWelcomeWorkspaceId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

/** The display preset does not change the reviewed destination. */
function welcomePresetChanged(currentHref: string, href: string): boolean {
  const current = URL.parse(currentHref);
  const next = URL.parse(href);
  if (
    !current ||
    !next ||
    current.pathname !== "/desktop/welcome" ||
    next.pathname !== "/desktop/welcome" ||
    current.searchParams.getAll("preset").length > 1 ||
    next.searchParams.getAll("preset").length > 1 ||
    current.searchParams.get("preset") === next.searchParams.get("preset")
  )
    return false;
  current.searchParams.delete("preset");
  next.searchParams.delete("preset");
  return current.href === next.href;
}

function welcomePermissionChoice(value: unknown): {
  workspaceId: string;
  profileId: string | null;
  effort: NativeChatEffort | undefined;
  speed: NativeChatSpeed | undefined;
} {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("native_chat_permission_mode_invalid");
  const { workspaceId, profileId, effort, speed } = value as Record<
    string,
    unknown
  >;
  if (
    Object.keys(value).some(
      (key) => !["workspaceId", "profileId", "effort", "speed"].includes(key)
    ) ||
    !validWelcomeWorkspaceId(workspaceId) ||
    (Object.hasOwn(value, "effort") && effort === undefined) ||
    (Object.hasOwn(value, "speed") && speed === undefined) ||
    (profileId !== null && !NativeChatProfiles.validId(profileId))
  )
    throw new Error("native_chat_permission_mode_invalid");
  if (speed !== undefined) validateSpeed(speed);
  return { workspaceId, profileId, effort: agentEffort(effort), speed };
}

function selectionTarget(value: unknown): NativeChatSelections.Target {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1
  )
    throw new Error("native_chat_selection_invalid");
  const target = value as { sessionId?: unknown; draftId?: unknown };
  if (
    typeof target.sessionId === "string" &&
    /^[A-Za-z0-9_.:@/-]{1,256}$/.test(target.sessionId)
  )
    return { sessionId: target.sessionId };
  if (token(target.draftId)) return { draftId: target.draftId };
  throw new Error("native_chat_selection_invalid");
}

function sameActive(
  left: ActiveNativeChat,
  right: ActiveNativeChat | null
): boolean {
  return left.chat === right?.chat && left.workspaceId === right.workspaceId;
}

function retainReview<T>(
  reviews: Map<string, T>,
  review: T,
  same: (left: T, right: T) => boolean,
  { preserveValue = false } = {}
): string {
  const existing = [...reviews].find(([, value]) => same(value, review));
  const id = existing?.[0] ?? randomUUID();
  reviews.delete(id);
  const oldest = reviews.keys().next().value;
  if (oldest && reviews.size >= MAX_REVIEWS) reviews.delete(oldest);
  reviews.set(id, preserveValue && existing ? existing[1] : review);
  return id;
}

function sameQuestion(
  left: NativeQuestionReview,
  right: NativeQuestionReview
): boolean {
  if (
    left.task.requestId !== right.task.requestId ||
    left.style !== right.style ||
    left.expiresWithTurn !== right.expiresWithTurn
  )
    return false;
  if ("questions" in left || "questions" in right)
    return (
      "questions" in left &&
      "questions" in right &&
      JSON.stringify(left.questions) === JSON.stringify(right.questions)
    );
  return (
    left.question === right.question &&
    left.options.length === right.options.length &&
    left.options.every((option, index) => option === right.options[index])
  );
}

function questionAnswer(
  input: unknown,
  review: NativeQuestionReview
): NativeChatQuestionAnswer {
  if (!("questions" in review))
    return singleQuestionAnswer(input, review.options.length);

  const batch = record(input);
  if (
    !batch ||
    batch.kind !== "batch" ||
    Object.keys(batch).length !== 2 ||
    !Array.isArray(batch.answers) ||
    batch.answers.length !== review.questions.length
  )
    throw new Error("native_chat_question_answer_invalid");

  const byId = new Map<string, unknown>();
  for (const value of batch.answers) {
    const entry = record(value);
    if (
      !entry ||
      Object.keys(entry).length !== 2 ||
      typeof entry.id !== "string" ||
      byId.has(entry.id)
    )
      throw new Error("native_chat_question_answer_invalid");
    byId.set(entry.id, entry.answer);
  }

  return {
    kind: "batch",
    answers: review.questions.map(({ id, options }) => ({
      id,
      answer: singleQuestionAnswer(byId.get(id), options.length),
    })),
  };
}

function singleQuestionAnswer(
  input: unknown,
  options: number
): NativeChatSingleQuestionAnswer {
  const answer = record(input);
  if (answer) {
    const fields = Object.keys(answer).length;
    if (answer.kind === "skipped" && fields === 1) return { kind: "skipped" };
    if (
      fields === 2 &&
      answer.kind === "choice" &&
      typeof answer.index === "number" &&
      Number.isSafeInteger(answer.index) &&
      answer.index >= 0 &&
      answer.index < options
    )
      return { kind: "choice", index: answer.index };
    if (
      fields === 2 &&
      answer.kind === "text" &&
      typeof answer.text === "string" &&
      answer.text.trim() &&
      Buffer.byteLength(answer.text) <= 4096
    )
      return { kind: "text", text: answer.text };
  }
  throw new Error("native_chat_question_answer_invalid");
}

function sameBasis(
  left: NativeChatSnapshot,
  right: NativeChatSnapshot
): boolean {
  return (
    left.sessionRevision === right.sessionRevision &&
    left.queueActionRevision === right.queueActionRevision &&
    left.steerTarget?.turnId === right.steerTarget?.turnId &&
    left.steerTarget?.images === right.steerTarget?.images &&
    left.current?.turnId === right.current?.turnId &&
    left.current?.epoch === right.current?.epoch &&
    left.current?.journalPosition === right.current?.journalPosition &&
    left.current?.controlRevision === right.current?.controlRevision &&
    left.latest?.turnId === right.latest?.turnId &&
    left.latest?.disposition === right.latest?.disposition &&
    left.latest?.status === right.latest?.status
  );
}

function token(value: unknown): value is string {
  return typeof value === "string" && TOKEN.test(value);
}

function operatingRegime(
  value: unknown
): NativeChatOperatingRegime | undefined {
  if (value === undefined || value === "act" || value === "plan") return value;
  throw new Error("native_chat_operating_regime_invalid");
}

const EFFORTS: ReadonlySet<unknown> = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra",
  "standard",
]);

function agentEffort(value: unknown): NativeChatEffort | undefined {
  if (value === undefined || EFFORTS.has(value))
    return value as NativeChatEffort | undefined;
  throw new Error("native_chat_effort_invalid");
}

function submitSelections(
  surfaces: NativeEditorSurfaceSelection | undefined,
  effort: NativeChatEffort | undefined,
  selectionRevision?: unknown,
  editorContext?: NativeEditorObservation,
  webSearch?: unknown,
  skills?: unknown
): [
  surfaces?: NativeEditorSurfaceSelection,
  effort?: NativeChatEffort,
  selectionRevision?: number,
  editorContext?: NativeEditorObservation,
  webSearch?: true,
  skills?: unknown,
] {
  if (skills !== undefined) {
    if (webSearch !== undefined && webSearch !== true)
      throw new Error("web_search_invalid");
    return [
      surfaces,
      effort,
      selectionRevision as number | undefined,
      editorContext,
      webSearch,
      skills,
    ];
  }
  if (webSearch !== undefined) {
    if (webSearch !== true) throw new Error("web_search_invalid");
    return [
      surfaces,
      effort,
      selectionRevision as number | undefined,
      editorContext,
      true,
    ];
  }
  if (editorContext)
    return [
      surfaces,
      effort,
      selectionRevision as number | undefined,
      editorContext,
    ];
  if (selectionRevision !== undefined)
    return [surfaces, effort, selectionRevision as number];
  if (effort) return [surfaces, effort];
  return surfaces ? [surfaces] : [];
}

function receiptAfterBrowserChange(
  error: unknown,
  prior: NativeChatAcceptance | null
): NativeChatAcceptance {
  // The host verifies captured editor context before checking the live
  // browser lease. Recover only the already accepted receipt in this case.
  if (
    prior &&
    error instanceof Error &&
    error.message === "submission_browser_tools_changed"
  )
    return prior;
  throw error;
}

function requireObservation(
  attachment: Attachment,
  id: unknown
): NativeChatSnapshot {
  const snapshot = token(id) ? attachment.observations.get(id) : undefined;
  if (!snapshot) throw new Error("native_chat_observation_unavailable");
  return snapshot;
}

function queuedAction(input: unknown): NativeChatQueueCheckoutRequest {
  const value = record(input);
  if (
    !value ||
    Object.keys(value).length !== 3 ||
    !token(value.observationId) ||
    typeof value.inputId !== "string" ||
    typeof value.requestId !== "string"
  )
    throw new Error("native_chat_queue_change_invalid");
  return {
    observationId: value.observationId,
    inputId: value.inputId,
    requestId: value.requestId,
  };
}

function queueChange(input: unknown): NativeChatQueueChange {
  const change = record(input);
  if (
    change &&
    token(change.observationId) &&
    typeof change.requestId === "string"
  ) {
    const { action, observationId, requestId, inputId } = change;
    const count = Object.keys(change).length;
    const basis = { observationId, requestId };
    if (action === "resume" && count === 3) return { ...basis, action };
    if (typeof inputId === "string") {
      if (action === "withdraw" && count === 4)
        return { ...basis, action, inputId };
      if (
        (action === "replace" || action === "replaceText") &&
        count === 5 &&
        typeof change.text === "string"
      )
        return { ...basis, action, inputId, text: change.text };
      if (
        action === "move" &&
        count === 5 &&
        (change.direction === "up" || change.direction === "down")
      )
        return { ...basis, action, inputId, direction: change.direction };
      if (
        action === "place" &&
        count === 5 &&
        Number.isSafeInteger(change.index) &&
        (change.index as number) >= 0
      )
        return { ...basis, action, inputId, index: change.index as number };
    }
  }
  throw new Error("native_chat_queue_change_invalid");
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function withInputRevision(
  value: unknown,
  selectionRevision: unknown
): unknown {
  const input = record(value);
  return input && selectionRevision !== input.selectionRevision
    ? { ...input, selectionRevision }
    : value;
}

function emptyAttachment(session: NativeChatSession): Attachment {
  return {
    id: randomUUID(),
    session,
    observations: new Map(),
    steerOffers: new Map(),
    approvals: new Map(),
    questions: new Map(),
    librarySelections: new Map(),
    goals: new Map(),
  };
}

/** A side chat's own attachment, while its parent still holds it. */
function sideLink(
  attachment: Attachment
): { parent: Attachment; link: SideLink } | undefined {
  const parent = attachment.sideOf?.parent;
  if (!parent) return undefined;
  for (const link of parent.sides ?? [])
    if (link.attachment === attachment) return { parent, link };
  return undefined;
}

function sideAttachment(attachment: Attachment): NativeChatSideAttachment {
  const side = attachment.sideOf?.side;
  if (!side) throw new Error("native_chat_side_unavailable");
  return {
    attachmentId: attachment.id,
    sessionId: attachment.session.id,
    parentSessionId: side.parent,
    compacted: side.compacted,
    omitted: side.omitted,
  };
}
