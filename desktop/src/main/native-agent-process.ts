import type { ChatGptTurnCapabilities } from "@grida/ai-host";
// GRIDA-SEC-004 / GRIDA-SEC-008 — main-owned ACP connection to the packaged agent.
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { promisify } from "node:util";
import {
  NativeChatSkills,
  type NativeChatSkill,
  type NativeEditorSurfaceSnapshot,
} from "@grida/desktop-bridge";
import { NativeProviderRoutes } from "./native-provider-routes";
import { NativeChatRoutes } from "./native-chat-routes";
import { ChatStartupTiming } from "./chat-startup-timing";
import { NativeProviderSelection } from "./native-provider-selection";
import { NativeAgentArtifacts } from "./native-agent-artifacts";
import { NativeAgentBackgroundProcesses } from "./native-agent-background-processes";
import { NativeAgentDeletion } from "./native-agent-deletion";
import { NativeAgentCommands } from "./native-agent-commands";
import { NativeCommandProfiles } from "./native-agent-command-profile";
import type { NativeCommandRuntime } from "./native-command-runtime";
import { nativeAgentErrorCode } from "./native-agent-config";
import { NativeAgentHooks } from "./native-agent-hooks";
import { NativeAgentRevisions } from "./native-agent-revisions";
import type { NativeMcpLaunch } from "./native-mcp-launch";
import { NativeAgentGoals } from "./native-agent-goals";
import { NativeChatTitle } from "./native-chat-title";
import { NativeFxCommandHost } from "./native-fx-command-host";
import {
  FxReconciliationBusy,
  type FxCommandHooks,
  type FxCommandScope,
} from "./fx-chat-command";
import { FxChatMedia } from "./fx-chat-media";
import {
  NativeImageGeneration,
  type ImageReferenceReview,
} from "./native-image-generation";
import { NativeImageEditRequest } from "./native-image-edit-request";
import { NativeImagePlacement } from "./native-image-placement";
import type { NativeChatOutputs } from "./native-chat-outputs";
import {
  NativeImageRoutes,
  type ImageRouteSettings,
} from "./native-image-routes";
import { NativeFileReference } from "./native-file-reference";
import { NativeAttachmentBatch } from "./native-attachment-batch";
import { NativeInputImages } from "./native-input-images";
import { NativeToolImages } from "./native-tool-images";
import { NativeQueuedMessages } from "./native-queued-messages";
import { NativeSubagentActivity } from "./native-subagent-activity";
import { NativeActivityOrder } from "./native-activity-order";
import { NativeSelectedImages } from "./native-selected-images";
import { NativeLibraryReferences } from "./native-library-references";
import {
  NativeEditorSurfaceEndpoints,
  type NativeEditorSurfaceDelivery,
  type NativeEditorSvgSelectionDelivery,
  type NativeEditorSvgTextDelivery,
} from "./native-editor-surfaces";
import type { DesktopBrowserToolLease } from "./desktop-browser-tools";
import { NativeDesktopTools } from "./native-desktop-tools";
import {
  NativeAgentPermissions,
  type NativeWorkspaceSelection,
} from "./native-agent-permissions";
import {
  NativeProviderEgress,
  type NativeProviderNetwork,
} from "./native-provider-egress";
import {
  NativeGatewayConnection,
  type NativeGatewayBilling,
} from "./native-gateway-connection";

const FRAME_LIMIT = 1024 * 1024;
const REQUEST_LIMIT = 16;
const EDITOR_BUSY_REPLY_LIMIT = 8 * 1024;
const START_TIMEOUT_MS = 10_000;
const execAgent = promisify(execFile);
const SHUTDOWN_TIMEOUT_MS = 12_000;
const KILL_TIMEOUT_MS = 2_000;
const SESSION_EFFORT = "co.grida/session/effort";
const SESSION_FOLLOW_UP = "co.grida/session/follow-up";
const LIBRARY_SELECTION_CAPABILITIES = {
  "co.grida/session/library-selections": 1,
  "co.grida/session/answer-library-selection": 1,
} as const;
const CATALOG_QUERY = "co.grida/session/catalog-query";
const CATALOG_TRANSCRIPT = "co.grida/catalog/transcript";
const CATALOG_TRANSCRIPT_OUTLINE = "co.grida/catalog/transcript-outline";
export const QUESTION_BATCHES = {
  list: "co.grida/session/questions-v2",
  answer: "co.grida/session/answer-question-v2",
} as const;
const QUESTION_ADMISSION_METHODS = new Set([
  "_co.grida/session/submit",
  "_co.grida/session/enqueue",
  "_co.grida/session/replace",
  "_co.grida/session/revise",
  "_co.grida/goal/start",
]);
export const TRANSCRIPT_WINDOW = "co.grida/session/transcript-window";
const TRANSCRIPT_OUTLINE = "co.grida/session/transcript-outline";
export const EXTENSION_SYSTEM_INSTRUCTIONS =
  "co.grida/session/extension-system-instructions";
export const COMPACTION_ITEMS = "co.grida/session/compaction-items";
export const PREDICT_PROMPT = "co.grida/session/predict-prompt";
const MODEL_CHANGE = "co.grida/session/model-change";
const SUBAGENT_CAPABILITIES = {
  "co.grida/subagent/list": 1,
  "co.grida/subagent/create": 1,
  "co.grida/subagent/assign": 1,
  "co.grida/subagent/inspect": 1,
  "co.grida/subagent/pause": 1,
  "co.grida/subagent/resume": 1,
  "co.grida/subagent/stop": 1,
} as const;
const CHILD_STEERING = "co.grida/subagent/steer";
const CHILD_MESSAGING = "co.grida/subagent/send-message";
const CHILD_QUEUE = [
  "co.grida/subagent/resume-queue",
  "co.grida/subagent/withdraw",
] as const;

export type NativeAgentLaunch = {
  resourcesPath: string;
  bundledCommands?: () => Promise<readonly NativeCommandRuntime.Command[]>;
  stateDirectory: string;
  processCwd?: string;
  provider: "openai-compatible" | "responses" | "anthropic" | "gemini";
  endpoint: string;
  model: string;
  wireModel?: string;
  imageInput?: boolean;
  /** Total context capacity for this resolved model binding. */
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  compatibleOutputLimitField?: "max-tokens";
  llamaCppInputCount?: true;
  /** The selected model accepts a reasoning level for each turn. */
  reasoning?: true;
  credentialHome?: string;
  configuredEndpointKey?: string;
  /** Main-owned settings identity, including anonymous configured endpoints. */
  configuredEndpointId?: string;
  configHome?: string;
  hooks?: NativeAgentHooks;
  providerNetwork?: NativeProviderNetwork;
  inputRouteConnectionId?: string | null;
  lookupProviderRoute?: NativeProviderRoutes.Lookup;
  lookupPredictionRoute?: NativeProviderRoutes.PredictionLookup;
  gatewayScope?: string;
  gatewayJobBilling?: NativeGatewayConnection["readJobBilling"];
  subscriptionScope?: string;
  subscriptionSpeeds?: readonly string[];
  subscriptionCapabilities?: () => Promise<ChatGptTurnCapabilities>;
  /** Trusted Main opt-in for child work on the selected provider connection. */
  subagents?: true;
  /** Title an untitled chat from its first request (one extra model request). */
  chatTitles?: true;
  mcp?: NativeMcpLaunch;
  workspace?: NativeWorkspaceSelection;
  imageGeneration?: NativeImageGeneration;
  imageRouteSettings?: ImageRouteSettings;
  imagePlacement?: NativeImagePlacement;
  library?: NativeLibraryReferences.Service;
  reviewImageReference?: ImageReferenceReview;
  capabilities?: Readonly<Record<string, 1>>;
  routeChat?: NativeChatRoutes.Handler;
  onSessionUpdate?: (params: unknown) => void;
  onFxActivity?: (
    sessionId: string,
    turnId: string,
    toolCallId: string
  ) => void;
};
const EDITOR_CONTEXT = "co.grida/session/editor-context";
const MESSAGE_CONTEXT = "co.grida/session/message-context";

type Pending = {
  method: string;
  prediction?: AbortController;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type EditorRequest = {
  controller: AbortController;
  reply?: {
    bytes: Buffer;
    ifRevoked?: () => Buffer | undefined;
  };
};

type GatewayAttempt = Readonly<{
  sessionId: string;
  turnId: string;
  operationId: string;
  attemptId: string;
  child?: Readonly<{ childId: string; inputId: string }>;
}>;

/** Exact child custody after the bounded stop attempt has run out of time. */
export class NativeAgentTerminationPending extends Error {
  readonly terminated: Promise<void>;
  private observed = false;

  constructor(exited: Promise<unknown>) {
    super("native_agent_shutdown_unverified");
    this.terminated = exited.then(() => {
      this.observed = true;
    });
  }

  get hasExited(): boolean {
    return this.observed;
  }
}

export class NativeAgentProcess {
  private static readonly approvalProbes = new Map<
    string,
    { identity: string; supported: Promise<ReadonlySet<string>> }
  >();
  readonly permissions?: NativeAgentPermissions;
  private readonly pending = new Map<number, Pending>();
  private readonly providerRequests = new Set<number | string>();
  private readonly gatewayBillingRequests = new Map<
    number | string,
    AbortController
  >();
  private readonly editorEndpoints: NativeEditorSurfaceEndpoints;
  private readonly buffer = Buffer.allocUnsafe(FRAME_LIMIT);
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private readonly exited: Promise<{
    code: number | null;
    signal: string | null;
  }>;
  private buffered = 0;
  private nextId = 1;
  private ready = false;
  private imageInput = false;
  private imageGenerationEnabled = false;
  private imageRouteSupport = false;
  private hostedMediaSupport = false;
  private fxCommands?: NativeFxCommandHost;
  private onFxActivity?: NativeAgentLaunch["onFxActivity"];
  private reviewFx?: (
    signal: AbortSignal,
    prompt: { message: string; detail: string; accept: string }
  ) => ReturnType<NonNullable<ImageRouteSettings["reviewCommand"]>>;
  private imageRoutes?: NativeImageRoutes;
  private chatOutputs?: NativeChatOutputs | null;
  private imageReference = false;
  private imagePlacementEnabled = false;
  private imageAttachmentEnabled = false;
  private imageWorkspaceReferenceEnabled = false;
  private imageEditSupport = false;
  private imageReferenceWorkflowSupport = false;
  private imageEditRecoverySupport = false;
  private librarySelection = false;
  private libraryReferences = false;
  private fileInput = false;
  private fileReference = false;
  private attachmentBatches = false;
  private inputImages = false;
  private toolImages = false;
  private inputImageChunks = false;
  private queuedMessages = false;
  private queueActions = false;
  private followUp = false;
  private queuedTextReplacement = false;
  private selectedImage = false;
  private agentEffort = false;
  private historyRevision = false;
  private transcriptWindow = false;
  private transcriptOutline = false;
  private catalogTranscript = false;
  private chatCoordination = false;
  private routeChat?: NativeChatRoutes.Handler;
  private activityOrder = false;
  private compactionItems = false;
  private optionalQuestions = false;
  private questionBatches = false;
  private reconsiderDenials = false;
  private readonly questionBatchPreference = new AsyncLocalStorage<boolean>();
  private catalogQuery = false;
  private modelChange = false;
  private inputRoutes = false;
  private turnCapabilities = false;
  get acceptsTurnCapabilities() {
    return this.connected && this.turnCapabilities;
  }
  private predictionRoutes = false;
  get acceptsInputRoutes() {
    return this.connected && this.inputRoutes;
  }
  private changingModel = false;
  private gatewayBillingEnabled = false;
  private childGatewayBilling = false;
  private namedChildren = false;
  private childTurnControls = false;
  private childMessaging = false;
  private childQueueControls = false;
  private childActivity = false;
  private artifacts = false;
  private savedChatDeletion = false;
  private savedChatDeletionPreview = false;
  private backgroundProcesses = false;
  private goalCompletionReview = false;
  private goalManualContinuation = false;
  private goalFundedReview = false;
  private goalNamedChild = false;
  private goalSpending = false;
  private editorSurfaces = false;
  private editorSurfaceOpen = false;
  private editorSvgText = false;
  private editorBrowserTools = false;
  private editorBrowserMcp = false;
  private editorTools = false;
  private editorToolSources = false;
  private editorWorkbenchPaths = false;
  private editorContext = false;
  private editorToolContext = false;
  private messageContext = false;
  private extensionSystemInstructions = false;
  private initialTitle = false;
  private promptPrediction = false;
  private readonly editorRequests = new Map<string | number, EditorRequest>();
  private readonly editorBusyReplies = new Map<string | number, Buffer>();
  private editorBusyReplyBytes = 0;
  private chatSelection = false;
  private permissionMode = false;
  private readonly commandCapabilities = new Set<string>();
  private chatLifecycle = false;
  private observedExit = false;
  private shutdown: Promise<void> | undefined;
  private failure: Error | undefined;

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly onSessionUpdate?: (params: unknown) => void,
    permissions?: Readonly<{
      askRoots: ReadonlyMap<string, string>;
      scopedAccess?: ConstructorParameters<typeof NativeAgentPermissions>[2];
    }>,
    private readonly providerEgress?: NativeProviderEgress,
    private readonly imageGeneration?: NativeImageGeneration,
    private readonly imagePlacement?: NativeImagePlacement,
    private readonly reviewImageReference?: ImageReferenceReview,
    private readonly gatewayJobBilling?: NativeAgentLaunch["gatewayJobBilling"],
    private readonly providerRoutes?: NativeProviderRoutes,
    private readonly workspaceRoot?: string,
    private readonly library?: NativeLibraryReferences
  ) {
    this.editorEndpoints = new NativeEditorSurfaceEndpoints(workspaceRoot);
    if (permissions) {
      this.permissions = new NativeAgentPermissions(
        (method, params) => this.call(method, params),
        permissions.askRoots,
        permissions.scopedAccess,
        () => (this.acceptsChatCoordination ? workspaceRoot : undefined)
      );
    }
    let diagnostics = "";
    this.exited = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        this.observedExit = true;
        const diagnostic = nativeAgentErrorCode(diagnostics);
        this.fail(new Error(diagnostic ?? "native_agent_disconnected"));
        resolve({ code, signal });
      });
    });
    child.once("error", () => this.disconnect("native_agent_spawn_failed"));
    child.stdin.on("error", () => this.disconnect("native_agent_input_failed"));
    child.stdout.on("error", () =>
      this.disconnect("native_agent_output_failed")
    );
    child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    // Retain the last bounded diagnostics so fatal codes survive config warnings.
    child.stderr.on("error", () =>
      this.disconnect("native_agent_diagnostics_failed")
    );
    child.stderr.on("data", (chunk: Buffer) => {
      diagnostics = (
        diagnostics + chunk.subarray(-4096).toString("utf8")
      ).slice(-4096);
    });
  }

  private onCatalogChanged?: (params: unknown) => void;

  get terminated() {
    return this.exited;
  }

  get connected(): boolean {
    return this.ready && !this.failure && !this.shutdown;
  }

  async forgetFxActivity(sessionId: string) {
    await this.imageRoutes?.forgetCommandActivity(sessionId);
  }

  async collectFxResult(
    sessionId: string,
    turnId: string,
    callId: string,
    operationId: string,
    signal: AbortSignal
  ) {
    const routes = this.imageRoutes;
    const scope = routes?.callScope(sessionId, turnId, callId, operationId);
    if (!routes || !scope) throw new Error("fx_chat_collection_unavailable");
    await routes.recoverCommand(
      scope,
      "collect",
      this.fxCommandHooks(scope, signal),
      signal,
      operationId
    );
  }

  openFxWorkflow(
    sessionId: string,
    turnId: string,
    callId: string,
    operationId: string,
    signal: AbortSignal
  ) {
    return this.imageRoutes?.openCommandViewer(
      sessionId,
      turnId,
      callId,
      operationId,
      signal
    );
  }

  fxActivity(sessionId: string, turnId: string, toolCallId: string) {
    const operations =
      this.imageRoutes?.commandActivity(sessionId, turnId, toolCallId) ?? [];
    if (this.imagePlacement && this.workspaceRoot) return operations;
    return operations.map((operation) =>
      operation.placement === "pending"
        ? { ...operation, placement: "unavailable" as const }
        : operation
    );
  }

  private fxCommandHooks(
    scope: FxCommandScope,
    signal: AbortSignal
  ): FxCommandHooks {
    const review = this.reviewFx;
    const placement = this.imagePlacement;
    const root = this.workspaceRoot;
    return {
      onActivity: () =>
        this.onFxActivity?.(scope.sessionId, scope.turnId, scope.toolCallId),
      ...(review && {
        authorizeSpend: async (operation) => {
          const maximum = operation.forecast.highUsd;
          if (
            maximum === null ||
            !Number.isFinite(maximum) ||
            maximum < 0 ||
            operation.forecast.unpricedCalls
          )
            return;
          const receipt = await review(signal, {
            message: `Allow up to $${maximum} for this FX ${operation.kind}?`,
            detail: operation.workflow ?? operation.route ?? operation.planId,
            accept: "Allow",
          });
          if (receipt.kind !== "approved") return;
          try {
            receipt.check();
            return maximum;
          } finally {
            receipt.close();
          }
        },
        authorizeFiles: async (transfer, route) => {
          const provider =
            route.provider === "openrouter"
              ? "OpenRouter"
              : "Vercel AI Gateway";
          const receipt = await review(signal, {
            message: `Send ${transfer.files.length === 1 ? "this file" : "these files"} to ${provider}?`,
            detail: [
              route.model,
              ...transfer.files.map(
                (file) => `${file.name} (${file.size} bytes)`
              ),
            ].join("\n"),
            accept: "Send",
          });
          if (receipt.kind !== "approved") return false;
          try {
            receipt.check();
            return !signal.aborted;
          } finally {
            receipt.close();
          }
        },
      }),
      ...(placement &&
        root && {
          placeFile: async (output, retained) => {
            const requested = output.requestedPath;
            if (
              !requested ||
              !path.isAbsolute(requested) ||
              path.normalize(requested) !== requested
            )
              throw new Error("workspace_media_path_invalid");
            const relative = path.relative(root, requested);
            const callId = randomUUID();
            const reply = await placement.place(
              callId,
              {
                sessionId: scope.sessionId,
                turnId: scope.turnId,
                callId,
                path: relative,
                artifact: {
                  source: "chat",
                  id: retained.id,
                  mediaType: retained.mediaType,
                  bytes: retained.bytes,
                  sha256: retained.sha256,
                },
              },
              signal
            );
            if (reply.kind !== "published" && reply.kind !== "already_present")
              throw new Error("workspace_media_placement_unavailable");
            return requested;
          },
        }),
    };
  }

  get hasExited(): boolean {
    return this.observedExit;
  }

  get acceptsPng(): boolean {
    return this.connected && this.imageInput;
  }

  get acceptsLibrarySelection(): boolean {
    return this.connected && (this.librarySelection || this.libraryReferences);
  }

  get acceptsLibraryReferences(): boolean {
    return this.connected && this.libraryReferences;
  }

  get acceptsTranscriptWindow(): boolean {
    return this.connected && this.transcriptWindow;
  }

  get acceptsTranscriptOutline(): boolean {
    return this.connected && this.transcriptOutline;
  }

  get acceptsCatalogTranscript(): boolean {
    return this.connected && this.catalogTranscript;
  }

  get acceptsChatCoordination(): boolean {
    return this.connected && this.chatCoordination;
  }

  get acceptsActivityOrder(): boolean {
    return this.connected && this.activityOrder;
  }

  get acceptsCompactionStart(): boolean {
    return (
      this.connected &&
      this.commandCapabilities.has(
        NativeAgentCommands.compactionStartCapability
      )
    );
  }

  get acceptsCompactionItems(): boolean {
    return this.connected && this.compactionItems;
  }

  get acceptsCatalogQuery(): boolean {
    return this.connected && this.catalogQuery;
  }

  get acceptsOptionalQuestions(): boolean {
    return this.connected && this.optionalQuestions;
  }

  get acceptsReconsideration(): boolean {
    return this.connected && this.reconsiderDenials;
  }

  get acceptsQuestionBatches(): boolean {
    return this.connected && this.questionBatches;
  }

  get acceptsEditorContext(): boolean {
    return this.connected && this.editorContext;
  }

  get acceptsEditorToolContext(): boolean {
    return this.connected && this.editorToolContext;
  }

  get acceptsMessageContext(): boolean {
    return this.connected && this.messageContext;
  }

  get acceptsExtensionSystemInstructions(): boolean {
    return this.connected && this.extensionSystemInstructions;
  }

  get acceptsPromptPrediction(): boolean {
    return this.connected && this.promptPrediction;
  }

  get acceptsInitialTitle(): boolean {
    return this.connected && this.initialTitle;
  }

  get acceptsChildGatewayBilling(): boolean {
    return this.connected && this.childGatewayBilling;
  }

  get acceptsFile(): boolean {
    return this.connected && this.fileInput;
  }

  get acceptsFileReference(): boolean {
    return this.connected && this.fileReference;
  }

  get acceptsAttachmentBatches(): boolean {
    return this.connected && this.attachmentBatches;
  }

  get acceptsInputImages(): boolean {
    return this.connected && this.inputImages;
  }

  get acceptsToolImages(): boolean {
    return this.connected && this.toolImages;
  }

  get acceptsInputImageChunks(): boolean {
    return this.connected && this.inputImageChunks;
  }

  get acceptsQueuedMessages(): boolean {
    return this.connected && this.queuedMessages;
  }

  get acceptsQueueActions(): boolean {
    return this.connected && this.queueActions;
  }

  get acceptsFollowUp(): boolean {
    return this.connected && this.followUp;
  }

  get acceptsQueuedTextReplacement(): boolean {
    return this.connected && this.queuedMessages && this.queuedTextReplacement;
  }

  get acceptsSelectedImage(): boolean {
    return this.connected && this.imageInput && this.selectedImage;
  }

  get supportsSelectedImage(): boolean {
    return this.connected && this.selectedImage;
  }

  get acceptsPermissionMode(): boolean {
    return this.connected && this.permissionMode;
  }

  get acceptsSelection(): boolean {
    return this.connected && this.chatSelection;
  }

  get acceptsEffort(): boolean {
    return this.connected && this.agentEffort;
  }

  get acceptsHistoryRevision(): boolean {
    return this.connected && this.historyRevision;
  }

  get acceptsGoalCompletion(): boolean {
    return this.connected && this.goalCompletionReview;
  }

  get acceptsGoalManualContinuation(): boolean {
    return this.connected && this.goalManualContinuation;
  }

  get acceptsGoalEffort(): boolean {
    return this.connected && this.goalFundedReview;
  }

  get acceptsGoalNamedChild(): boolean {
    return this.acceptsSubagents && this.goalNamedChild;
  }

  get acceptsGoalSpending(): boolean {
    return this.connected && this.goalSpending;
  }

  get acceptsSubagents(): boolean {
    return this.connected && this.namedChildren;
  }

  get acceptsSubagentTurnControls(): boolean {
    return this.acceptsSubagents && this.childTurnControls;
  }

  get acceptsSubagentMessaging(): boolean {
    return this.acceptsSubagents && this.childMessaging;
  }

  get acceptsSubagentQueueControls(): boolean {
    return this.acceptsSubagents && this.childQueueControls;
  }

  get acceptsSubagentActivity(): boolean {
    return this.acceptsSubagents && this.childActivity;
  }

  get acceptsArtifacts(): boolean {
    return this.connected && this.artifacts;
  }

  get acceptsSavedChatDeletion(): boolean {
    return this.connected && this.savedChatDeletion;
  }

  get acceptsChatLifecycle(): boolean {
    return this.connected && this.chatLifecycle;
  }

  get acceptsSavedChatDeletionPreview(): boolean {
    return this.acceptsSavedChatDeletion && this.savedChatDeletionPreview;
  }

  get acceptsBackgroundProcesses(): boolean {
    return this.connected && this.backgroundProcesses;
  }

  get availableCommands() {
    return this.connected
      ? NativeAgentCommands.available((key) =>
          this.commandCapabilities.has(key)
        )
      : [];
  }

  static executable(resourcesPath: string): string {
    if (!path.isAbsolute(resourcesPath))
      throw new Error("native_agent_absolute_directory_required");
    const resources = path.join(resourcesPath, "native-agent");
    const executable = path.join(
      resources,
      process.platform === "win32" ? "grida-agent.exe" : "grida-agent"
    );
    const directory = fs.lstatSync(resources, { throwIfNoEntry: false });
    const file = fs.lstatSync(executable, { throwIfNoEntry: false });
    if (
      !directory?.isDirectory() ||
      !file?.isFile() ||
      (process.platform !== "win32" &&
        ((directory.mode & 0o022) !== 0 ||
          (file.mode & 0o022) !== 0 ||
          (file.mode & 0o111) === 0))
    ) {
      throw new Error("native_agent_installation_unavailable");
    }
    return executable;
  }

  /** Whether the packaged host can launch with scoped approvals before a chat exists. */
  static async supportsScopedApprovals(
    resourcesPath: string
  ): Promise<boolean> {
    if (process.platform !== "darwin" && process.platform !== "linux")
      return false;
    try {
      const options = await this.approvalLaunchOptions(
        this.executable(resourcesPath)
      );
      return options.has("--allow-scoped-approvals");
    } catch {
      return false;
    }
  }

  /** The switch is parsed before ACP can advertise the host's permission modes. */
  private static async approvalLaunchOptions(
    executable: string
  ): Promise<ReadonlySet<string>> {
    const [installed, file] = await Promise.all([
      fs.promises.realpath(executable).catch(() => undefined),
      fs.promises.lstat(executable, { bigint: true }).catch(() => undefined),
    ]);
    if (!installed || !file?.isFile()) return new Set();
    const identity = [
      file.dev,
      file.ino,
      file.size,
      file.mtimeNs,
      file.ctimeNs,
    ].join("/");
    const cached = this.approvalProbes.get(installed);
    if (cached?.identity === identity) return cached.supported;
    const supported: Promise<ReadonlySet<string>> = execAgent(
      executable,
      ["serve", "--help"],
      {
        env: {},
        timeout: 2000,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
        encoding: "utf8",
        windowsHide: true,
      }
    )
      .then(
        ({ stdout }) =>
          new Set(
            Array.from(
              stdout.matchAll(/^[ \t]*(--allow-[\w-]+)[ \t]*\r?$/gm),
              (match) => match[1]
            )
          )
      )
      .catch(() => {
        // A timeout or process error can clear on a later launch.
        if (this.approvalProbes.get(installed)?.supported === supported) {
          this.approvalProbes.delete(installed);
        }
        return new Set<string>();
      });
    this.approvalProbes.set(installed, { identity, supported });
    return supported;
  }

  /** Read the native skill catalog without opening storage or a model route. */
  static async skills(
    resourcesPath: string,
    workspace?: Readonly<{
      root: string;
      device: string;
      inode: string;
      bundledFx: boolean;
    }>
  ): Promise<readonly NativeChatSkill[]> {
    const args = ["skills"];
    if (workspace) {
      args.push(
        "--workspace-root",
        workspace.root,
        "--workspace-device",
        workspace.device,
        "--workspace-inode",
        workspace.inode
      );
      if (workspace.bundledFx) args.push("--bundled-fx");
    }
    try {
      const { stdout } = await execAgent(this.executable(resourcesPath), args, {
        env: {},
        timeout: 5000,
        killSignal: "SIGKILL",
        maxBuffer: FRAME_LIMIT,
        encoding: "utf8",
        windowsHide: true,
      });
      const skills = NativeChatSkills.catalog(JSON.parse(stdout));
      if (!skills) throw new Error("native_chat_skills_invalid_response");
      return skills;
    } catch {
      throw new Error("native_chat_skills_unavailable");
    }
  }

  /** Metadata-only ACP host. Its client has no provider route or editor capabilities. */
  static async startCatalog(
    resourcesPath: string,
    registry: string,
    onChanged: (params: unknown) => void,
    onSessionUpdate?: (params: unknown) => void
  ): Promise<NativeAgentProcess | null> {
    const stopTiming = ChatStartupTiming.start("catalog-spawn-initialize");
    const child = spawn(
      this.executable(resourcesPath),
      ["serve-catalog", "--stdio", "--catalog-registry", registry],
      {
        cwd: path.dirname(registry),
        env: {},
        shell: false,
        windowsHide: true,
        stdio: "pipe",
      }
    );
    const owner = new NativeAgentProcess(child, onSessionUpdate);
    owner.onCatalogChanged = onChanged;
    try {
      const capabilities = {
        [CATALOG_QUERY]: 1,
        [NativeChatRoutes.capability]: 1,
        "co.grida/catalog/watch": 1,
        "co.grida/session/read-state": 1,
        ...(onSessionUpdate && {
          [CATALOG_TRANSCRIPT]: 1,
          [CATALOG_TRANSCRIPT_OUTLINE]: 1,
        }),
      };
      const reply = object(
        await owner.request(
          "initialize",
          { protocolVersion: 1, clientCapabilities: { _meta: capabilities } },
          START_TIMEOUT_MS
        )
      );
      const advertised = object(object(reply?.agentCapabilities)?._meta);
      if (
        reply?.protocolVersion !== 1 ||
        advertised?.["co.grida/catalog/watch"] !== 1 ||
        advertised?.[CATALOG_QUERY] !== 1
      ) {
        await owner.close();
        return null;
      }
      owner.catalogTranscript =
        !!onSessionUpdate && advertised?.[CATALOG_TRANSCRIPT] === 1;
      owner.chatCoordination = advertised?.[NativeChatRoutes.capability] === 1;
      owner.transcriptOutline =
        owner.catalogTranscript &&
        advertised?.[CATALOG_TRANSCRIPT_OUTLINE] === 1;
      owner.ready = true;
      return owner;
    } catch (error) {
      await owner.close();
      // clap reports an unknown subcommand on binaries predating this capability.
      if ((await owner.exited).code === 2) return null;
      throw error;
    } finally {
      stopTiming();
    }
  }

  static async start(
    options: NativeAgentLaunch,
    library?: NativeLibraryReferences
  ): Promise<NativeAgentProcess> {
    const imageGeneration = options.workspace
      ? options.imageGeneration
      : undefined;
    const imageRoutes =
      options.workspace && options.imageRouteSettings
        ? new NativeImageRoutes(options.imageRouteSettings)
        : undefined;
    const routeImages = !!(
      options.workspace &&
      options.providerNetwork &&
      options.lookupProviderRoute
    );
    const imagePlacement =
      imageGeneration || routeImages || imageRoutes
        ? options.imagePlacement
        : undefined;
    const reviewImageReference =
      imageGeneration?.supportsReference || routeImages || imageRoutes
        ? options.reviewImageReference
        : undefined;
    const providerEgress = NativeProviderRoutes.egress({
      ...options,
      imageGeneration,
    });
    if (options.subagents && !options.providerNetwork)
      throw new Error("native_agent_subagent_transport_unavailable");
    for (const directory of [
      options.resourcesPath,
      options.stateDirectory,
      options.processCwd,
      options.configHome,
    ]) {
      if (directory !== undefined && !path.isAbsolute(directory)) {
        throw new Error("native_agent_absolute_directory_required");
      }
    }
    const executable = NativeAgentProcess.executable(options.resourcesPath);
    const workspace = options.workspace;
    const hookOwner = options.hooks;
    const hooks =
      workspace && hookOwner
        ? await ChatStartupTiming.measure("hooks-profile", () =>
            hookOwner.launch(options.resourcesPath, workspace)
          )
        : undefined;
    const commandProfile = workspace
      ? await ChatStartupTiming.measure("command-profile", async () =>
          NativeCommandProfiles.launch(
            options.resourcesPath,
            workspace.primary.path,
            hooks,
            workspace.protectedPaths,
            await options.bundledCommands?.()
          )
        )
      : undefined;
    const permissionProfile = workspace
      ? await ChatStartupTiming.measure("permission-profile", () =>
          NativeAgentPermissions.stage(
            options.stateDirectory,
            workspace,
            hooks,
            commandProfile
          )
        )
      : undefined;
    const inputRoutes = !!(providerEgress && options.lookupProviderRoute);
    const predictionRoutes = !!(
      providerEgress && options.lookupPredictionRoute
    );
    const directLocalPrediction =
      !providerEgress &&
      NativeProviderSelection.isLoopbackEndpoint(options.endpoint);
    const providerRoutes =
      inputRoutes || predictionRoutes || options.subscriptionCapabilities
        ? new NativeProviderRoutes(
            options.inputRouteConnectionId ?? null,
            options,
            options.lookupProviderRoute,
            options.lookupPredictionRoute
          )
        : undefined;
    const capabilities: Record<string, 1> = {
      ...options.capabilities,
      ...(options.hooks ? NativeAgentHooks.capabilities : {}),
      ...(permissionProfile ? NativeAgentPermissions.capabilities : {}),
    };
    // A document, nested deck or unbound launch can never negotiate routing
    // through the generic capability bag.
    delete capabilities[NativeChatRoutes.capability];
    delete capabilities[NativeChatRoutes.routes];
    delete capabilities[NativeChatRoutes.roots];
    const chatRoot =
      options.routeChat && workspace?.allowScopedAccess
        ? workspace.primary.path
        : undefined;
    if (options.subagents) {
      // Review support is negotiated with the worker, independently of the
      // connection's provider and any optional monetary spending capability.
      delete capabilities[SESSION_EFFORT];
      delete capabilities[NativeAgentGoals.fundedReviewCapability];
      delete capabilities[NativeAgentGoals.namedChildCapability];
    }
    if (providerEgress) capabilities[NativeProviderEgress.capability] = 1;
    if (imageGeneration) capabilities[NativeImageGeneration.capability] = 1;
    const requestDeletion =
      process.platform === "darwin" || process.platform === "linux";
    const args = [
      "serve",
      "--stdio",
      "--state-dir",
      permissionProfile?.stateDirectory ?? options.stateDirectory,
      "--provider",
      options.provider,
      "--endpoint",
      options.endpoint,
      "--model",
      options.model,
    ];
    if (options.wireModel !== undefined) {
      args.push("--supervised-wire-model", options.wireModel);
      if (options.imageInput) args.push("--supervised-image-input");
    }
    if (options.maxOutputTokens !== undefined)
      args.push("--max-output-tokens", String(options.maxOutputTokens));
    if (providerEgress && options.contextWindowTokens !== undefined)
      args.push(
        "--supervised-context-window-tokens",
        String(options.contextWindowTokens)
      );
    if (options.compatibleOutputLimitField !== undefined)
      args.push(
        "--compatible-output-limit-field",
        options.compatibleOutputLimitField
      );
    if (options.credentialHome)
      args.push("--credential-home", options.credentialHome);
    if (providerEgress) args.push("--supervised-provider");
    if (options.llamaCppInputCount) args.push("--llama-cpp-input-count");
    if (options.reasoning) args.push("--reasoning");
    if (imageGeneration)
      args.push("--desktop-image-generation", imageGeneration.binding);
    if (options.configuredEndpointKey !== undefined)
      args.push(
        "--supervised-configured-endpoint-key",
        options.configuredEndpointKey
      );
    if (options.gatewayScope)
      args.push("--supervised-gateway-scope", options.gatewayScope);
    if (options.subagents) args.push("--subagents");
    if (options.chatTitles) args.push("--chat-titles");
    if (options.subscriptionScope)
      args.push("--supervised-chatgpt-scope", options.subscriptionScope);
    if (permissionProfile)
      args.push("--permission-profile", permissionProfile.profile);
    // Keep the content-derived profile path stable for work accepted by an
    // earlier binary. The launcher selects additional per-action capabilities.
    const approvalOptions = permissionProfile?.scopedAccess
      ? await this.approvalLaunchOptions(executable)
      : undefined;
    const scopedAccess =
      permissionProfile?.scopedAccess &&
      approvalOptions?.has("--allow-scoped-approvals")
        ? {
            ...permissionProfile.scopedAccess,
            commandEscalation: approvalOptions.has(
              "--allow-reviewed-command-retry"
            ),
          }
        : undefined;
    if (scopedAccess) args.push("--allow-scoped-approvals");
    if (scopedAccess?.commandEscalation)
      args.push("--allow-reviewed-command-retry");
    const environment = nativeEnvironment();
    if (options.configHome) environment.GRIDA_HOME = options.configHome;
    if (options.mcp) {
      if (!options.workspace || !options.gatewayScope)
        throw new Error("native_desktop_mcp_gateway_workspace_required");
      await options.mcp.extendChild(
        options.workspace.primary.path,
        options.gatewayScope,
        args,
        environment
      );
    }
    const stopTiming = ChatStartupTiming.start("execution-spawn-initialize");
    const processOwner = new NativeAgentProcess(
      spawn(executable, args, {
        ...(options.processCwd && { cwd: options.processCwd }),
        env: environment,
        shell: false,
        windowsHide: true,
        stdio: "pipe",
      }),
      options.onSessionUpdate,
      permissionProfile && {
        askRoots: permissionProfile.askRoots,
        scopedAccess,
      },
      providerEgress,
      imageGeneration,
      imagePlacement,
      reviewImageReference,
      options.gatewayJobBilling,
      providerRoutes,
      options.workspace?.primary.path,
      library
    );
    processOwner.imageRoutes = imageRoutes;
    processOwner.onFxActivity = options.onFxActivity;
    if (options.workspace && options.imageRouteSettings?.reviewCommand) {
      const review = options.imageRouteSettings.reviewCommand;
      const workspaceId = options.workspace.id;
      processOwner.reviewFx = (signal, prompt) =>
        review(workspaceId, signal, prompt);
    }
    const offerFxHost = Boolean(
      imageRoutes?.commandAvailable &&
      permissionProfile &&
      commandProfile?.bundledSkills?.includes("desktop-fx") &&
      options.imageRouteSettings?.chatOutputs &&
      processOwner.child.pid
    );

    const chatOutputs = options.imageRouteSettings?.chatOutputs;
    if (options.workspace?.generatedOutputRoot || chatOutputs !== undefined) {
      processOwner.chatOutputs =
        permissionProfile && commandProfile ? (chatOutputs ?? null) : null;
    }
    try {
      const response = object(
        await processOwner.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {
              _meta: {
                ...capabilities,
                ...(chatRoot && {
                  [NativeChatRoutes.capability]: 1,
                  [NativeChatRoutes.routes]: 1,
                  [NativeChatRoutes.roots]: [chatRoot],
                  ...(requestDeletion && {
                    [NativeChatRoutes.lifecycleCapability]: 1,
                  }),
                }),
                ...(permissionProfile && {
                  [NativeAgentPermissions.reconsideration]: 1,
                }),
                ...((routeImages || imageRoutes) && {
                  [NativeImageGeneration.capability]: 1,
                }),
                ...(imageRoutes && { [NativeImageRoutes.capability]: 1 }),
                ...(offerFxHost && { [NativeFxCommandHost.capability]: 1 }),
                ...(offerFxHost &&
                  options.imageRouteSettings?.reviewChatGptImages && {
                    [NativeFxCommandHost.authoredImageCapability]: 1,
                  }),
                ...(offerFxHost && {
                  [NativeImageEditRequest.capability]: 1,
                  [NativeImageEditRequest.referenceWorkflowCapability]: 1,
                }),
                ...(imageRoutes &&
                  options.imageRouteSettings?.media && {
                    [FxChatMedia.capability]: 1,
                    ...(offerFxHost && {
                      [NativeImageEditRequest.recoveryCapability]: 1,
                    }),
                  }),
                ...((imageGeneration?.supportsReference ||
                  routeImages ||
                  imageRoutes) && {
                  [NativeImageGeneration.referenceCapability]: 1,
                }),
                ...(imagePlacement && { [NativeImagePlacement.capability]: 1 }),
                ...(reviewImageReference && {
                  [NativeImageGeneration.attachmentCapability]: 1,
                  [NativeImageGeneration.workspaceReferenceCapability]: 1,
                }),
                ...NativeAgentCommands.capabilities,
                ...NativeAgentRevisions.capabilities,
                [NativeAgentGoals.completionCapability]: 1,
                [NativeAgentGoals.manualContinuationCapability]: 1,
                ...(((options.gatewayScope && options.gatewayJobBilling) ||
                  inputRoutes) && {
                  [NativeAgentGoals.spendingCapability]: 1,
                }),
                ...(options.subagents && {
                  ...SUBAGENT_CAPABILITIES,
                  [CHILD_STEERING]: 1,
                  [CHILD_MESSAGING]: 1,
                  [CHILD_QUEUE[0]]: 1,
                  [CHILD_QUEUE[1]]: 1,
                  [NativeSubagentActivity.capability]: 1,
                  [SESSION_EFFORT]: 1,
                }),
                ...(options.subagents && {
                  [NativeAgentGoals.fundedReviewCapability]: 1,
                  [NativeAgentGoals.namedChildCapability]: 1,
                }),
                [NativeEditorSurfaceEndpoints.capability]: 1,
                ...(options.workspace && { [EDITOR_CONTEXT]: 1 }),
                [MESSAGE_CONTEXT]: 1,
                [EXTENSION_SYSTEM_INSTRUCTIONS]: 1,
                [NativeChatTitle.capability]: 1,
                ...((predictionRoutes || directLocalPrediction) && {
                  [PREDICT_PROMPT]: 1,
                }),
                ...(providerEgress && {
                  [NativeEditorSurfaceEndpoints.openCapability]: 1,
                  [NativeEditorSurfaceEndpoints.svgTextCapability]: 1,
                  [NativeEditorSurfaceEndpoints.browserCapability]: 1,
                  [NativeDesktopTools.capability]: 1,
                  [NativeDesktopTools.browserCapability]: 1,
                  [NativeDesktopTools.sourcesCapability]: 1,
                  ...(options.workspace && {
                    [NativeDesktopTools.workbenchPathsCapability]: 1,
                  }),
                  [NativeEditorSurfaceEndpoints.toolContextCapability]: 1,
                }),
                [NativeAgentArtifacts.capability]: 1,
                [NativeAgentBackgroundProcesses.capability]: 1,
                ...((options.gatewayJobBilling || inputRoutes) && {
                  [NativeGatewayConnection.billingCapability]: 1,
                  [NativeGatewayConnection.childBillingCapability]: 1,
                }),
                ...(options.workspace && LIBRARY_SELECTION_CAPABILITIES),
                ...(library && { [NativeLibraryReferences.capability]: 1 }),
                "co.grida/session/selected-file": 1,
                [NativeFileReference.capability]: 1,
                [NativeAttachmentBatch.capability]: 1,
                [NativeInputImages.capability]: 1,
                [NativeInputImages.chunkCapability]: 1,
                [NativeToolImages.capability]: 1,
                [NativeQueuedMessages.capability]: 1,
                [NativeQueuedMessages.actionsCapability]: 1,
                [SESSION_FOLLOW_UP]: 1,
                [NativeQueuedMessages.replaceTextCapability]: 1,
                [NativeSelectedImages.capability]: 1,
                [TRANSCRIPT_WINDOW]: 1,
                [TRANSCRIPT_OUTLINE]: 1,
                [COMPACTION_ITEMS]: 1,
                [CATALOG_QUERY]: 1,
                [QUESTION_BATCHES.list]: 1,
                [QUESTION_BATCHES.answer]: 1,
                [NativeActivityOrder.capability]: 1,
                [MODEL_CHANGE]: 1,
                ...(inputRoutes && { [NativeProviderRoutes.capability]: 1 }),
                ...((inputRoutes || options.subscriptionCapabilities) && {
                  [NativeProviderRoutes.turnCapability]: 1,
                }),
                ...(predictionRoutes && {
                  [NativeProviderRoutes.predictionCapability]: 1,
                }),
                "co.grida/session/selection": 1,
                "co.grida/session/permission-mode": 1,
                ...(requestDeletion && {
                  [NativeAgentDeletion.capability]: 1,
                  [NativeAgentDeletion.previewCapability]: 1,
                }),
              },
            },
          },
          START_TIMEOUT_MS
        )
      );
      if (
        response?.protocolVersion !== 1 ||
        object(response.agentInfo)?.name !== "grida-agent"
      ) {
        throw new Error("native_agent_protocol_incompatible");
      }
      const agentCapabilities = object(response.agentCapabilities);
      const advertised = object(agentCapabilities?._meta);
      processOwner.reconsiderDenials =
        !!permissionProfile &&
        advertised?.[NativeAgentPermissions.reconsideration] === 1;
      processOwner.transcriptWindow = advertised?.[TRANSCRIPT_WINDOW] === 1;
      if (
        chatRoot &&
        processOwner.transcriptWindow &&
        advertised?.[NativeChatRoutes.capability] === 1 &&
        advertised?.[NativeChatRoutes.routes] === 1
      ) {
        processOwner.chatCoordination = true;
        processOwner.routeChat = options.routeChat;
      }
      processOwner.transcriptOutline =
        processOwner.transcriptWindow && advertised?.[TRANSCRIPT_OUTLINE] === 1;
      processOwner.compactionItems = advertised?.[COMPACTION_ITEMS] === 1;
      processOwner.catalogQuery = advertised?.[CATALOG_QUERY] === 1;
      processOwner.optionalQuestions =
        advertised?.["co.grida/session/optional-questions"] === 1;
      processOwner.questionBatches =
        advertised?.[QUESTION_BATCHES.list] === 1 &&
        advertised?.[QUESTION_BATCHES.answer] === 1;
      processOwner.activityOrder =
        advertised?.[NativeActivityOrder.capability] === 1;
      processOwner.modelChange = advertised?.[MODEL_CHANGE] === 1;
      processOwner.inputRoutes =
        inputRoutes && advertised?.[NativeProviderRoutes.capability] === 1;
      processOwner.turnCapabilities =
        !!providerRoutes &&
        advertised?.[NativeProviderRoutes.turnCapability] === 1;
      processOwner.predictionRoutes =
        predictionRoutes &&
        advertised?.[NativeProviderRoutes.predictionCapability] === 1;
      processOwner.permissionMode =
        advertised?.["co.grida/session/permission-mode"] === 1;
      processOwner.chatSelection =
        advertised?.["co.grida/session/selection"] === 1;
      processOwner.gatewayBillingEnabled =
        (options.gatewayJobBilling !== undefined || processOwner.inputRoutes) &&
        advertised?.[NativeGatewayConnection.billingCapability] === 1;
      processOwner.childGatewayBilling =
        processOwner.gatewayBillingEnabled &&
        advertised?.[NativeGatewayConnection.childBillingCapability] === 1;
      for (const [capability, version] of Object.entries(capabilities)) {
        if (advertised?.[capability] !== version)
          throw new Error("native_agent_capabilities_unavailable");
      }
      processOwner.imageInput =
        object(agentCapabilities?.promptCapabilities)?.image === true;
      const routedImages = routeImages && processOwner.inputRoutes;
      processOwner.imageRouteSupport =
        !!imageRoutes && advertised?.[NativeImageRoutes.capability] === 1;
      processOwner.hostedMediaSupport =
        processOwner.imageRouteSupport &&
        !!options.imageRouteSettings?.media &&
        advertised?.[FxChatMedia.capability] === 1;
      if (
        offerFxHost &&
        processOwner.imageRouteSupport &&
        advertised?.[NativeFxCommandHost.capability] === 1
      ) {
        processOwner.fxCommands = new NativeFxCommandHost(
          imageRoutes!,
          executable,
          processOwner.child.pid!,
          (scope, signal) => processOwner.fxCommandHooks(scope, signal),
          options.imageRouteSettings?.reviewChatGptImages &&
            advertised?.[NativeFxCommandHost.authoredImageCapability] === 1
            ? async (scope) =>
                object(
                  await processOwner.request(
                    NativeFxCommandHost.checkAuthoredImageTurn,
                    scope,
                    5000
                  )
                )?.current === true
            : undefined
        );
      }
      const independentImage = processOwner.imageRouteSupport;
      processOwner.imageGenerationEnabled =
        (!!imageGeneration || routedImages || independentImage) &&
        advertised?.[NativeImageGeneration.capability] === 1;
      processOwner.imageReference =
        ((imageGeneration?.supportsReference === true &&
          processOwner.imageInput) ||
          routedImages ||
          independentImage) &&
        advertised?.[NativeImageGeneration.referenceCapability] === 1;
      processOwner.imagePlacementEnabled =
        (imageGeneration !== undefined || routedImages || independentImage) &&
        imagePlacement !== undefined &&
        advertised?.[NativeImagePlacement.capability] === 1;
      processOwner.imageAttachmentEnabled =
        reviewImageReference !== undefined &&
        (processOwner.imageInput || routedImages || independentImage) &&
        advertised?.[NativeImageGeneration.attachmentCapability] === 1;
      processOwner.imageWorkspaceReferenceEnabled =
        (imageGeneration?.supportsReference === true ||
          routedImages ||
          independentImage) &&
        reviewImageReference !== undefined &&
        advertised?.[NativeImageGeneration.workspaceReferenceCapability] === 1;
      processOwner.imageEditSupport =
        offerFxHost &&
        processOwner.hostedMediaSupport &&
        advertised?.[NativeImageEditRequest.capability] === 1;
      processOwner.imageReferenceWorkflowSupport =
        processOwner.imageEditSupport &&
        advertised?.[NativeImageEditRequest.referenceWorkflowCapability] === 1;
      processOwner.imageEditRecoverySupport =
        offerFxHost &&
        processOwner.hostedMediaSupport &&
        advertised?.[NativeImageEditRequest.recoveryCapability] === 1;
      processOwner.librarySelection =
        options.workspace !== undefined &&
        (processOwner.imageInput || routedImages) &&
        Object.keys(LIBRARY_SELECTION_CAPABILITIES).every(
          (key) => advertised?.[key] === 1
        );
      processOwner.libraryReferences =
        library !== undefined &&
        advertised?.[NativeLibraryReferences.capability] === 1;
      processOwner.fileInput =
        advertised?.["co.grida/session/selected-file"] === 1;
      processOwner.fileReference =
        advertised?.[NativeFileReference.capability] === 1;
      processOwner.attachmentBatches =
        advertised?.[NativeAttachmentBatch.capability] === 1;
      processOwner.inputImages =
        advertised?.[NativeInputImages.capability] === 1;
      processOwner.inputImageChunks =
        advertised?.[NativeInputImages.chunkCapability] === 1;
      processOwner.toolImages = advertised?.[NativeToolImages.capability] === 1;
      processOwner.queuedMessages =
        advertised?.[NativeQueuedMessages.capability] === 1;
      processOwner.queueActions =
        advertised?.[NativeQueuedMessages.actionsCapability] === 1;
      processOwner.followUp = advertised?.[SESSION_FOLLOW_UP] === 1;
      processOwner.queuedTextReplacement =
        advertised?.[NativeQueuedMessages.replaceTextCapability] === 1;
      processOwner.selectedImage =
        advertised?.[NativeSelectedImages.capability] === 1;
      processOwner.agentEffort =
        options.subagents === true && advertised?.[SESSION_EFFORT] === 1;
      processOwner.historyRevision = Object.keys(
        NativeAgentRevisions.capabilities
      ).every((key) => advertised?.[key] === 1);
      processOwner.goalCompletionReview =
        advertised?.[NativeAgentGoals.completionCapability] === 1;
      processOwner.goalManualContinuation =
        advertised?.[NativeAgentGoals.manualContinuationCapability] === 1;
      processOwner.goalFundedReview =
        processOwner.agentEffort &&
        advertised?.[NativeAgentGoals.fundedReviewCapability] === 1;
      processOwner.goalSpending =
        ((!!options.gatewayScope && !!options.gatewayJobBilling) ||
          processOwner.inputRoutes) &&
        advertised?.[NativeAgentGoals.spendingCapability] === 1;
      processOwner.goalNamedChild =
        processOwner.goalFundedReview &&
        advertised?.[NativeAgentGoals.namedChildCapability] === 1;
      processOwner.namedChildren =
        options.subagents === true &&
        Object.keys(SUBAGENT_CAPABILITIES).every(
          (key) => advertised?.[key] === 1
        );
      processOwner.childTurnControls = advertised?.[CHILD_STEERING] === 1;
      processOwner.childMessaging = advertised?.[CHILD_MESSAGING] === 1;
      processOwner.childQueueControls = CHILD_QUEUE.every(
        (key) => advertised?.[key] === 1
      );
      processOwner.childActivity =
        advertised?.[NativeSubagentActivity.capability] === 1;
      for (const key of Object.keys(NativeAgentCommands.capabilities)) {
        if (advertised?.[key] === 1) processOwner.commandCapabilities.add(key);
      }
      processOwner.artifacts =
        advertised?.[NativeAgentArtifacts.capability] === 1;
      processOwner.backgroundProcesses =
        advertised?.[NativeAgentBackgroundProcesses.capability] === 1;
      processOwner.savedChatDeletion =
        requestDeletion && advertised?.[NativeAgentDeletion.capability] === 1;
      processOwner.savedChatDeletionPreview =
        requestDeletion &&
        advertised?.[NativeAgentDeletion.previewCapability] === 1;
      processOwner.chatLifecycle =
        !!chatRoot &&
        requestDeletion &&
        advertised?.[NativeChatRoutes.lifecycleCapability] === 1;
      processOwner.editorSurfaces =
        providerEgress !== undefined &&
        advertised?.[NativeEditorSurfaceEndpoints.capability] === 1;
      processOwner.editorSurfaceOpen =
        processOwner.editorSurfaces &&
        advertised?.[NativeEditorSurfaceEndpoints.openCapability] === 1;
      processOwner.editorSvgText =
        processOwner.editorSurfaces &&
        advertised?.[NativeEditorSurfaceEndpoints.svgTextCapability] === 1;
      processOwner.editorBrowserTools =
        processOwner.editorSurfaces &&
        advertised?.[NativeEditorSurfaceEndpoints.browserCapability] === 1;
      processOwner.editorTools =
        processOwner.editorSurfaces &&
        advertised?.[NativeDesktopTools.capability] === 1;
      processOwner.editorBrowserMcp =
        processOwner.editorTools &&
        advertised?.[NativeDesktopTools.browserCapability] === 1;
      processOwner.editorToolSources =
        processOwner.editorTools &&
        advertised?.[NativeDesktopTools.sourcesCapability] === 1;
      processOwner.editorWorkbenchPaths =
        processOwner.editorToolSources &&
        options.workspace !== undefined &&
        advertised?.[NativeDesktopTools.workbenchPathsCapability] === 1;
      processOwner.editorToolContext =
        processOwner.editorTools &&
        advertised?.[NativeEditorSurfaceEndpoints.toolContextCapability] === 1;
      processOwner.editorContext =
        options.workspace !== undefined && advertised?.[EDITOR_CONTEXT] === 1;
      processOwner.messageContext =
        processOwner.transcriptWindow && advertised?.[MESSAGE_CONTEXT] === 1;
      processOwner.extensionSystemInstructions =
        advertised?.[EXTENSION_SYSTEM_INSTRUCTIONS] === 1;
      processOwner.promptPrediction =
        (processOwner.predictionRoutes || directLocalPrediction) &&
        advertised?.[PREDICT_PROMPT] === 1;
      processOwner.initialTitle =
        advertised?.[NativeChatTitle.capability] === 1;
      processOwner.ready = true;
      return processOwner;
    } catch (error) {
      await processOwner.close();
      throw error;
    } finally {
      stopTiming();
    }
  }

  /** Keep the attached renderer's preference local to the admitting request. */
  withQuestionBatchPreference<T>(available: boolean, admit: () => T): T {
    return this.questionBatchPreference.run(available, admit);
  }

  request(
    method: string,
    params: unknown,
    timeoutMs = 130_000,
    permission?: AbortSignal
  ): Promise<unknown> {
    if (this.changingModel)
      return Promise.reject(new Error("native_chat_model_change_busy"));
    if (method === NativeAgentPermissions.answerMethod)
      return Promise.reject(new Error("native_agent_approval_requires_review"));
    if (method === `_${PREDICT_PROMPT}`)
      return this.predictPrompt(params, timeoutMs, permission);
    if (
      this.acceptsQuestionBatches &&
      this.questionBatchPreference.getStore() === false &&
      QUESTION_ADMISSION_METHODS.has(method)
    ) {
      const input = object(params);
      if (input)
        params = {
          ...input,
          _meta: {
            ...object(input._meta),
            [QUESTION_BATCHES.list]: false,
          },
        };
    }
    return this.call(method, params, timeoutMs);
  }

  private get predictionPermission(): AbortSignal | undefined {
    for (const request of this.pending.values())
      if (request.prediction) return request.prediction.signal;
    return undefined;
  }

  private async predictPrompt(
    params: unknown,
    timeoutMs: number,
    permission?: AbortSignal
  ): Promise<unknown> {
    if (
      !this.acceptsPromptPrediction ||
      permission?.aborted ||
      this.predictionPermission
    )
      return { text: null };
    const controller = new AbortController();
    const id = this.nextId;
    const cancel = () => {
      controller.abort();
      if (this.connected && this.pending.has(id)) {
        // Main revokes egress synchronously. ACP cancellation also stops the
        // worker while it is preparing a request or waiting on a provider.
        try {
          this.notify("$/cancel_request", { requestId: id });
        } catch {
          // A disconnected worker cannot receive cancellation. Its pending
          // prediction still has no authority to dispatch from Main.
        }
      }
    };
    permission?.addEventListener("abort", cancel, { once: true });
    try {
      // Keep the slot until the worker replies, including after opt-out. A
      // delayed resolver from this request cannot borrow a later opt-in.
      const result = await this.call(
        `_${PREDICT_PROMPT}`,
        params,
        timeoutMs,
        controller
      );
      return permission?.aborted ? { text: null } : result;
    } catch (error) {
      if (permission?.aborted) return { text: null };
      throw error;
    } finally {
      permission?.removeEventListener("abort", cancel);
      controller.abort();
    }
  }

  /** Seal native work admission before the owner replaces this store's worker. */
  get modelChangePending(): boolean {
    return this.changingModel;
  }

  async prepareModelChange(): Promise<void> {
    if (!this.modelChange)
      throw new Error("native_chat_model_change_unsupported");
    if (this.changingModel) throw new Error("native_chat_model_change_busy");
    for (const request of this.pending.values())
      if (request.method !== `_${PREDICT_PROMPT}`)
        throw new Error("native_chat_model_change_pending_work");
    // An optional prediction must give way to an explicit connection switch.
    // A late native reply carries the retired id and cannot enter the new chat.
    for (const [id, prediction] of this.pending) {
      prediction.prediction?.abort();
      this.notify("$/cancel_request", { requestId: id });
      this.pending.delete(id);
      clearTimeout(prediction.timer);
      prediction.reject(new Error("native_chat_prediction_cancelled"));
    }
    this.changingModel = true;
    // A lost response can mean that native admission was already sealed.
    // Keep the local gate closed until this exact process has exited.
    const response = object(
      await this.call(`_${MODEL_CHANGE}`, { prepare: true }, 20_000)
    );
    const blocker = response?.blocker;
    if (
      typeof blocker === "string" &&
      [
        "pending_work",
        "active_turn",
        "retained_turn",
        "queued_input",
        "unresolved_goal",
        "delegated_session",
        "background_process",
      ].includes(blocker)
    ) {
      this.changingModel = false;
      throw new Error(`native_chat_model_change_${blocker}`);
    }
    if (response?.prepared !== true)
      throw new Error("native_chat_model_change_unverified");
  }

  async gatewayBillingStatus(
    attempt: GatewayAttempt
  ): Promise<NativeGatewayBilling> {
    if (
      !this.connected ||
      !this.gatewayBillingEnabled ||
      (attempt.child && !this.childGatewayBilling)
    )
      return { kind: "unavailable" };
    try {
      return NativeGatewayConnection.billingResult(
        await this.call(
          NativeGatewayConnection.billingStatusMethod,
          attempt,
          20_000
        )
      );
    } catch {
      return { kind: "unavailable" };
    }
  }

  registerEditorSurfaces(
    sessionId: string,
    snapshot: NativeEditorSurfaceSnapshot,
    requireCurrent: () => void,
    deliver: NativeEditorSurfaceDelivery | undefined,
    revision?: number,
    svgText?: NativeEditorSvgTextDelivery,
    browser?: DesktopBrowserToolLease,
    svgSelection?: NativeEditorSvgSelectionDelivery
  ) {
    if (this.connected && this.editorSurfaces)
      return this.editorEndpoints.register(
        sessionId,
        snapshot,
        requireCurrent,
        this.editorSurfaceOpen || this.editorTools ? deliver : undefined,
        revision,
        this.editorSvgText || this.editorTools ? svgText : undefined,
        this.editorBrowserTools || this.editorBrowserMcp ? browser : undefined,
        this.editorToolContext ? svgSelection : undefined
      );
  }

  private call(
    method: string,
    params: unknown,
    timeoutMs = 130_000,
    prediction?: AbortController
  ): Promise<unknown> {
    if (this.failure || this.shutdown) {
      return Promise.reject(this.failure ?? new Error("native_agent_closing"));
    }
    if (this.pending.size >= REQUEST_LIMIT)
      return Promise.reject(new Error("native_agent_request_limit"));
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 600_000
    ) {
      return Promise.reject(new Error("native_agent_invalid_timeout"));
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        // The host can still own the accepted operation and its response slot.
        reject(new Error("native_agent_request_timeout"));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer, prediction });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (this.changingModel) throw new Error("native_chat_model_change_busy");
    if (method === NativeAgentPermissions.answerMethod)
      throw new Error("native_agent_approval_requires_review");
    if (this.failure || this.shutdown)
      throw this.failure ?? new Error("native_agent_closing");
    this.write({ jsonrpc: "2.0", method, params });
  }

  close(): Promise<void> {
    return (this.shutdown ??= Promise.resolve().then(() => this.stop()));
  }

  private async stop(): Promise<void> {
    this.providerEgress?.close();
    this.providerRoutes?.close();
    this.cancelGatewayBillingRequests();
    this.imageGeneration?.close();
    this.fxCommands?.close();
    this.imageRoutes?.close();
    this.imagePlacement?.close();
    this.library?.close();
    this.closeEditorEndpoints();
    this.child.stdin.end();
    const exit = await bounded(this.exited, SHUTDOWN_TIMEOUT_MS);
    if (exit && !this.ready) return;
    if (exit?.code === 0 && exit.signal === null) return;
    if (!exit) {
      try {
        this.child.kill("SIGKILL");
      } catch {
        // A signal failure is not evidence that the child has closed.
      }
      const forced = await bounded(this.exited, KILL_TIMEOUT_MS);
      if (!forced && !this.observedExit)
        throw new NativeAgentTerminationPending(this.exited);
      if (!this.ready) return;
    }
    throw new Error("native_agent_shutdown_unverified");
  }

  private write(message: object): void {
    const bytes = Buffer.from(JSON.stringify(message) + "\n");
    if (!this.tryWrite(bytes)) throw new Error("native_agent_frame_limit");
  }

  private tryWrite(bytes: Buffer): boolean {
    if (
      bytes.length > FRAME_LIMIT ||
      this.child.stdin.writableLength + bytes.length > FRAME_LIMIT
    )
      return false;
    // A deferred frame can need space even when the writer never signals drain.
    this.child.stdin.write(bytes, (error) => {
      if (error) return;
      try {
        this.flushEditorReplies();
      } catch {
        this.disconnect("native_agent_browser_reply_failed");
      }
    });
    return true;
  }

  private editorReplyFrame(
    id: string | number,
    result?: object | null
  ): Buffer {
    const message = {
      jsonrpc: "2.0",
      id,
      ...(result
        ? { result }
        : {
            error:
              result === null
                ? { code: -32602, message: "Invalid params" }
                : { code: -32603, message: "Editor reply unverified" },
          }),
    };
    return Buffer.from(JSON.stringify(message) + "\n");
  }

  private startEditorRequest<T extends object>(
    id: string | number,
    invoke: (signal: AbortSignal) => Promise<T | null>,
    busy: () => T | null,
    replyGuard: (reply: T) => () => T | null | undefined
  ): void {
    if (this.editorRequests.has(id) || this.editorBusyReplies.has(id))
      throw new Error("native_agent_editor_request_id_reused");
    if (this.editorRequests.size >= REQUEST_LIMIT) {
      this.writeEditorBusyReply(id, busy());
      return;
    }
    const controller = new AbortController();
    const request = { controller };
    this.editorRequests.set(id, request);
    void invoke(controller.signal)
      .then(
        (result) => {
          const check = result ? replyGuard(result) : undefined;
          this.completeEditorRequest(
            id,
            request,
            result,
            check &&
              (() => {
                const revoked = check();
                return revoked === undefined
                  ? undefined
                  : this.editorReplyFrame(id, revoked);
              })
          );
        },
        () => this.completeEditorRequest(id, request)
      )
      .catch(() => this.disconnect("native_agent_editor_reply_failed"));
  }

  private completeEditorRequest(
    id: string | number,
    request: EditorRequest,
    result?: object | null,
    ifRevoked?: () => Buffer | undefined
  ): void {
    if (!this.connected) return;
    if (request.controller.signal.aborted) {
      this.editorRequests.delete(id);
      return;
    }
    const bytes = this.editorReplyFrame(id, result);
    const reply =
      bytes.length <= FRAME_LIMIT
        ? { bytes, ifRevoked }
        : { bytes: this.editorReplyFrame(id) };
    if (reply.bytes.length > FRAME_LIMIT)
      throw new Error("native_agent_frame_limit");
    // A completed request keeps its admitted slot until its one bounded frame
    // is written or canceled. This keeps the stdin cap and the admission cap.
    if (this.tryWriteEditorReply(reply)) this.editorRequests.delete(id);
    else request.reply = reply;
  }

  private tryWriteEditorReply(
    reply: NonNullable<EditorRequest["reply"]>
  ): boolean {
    const revoked = reply.ifRevoked?.();
    // An independently owned catalog can lose another source while queued.
    if (revoked) reply.bytes = revoked;
    return this.tryWrite(reply.bytes);
  }

  private writeEditorBusyReply(
    id: string | number,
    result: object | null
  ): void {
    const bytes = this.editorReplyFrame(id, result);
    if (this.tryWrite(bytes)) return;
    // The caller can time out if this queue also fills. The operation was never
    // dispatched, and its refusal must not disconnect the shared worker.
    if (this.editorBusyReplyBytes + bytes.length > EDITOR_BUSY_REPLY_LIMIT)
      return;
    this.editorBusyReplies.set(id, bytes);
    this.editorBusyReplyBytes += bytes.length;
  }

  private flushEditorReplies(): void {
    if (!this.connected) return;
    for (const [id, request] of this.editorRequests) {
      if (!request.reply) continue;
      if (!this.tryWriteEditorReply(request.reply)) return;
      this.editorRequests.delete(id);
    }
    for (const [id, bytes] of this.editorBusyReplies) {
      if (!this.tryWrite(bytes)) return;
      this.removeEditorBusyReply(id);
    }
  }

  private removeEditorBusyReply(id: string | number): void {
    const bytes = this.editorBusyReplies.get(id);
    if (bytes) {
      this.editorBusyReplyBytes -= bytes.length;
      this.editorBusyReplies.delete(id);
    }
  }

  private receive(chunk: Buffer): void {
    if (this.failure) return;
    try {
      let cursor = 0;
      while (cursor < chunk.length) {
        const newline = chunk.indexOf(10, cursor);
        const end = newline === -1 ? chunk.length : newline;
        const length = end - cursor;
        if (this.buffered + length >= FRAME_LIMIT)
          throw new Error("native_agent_frame_limit");
        chunk.copy(this.buffer, this.buffered, cursor, end);
        this.buffered += length;
        if (newline === -1) return;
        const line = this.decoder.decode(
          this.buffer.subarray(0, this.buffered)
        );
        this.buffered = 0;
        cursor = newline + 1;
        this.deliver(JSON.parse(line));
      }
    } catch {
      this.disconnect("native_agent_invalid_frame");
    }
  }

  private deliver(value: unknown): void {
    const message = object(value);
    if (message?.jsonrpc !== "2.0")
      throw new Error("native_agent_invalid_message");
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        if (typeof message.id !== "string" && typeof message.id !== "number")
          throw new Error("native_agent_invalid_message");
        const route = this.routeChat;
        if (
          this.connected &&
          route &&
          message.method === NativeChatRoutes.route
        ) {
          // Share the bounded reverse-request queue and revalidate at every
          // write attempt, including a reply delayed by pipe backpressure.
          let current: (() => void) | undefined;
          this.startEditorRequest(
            message.id,
            async (signal) => {
              const reply = await route(message.params, signal);
              current = reply.check;
              return reply.result;
            },
            () => null,
            () => () => {
              try {
                if (!current) return null;
                current();
                return undefined;
              } catch {
                return null;
              }
            }
          );
          return;
        }
        if (
          this.connected &&
          ((message.method === NativeProviderRoutes.turnMethod &&
            this.turnCapabilities) ||
            (message.method === NativeProviderRoutes.resolveMethod &&
              (object(message.params)?.purpose === "composerPrediction"
                ? this.predictionRoutes
                : this.inputRoutes)))
        ) {
          const id = message.id;
          if (this.providerRequests.has(id))
            throw new Error("native_agent_provider_request_id_reused");
          if (this.providerRequests.size >= REQUEST_LIMIT) {
            this.write({
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Provider route unavailable" },
            });
            return;
          }
          this.providerRequests.add(id);
          const resolving =
            message.method === NativeProviderRoutes.turnMethod
              ? this.providerRoutes!.turnCapabilities(message.params)
              : this.providerRoutes!.resolve(
                  message.params,
                  this.predictionPermission
                );
          void resolving
            .then(
              (result) => {
                if (this.connected) this.write({ jsonrpc: "2.0", id, result });
              },
              () => {
                if (this.connected)
                  this.write({
                    jsonrpc: "2.0",
                    id,
                    error: {
                      code: -32602,
                      message: "Provider route unavailable",
                    },
                  });
              }
            )
            .catch(() => this.disconnect("native_agent_provider_reply_failed"))
            .finally(() => this.providerRequests.delete(id));
          return;
        }
        if (
          message.method === NativeProviderEgress.exchangeMethod &&
          this.ready &&
          this.providerEgress &&
          !this.shutdown
        ) {
          this.providerRequest(message.id, message.params);
          return;
        }
        if (
          this.connected &&
          this.gatewayBillingEnabled &&
          message.method === NativeGatewayConnection.readJobBillingMethod
        ) {
          this.gatewayBillingRequest(message.id, message.params);
          return;
        }
        if (
          this.connected &&
          this.libraryReferences &&
          this.library &&
          (message.method === NativeLibraryReferences.readMethod ||
            message.method === NativeLibraryReferences.releaseMethod)
        ) {
          const library = this.library;
          const params = message.params;
          this.startEditorRequest<object>(
            message.id,
            (signal) =>
              message.method === NativeLibraryReferences.readMethod
                ? library.read(params, signal)
                : library.release(params),
            () => ({ error: "unavailable" }),
            () => () => undefined
          );
          return;
        }
        if (
          this.connected &&
          this.imageRouteSupport &&
          this.imageRoutes &&
          message.method === NativeImageRoutes.method
        ) {
          const id = message.id;
          const { authored, ...route } = object(message.params) ?? {};
          if (this.chatOutputs === null && route.binding === undefined) {
            this.write({ jsonrpc: "2.0", id, result: null });
            return;
          }
          void this.imageRoutes
            .resolve(
              route,
              this.hostedMediaSupport,
              !!this.fxCommands,
              this.fxCommands?.authoredImageEnabled === true &&
                authored === true,
              this.imageEditSupport && !!this.reviewImageReference,
              this.imageReferenceWorkflowSupport
            )
            .catch(() => null)
            .then((result) => {
              if (this.connected) this.write({ jsonrpc: "2.0", id, result });
            });
          return;
        }
        if (
          this.connected &&
          this.imageRoutes &&
          ((this.imageEditSupport &&
            message.method === NativeImageEditRequest.start) ||
            (this.imageEditRecoverySupport &&
              message.method === NativeImageEditRequest.recover))
        ) {
          const routes = this.imageRoutes;
          const recover = message.method === NativeImageEditRequest.recover;
          const edit = recover
            ? undefined
            : NativeImageEditRequest.parse(message.params);
          const scope =
            edit?.request.scope ??
            (recover
              ? NativeImageEditRequest.recovery(message.params)
              : undefined);
          const unavailable = () => ({ kind: "unavailable" as const });
          if (!scope) {
            this.writeEditorBusyReply(message.id, unavailable());
            return;
          }
          this.startEditorRequest<object>(
            message.id,
            async (signal) => {
              const hooks = this.fxCommandHooks(scope, signal);
              try {
                if (!edit)
                  return await routes.recoverEdit(scope, hooks, signal);
                const witness = async (
                  key:
                    | "current"
                    | "referenceCurrent"
                    | "userAuthorizedReference"
                ) =>
                  !signal.aborted &&
                  object(
                    await this.request(
                      NativeImageEditRequest.check,
                      edit.witness,
                      5000
                    ).catch(() => undefined)
                  )?.[key] === true &&
                  !signal.aborted;
                return await routes.edit(
                  edit.request,
                  {
                    chatOutputs: this.chatOutputs ?? undefined,
                    libraryReference: this.imageReference,
                    checkReference: () => witness("referenceCurrent"),
                    checkUserAuthorizedReference: () =>
                      witness("userAuthorizedReference"),
                    reviewAttachment: this.imageAttachmentEnabled
                      ? this.reviewImageReference
                      : undefined,
                    reviewWorkspace: this.imageWorkspaceReferenceEnabled
                      ? this.reviewImageReference
                      : undefined,
                  },
                  {
                    ...hooks,
                    checkAuthoredImageTurn: () => witness("current"),
                  },
                  signal
                );
              } catch {
                return { kind: "uncertain" };
              }
            },
            unavailable,
            () => () => undefined
          );
          return;
        }
        if (
          this.connected &&
          this.fxCommands &&
          (message.method === NativeFxCommandHost.open ||
            message.method === NativeFxCommandHost.recover)
        ) {
          const { method, id, params } = message;
          void this.fxCommands
            .request(id, method, params)
            .then(
              (result) => {
                if (this.connected) this.write({ jsonrpc: "2.0", id, result });
              },
              (error) => {
                if (this.connected)
                  this.write({
                    jsonrpc: "2.0",
                    id,
                    error:
                      error instanceof FxReconciliationBusy
                        ? {
                            code: -32000,
                            message:
                              "FX is checking this command. Try again when the current check finishes.",
                          }
                        : { code: -32603, message: "FX host unavailable" },
                  });
              }
            )
            .catch(() => this.disconnect("native_agent_fx_reply_failed"));
          return;
        }
        if (this.connected && this.hostedMediaSupport && this.imageRoutes) {
          const { method, id } = message;
          const params = object(message.params) ?? {};
          if (
            method === FxChatMedia.routesMethod ||
            method === FxChatMedia.recoverMethod ||
            method === FxChatMedia.videoMethod ||
            (method === NativeImageGeneration.method &&
              params.hostedCall === true)
          ) {
            void this.imageRoutes
              .hosted(method, id, params)
              .then((result) => {
                if (this.connected) this.write({ jsonrpc: "2.0", id, result });
              })
              .catch(() => this.disconnect("native_agent_media_reply_failed"));
            return;
          }
        }
        if (
          this.connected &&
          this.imageGenerationEnabled &&
          message.method === NativeImageGeneration.method
        ) {
          const id = message.id;
          const { routeId, imageBinding, ...params } =
            object(message.params) ?? {};
          const route = this.acceptsInputRoutes
            ? this.providerRoutes?.get(routeId)
            : undefined;
          const generation =
            routeId === undefined
              ? this.imageGeneration
              : route?.launch.imageGeneration;
          const authority = {
            chatOutputs: this.chatOutputs ?? undefined,
            libraryReference: this.imageReference,
            placement: this.imagePlacementEnabled,
            reviewAttachment: this.imageAttachmentEnabled
              ? this.reviewImageReference
              : undefined,
            reviewWorkspace: this.imageWorkspaceReferenceEnabled
              ? this.reviewImageReference
              : undefined,
          };
          const operation =
            imageBinding === undefined
              ? generation?.generate(id, params, authority)
              : this.imageRouteSupport && routeId === undefined
                ? this.imageRoutes?.generate(
                    imageBinding,
                    id,
                    params,
                    authority
                  )
                : undefined;
          if (!operation) {
            this.write({ jsonrpc: "2.0", id, result: { kind: "unavailable" } });
            return;
          }
          void operation
            .then((result) => {
              if (this.connected) this.write({ jsonrpc: "2.0", id, result });
            })
            .catch(() =>
              this.disconnect("native_agent_image_generation_reply_failed")
            );
          return;
        }
        if (
          this.connected &&
          this.imagePlacementEnabled &&
          this.imagePlacement &&
          message.method === NativeImagePlacement.method
        ) {
          const id = message.id;
          void this.imagePlacement
            .place(id, message.params)
            .then((result) => {
              if (this.connected) this.write({ jsonrpc: "2.0", id, result });
            })
            .catch(() =>
              this.disconnect("native_agent_image_placement_reply_failed")
            );
          return;
        }
        if (
          this.connected &&
          this.editorSvgText &&
          message.method === NativeEditorSurfaceEndpoints.svgTextMethod
        ) {
          const id = message.id;
          void this.editorEndpoints
            .svgText(message.params)
            .then(
              (result) =>
                this.write({
                  jsonrpc: "2.0",
                  id,
                  ...(result
                    ? { result }
                    : {
                        error: { code: -32602, message: "Invalid params" },
                      }),
                }),
              () =>
                this.write({
                  jsonrpc: "2.0",
                  id,
                  error: { code: -32603, message: "Editor reply unverified" },
                })
            )
            .catch(() => {});
          return;
        }
        if (
          this.connected &&
          this.editorBrowserTools &&
          message.method === NativeEditorSurfaceEndpoints.browserMethod
        ) {
          this.startEditorRequest(
            message.id,
            (signal) =>
              this.editorEndpoints.browserTool(message.params, signal),
            () => this.editorEndpoints.browserBusy(message.params),
            (reply) => this.editorEndpoints.browserReplyGuard(reply)
          );
          return;
        }
        if (
          this.connected &&
          this.editorTools &&
          message.method === NativeDesktopTools.method
        ) {
          this.startEditorRequest(
            message.id,
            (signal) =>
              this.editorEndpoints.desktopTools(
                message.params,
                signal,
                this.editorBrowserMcp,
                this.editorToolSources,
                this.editorWorkbenchPaths
              ),
            () =>
              this.editorEndpoints.desktopToolsBusy(
                message.params,
                this.editorBrowserMcp,
                this.editorToolSources,
                this.editorWorkbenchPaths
              ),
            (reply) =>
              this.editorEndpoints.desktopToolsReplyGuard(
                reply,
                message.params,
                this.editorBrowserMcp,
                this.editorToolSources,
                this.editorWorkbenchPaths
              )
          );
          return;
        }
        if (
          this.connected &&
          this.editorSurfaces &&
          (message.method === NativeEditorSurfaceEndpoints.readMethod ||
            (this.editorSurfaceOpen &&
              message.method === NativeEditorSurfaceEndpoints.openMethod))
        ) {
          const result =
            message.method === NativeEditorSurfaceEndpoints.readMethod
              ? this.editorEndpoints.read(message.params)
              : this.editorEndpoints.open(message.params);
          this.write({
            jsonrpc: "2.0",
            id: message.id,
            ...(result
              ? { result }
              : { error: { code: -32602, message: "Invalid params" } }),
          });
          return;
        }
        this.write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not found" },
        });
      } else if (message.method === NativeFxCommandHost.close) {
        this.fxCommands?.closeCommand(message.params);
      } else if (message.method === NativeProviderEgress.cancelMethod) {
        this.egress(message.params)?.cancel(message.params);
      } else if (message.method === "$/cancel_request") {
        const id = object(message.params)?.requestId;
        if (typeof id === "number" || typeof id === "string") {
          this.fxCommands?.cancel(id);
          this.gatewayBillingRequests.get(id)?.abort();
          const request = this.editorRequests.get(id);
          request?.controller.abort();
          if (request?.reply) this.editorRequests.delete(id);
          this.removeEditorBusyReply(id);
        }
        this.imageGeneration?.cancel(id);
        this.imageRoutes?.cancel(id);
        if (typeof id === "string" || typeof id === "number")
          this.providerRoutes?.cancelImage(id);
        this.imagePlacement?.cancel(id);
      } else if (message.method === "_co.grida/catalog/changed") {
        this.onCatalogChanged?.(message.params);
      } else if (message.method === "session/update") {
        try {
          this.onSessionUpdate?.(message.params);
        } catch {
          // Observation can be repaired through a subsequent snapshot.
        }
      }
      return;
    }
    const id = message.id;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id < 1 ||
      id >= this.nextId ||
      "result" in message === "error" in message
    ) {
      throw new Error("native_agent_invalid_response");
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if ("result" in message) pending.resolve(message.result);
    else {
      const code = object(message.error)?.data;
      pending.reject(
        new Error(
          typeof code === "string" && /^[a-z0-9_]{1,96}$/.test(code)
            ? code
            : "native_agent_request_failed"
        )
      );
    }
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.providerEgress?.close();
    this.providerRoutes?.close();
    this.cancelGatewayBillingRequests();
    this.imageGeneration?.close();
    this.fxCommands?.close();
    this.imageRoutes?.close();
    this.imagePlacement?.close();
    this.library?.close();
    this.closeEditorEndpoints();
    this.providerRequests.clear();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(this.failure);
    }
    this.pending.clear();
  }

  private disconnect(code: string): void {
    this.fail(new Error(code));
    void this.close().catch(() => {});
  }

  private closeEditorEndpoints(): void {
    for (const request of this.editorRequests.values())
      request.controller.abort();
    this.editorRequests.clear();
    this.editorBusyReplies.clear();
    this.editorBusyReplyBytes = 0;
    this.editorEndpoints.close();
  }

  private cancelGatewayBillingRequests(): void {
    for (const controller of this.gatewayBillingRequests.values())
      controller.abort();
    this.gatewayBillingRequests.clear();
  }

  private gatewayBillingRequest(id: number | string, params: unknown): void {
    if (this.gatewayBillingRequests.has(id))
      throw new Error("native_agent_gateway_request_id_reused");
    const value = object(params);
    const routeId = value?.routeId;
    const billing =
      routeId === undefined
        ? this.gatewayJobBilling
        : this.connected && (this.inputRoutes || this.predictionRoutes)
          ? this.providerRoutes?.get(routeId)?.launch.gatewayJobBilling
          : undefined;
    if (
      !billing ||
      this.gatewayBillingRequests.size >= REQUEST_LIMIT ||
      Object.keys(value ?? {}).length !== (routeId === undefined ? 1 : 2) ||
      typeof value?.requestId !== "string"
    ) {
      this.write({ jsonrpc: "2.0", id, result: { kind: "unavailable" } });
      return;
    }
    const controller = new AbortController();
    this.gatewayBillingRequests.set(id, controller);
    void billing(value.requestId, controller.signal)
      .then((result) => {
        if (this.connected && !controller.signal.aborted)
          this.write({ jsonrpc: "2.0", id, result });
      })
      .catch(() => this.disconnect("native_agent_gateway_billing_reply_failed"))
      .finally(() => this.gatewayBillingRequests.delete(id));
  }

  private egress(params: unknown): NativeProviderEgress | undefined {
    const routeId = object(params)?.routeId;
    if (routeId === undefined) return this.providerEgress;
    return this.connected && (this.inputRoutes || this.predictionRoutes)
      ? this.providerRoutes?.get(routeId)?.egress
      : undefined;
  }

  private providerRequest(id: number | string, params: unknown): void {
    if (this.providerRequests.has(id))
      throw new Error("native_agent_provider_request_id_reused");
    const egress = this.egress(params);
    if (
      !egress ||
      this.providerRequests.size >= REQUEST_LIMIT ||
      (object(params)?.action === "open" &&
        (this.providerRoutes?.openExchangeCount ?? 0) +
          (this.providerEgress?.openExchangeCount ?? 0) >=
          NativeProviderEgress.maxExchanges)
    ) {
      // Too many concurrent exchanges fail only this request; the agent
      // reports it as an unavailable transport and other chats keep running.
      this.write({ jsonrpc: "2.0", id, result: { status: "unavailable" } });
      return;
    }
    this.providerRequests.add(id);
    void egress
      .exchange(params)
      .then((result) => {
        if (!this.failure && !this.shutdown)
          this.write({ jsonrpc: "2.0", id, result });
      })
      .catch(() => {
        this.disconnect("native_agent_provider_reply_failed");
      })
      .finally(() => {
        this.providerRequests.delete(id);
      });
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nativeEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of [
    "SystemRoot",
    "TMPDIR",
    "TEMP",
    "TMP",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ]) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  return environment;
}

async function bounded<T>(
  promise: Promise<T>,
  timeout: number
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
