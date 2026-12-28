// GRIDA-SEC-004 — renderer-safe native chat projection.
import type {
  NativeEditorSurfaceOpen,
  NativeEditorSurfaceSnapshot,
} from "./native-editor-surfaces";
import type { NativeEditorSelection } from "./native-editor-selection";
import type { NativeEditorSvgText } from "./native-editor-svg-text";
import type {
  NativeChatSkill,
  NativeChatSkillReference,
} from "./native-chat-skills";
import type { NativeSubagentClient } from "./native-subagents";
import type { DesktopLibrary } from "./library";
import type {
  NativeChatDelivery,
  NativeChatDeliveryAction,
  NativeChatReference,
} from "./native-chat-delivery";
import type {
  NativeChatDisplayPart,
  NativeChatMessageContext,
} from "./native-chat-message-context";

export type NativeChatAttachment = Readonly<{
  attachmentId: string;
  sessionId: string;
}>;

/** The native destination and first input are durably bound to the draft. */
export type NativeChatDraftAttachment = NativeChatAttachment &
  Readonly<{
    /** Reuse this identity for the first submission and every retry of it. */
    firstInputId: string;
  }>;

export type NativeChatOperatingRegime = "act" | "plan";

/** Submit authored text and passive context to an attached native chat. */
export type NativeChatMessageInput = Readonly<{
  action?: "submit" | "enqueue";
  inputId: string;
  text: string;
  operatingRegime: NativeChatOperatingRegime;
  effort?: NativeChatEffort;
  selectionRevision?: number;
  webSearch?: true;
  messageContext: NativeChatMessageContext;
  skills?: readonly NativeChatSkillReference[];
}>;

type EditorObservationValue =
  | null
  | boolean
  | number
  | string
  | readonly EditorObservationValue[]
  | { readonly [key: string]: EditorObservationValue | undefined };

/** Bounded data observed by a Desktop-owned editor, without any tool authority. */
export type NativeEditorObservation = Readonly<{
  kind: string;
  surface: string;
  sampledAt: number;
  payload: Readonly<Record<string, EditorObservationValue | undefined>>;
}>;
/** Full access deliberately removes command filesystem and network confinement. */
export type NativeChatPermissionMode =
  | "restricted"
  | "approve_for_me"
  | "full_access";
export type NativeChatPermissionReview = Readonly<{
  reviewId: string;
  chatTitle: string;
  workspaceName: string;
}>;
export type NativeChatPermissionState = Readonly<{
  sessionId: string;
  revision: number;
  mode: NativeChatPermissionMode;
  available: readonly NativeChatPermissionMode[];
}>;

/**
 * Effort for one request, from least to most. `low` through `xhigh` set the
 * model's reasoning; `ultra` also adds the extended harness. `standard` is the
 * standard harness at `medium` reasoning.
 */
export type NativeChatEffort =
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "ultra"
  | "standard";

export type NativeChatSpeed = "standard" | "fast" | "ultrafast";

/** Optional features under the selected account and model, observed by Main. */
export type NativeChatTurnCapabilities =
  import("@grida/ai-host").ChatGptTurnCapabilities;

/** A new chat's effective connection and model, resolved without opening it. */
export type NativeWelcomeTurnCapabilities = NativeChatTurnCapabilities &
  Readonly<{ profileId: string | null; modelId: string }>;

/** Saved choices contain public identities only; never credentials or paths. */
export type NativeChatSelection = Readonly<{
  profileId: string | null;
  /** The exact wire model identity, not its display label. */
  modelId: string;
  effort: NativeChatEffort;
  speed?: NativeChatSpeed;
}>;

/** Exactly one logical chat or stable unsent draft, scoped by native Main. */
export type NativeChatSelectionTarget =
  | Readonly<{ sessionId: string; draftId?: never }>
  | Readonly<{ draftId: string; sessionId?: never }>;

export type NativeChatSelectionState = Readonly<{
  target: NativeChatSelectionTarget;
  revision: number;
  /** Null means legacy identity could not be resolved, without a fallback. */
  selection: NativeChatSelection | null;
  /** A saved choice can remain selected while its connection is unavailable. */
  available: boolean;
}>;

export type NativeHookEvent =
  | "session_start"
  | "before_input"
  | "before_tool"
  | "after_tool"
  | "before_completion";

export type NativeHookInfo = Readonly<{
  id: string;
  source: string;
  event: NativeHookEvent;
  tool?: string | null;
  enabled: boolean;
  mode: "required" | "observe";
  executable: string;
  arguments: readonly string[];
  timeoutMs: number;
  revision: string;
}>;

export type NativeHookResult = Readonly<{
  id: string;
  revision: string;
  event: NativeHookEvent;
  operation: string | null;
  status:
    | "allowed"
    | "denied"
    | "failed"
    | "cancelled"
    | "uncertain"
    | "invalid_reply"
    | "unavailable"
    | "deferred"
    | "skipped";
  reason?: string | null;
}>;

export type NativeHookInspection = Readonly<{
  supportedEvents: readonly NativeHookEvent[];
  active: readonly NativeHookInfo[];
  saved: readonly NativeHookInfo[];
  activation: "current" | "restart_required";
  results?: readonly NativeHookResult[];
}>;

/** Global user configuration; never a workspace hook-definition registry. */
export type NativeGlobalHookInspection = Readonly<{
  configPath: string;
  exists: boolean;
  hooks: readonly (NativeHookInfo & { trusted: boolean })[];
  diagnostics: readonly string[];
  configDiagnostics?: readonly string[];
  activation: "new_connections";
}>;

export type DesktopHooks = Readonly<{
  inspect(): Promise<NativeGlobalHookInspection>;
  reload(): Promise<NativeGlobalHookInspection>;
  review(
    id: string,
    revision: string
  ): Promise<NativeGlobalHookInspection | null>;
  open_config(): Promise<void>;
}>;

export type NativeChatCommand = "compact" | "fork";
export type NativeChatCommandResult =
  | Readonly<{ command: "fork"; sessionId: string }>
  | Readonly<{
      command: "compact";
      turnId: string | null;
      status:
        | "running"
        | "suspended"
        | "interrupted"
        | "installed"
        | "stale"
        | "failed"
        | "stopped"
        | "uncertain"
        | "no_change";
    }>;

/** The host admitted an identified manual compaction or had no context to compact. */
export type NativeChatCompactionAdmission =
  | Readonly<{ requestId: string; status: "admitted"; turnId: string }>
  | Readonly<{ requestId: string; status: "no_change"; turnId: null }>;

export type NativeChatImageInput = Readonly<{
  action: "submit" | "enqueue";
  inputId: string;
  text: string;
  png: ArrayBuffer;
  operatingRegime: NativeChatOperatingRegime;
  effort?: NativeChatEffort;
  selectionRevision?: number;
  webSearch?: true;
  messageContext?: NativeChatMessageContext;
  skills?: readonly NativeChatSkillReference[];
}>;

/**
 * The original selected File, not a preview or a caller-claimed disk path.
 * Preload and Main verify disk origin or capture the selected bytes once.
 */
export type NativeChatSelectedImageInput = Readonly<{
  action: "submit" | "enqueue";
  inputId: string;
  text: string;
  file: File;
  /** Optional original picker/drop File, used only to verify native disk origin. */
  originalFile?: File;
  operatingRegime: NativeChatOperatingRegime;
  effort?: NativeChatEffort;
  selectionRevision?: number;
  webSearch?: true;
  messageContext?: NativeChatMessageContext;
  skills?: readonly NativeChatSkillReference[];
}>;

export type NativeChatFileInput = Readonly<{
  action: "submit" | "enqueue";
  inputId: string;
  text: string;
  name: string;
  bytes: ArrayBuffer;
  operatingRegime: NativeChatOperatingRegime;
  effort?: NativeChatEffort;
  selectionRevision?: number;
  webSearch?: true;
  messageContext?: NativeChatMessageContext;
  skills?: readonly NativeChatSkillReference[];
}>;

/**
 * What the composer showed for an attachment: a small poster frame (a JPEG or
 * PNG data URL) and, for a video, its duration and dimensions. Kept with the
 * message so the transcript shows the same card after reopening.
 */
export type NativeChatAttachmentPreview = Readonly<{
  poster?: string;
  durationMs?: number;
  width?: number;
  height?: number;
}>;

/**
 * A file or folder attached by reference: the agent receives its path and facts, never
 * its bytes. `file` must be the File the person dropped, pasted or picked; the
 * Desktop preload resolves its path, which never reaches the renderer.
 */
export type NativeChatFileReferenceInput = Readonly<{
  action: "submit" | "enqueue";
  inputId: string;
  text: string;
  file: File;
  mimeType?: string;
  preview?: NativeChatAttachmentPreview;
  operatingRegime: NativeChatOperatingRegime;
  effort?: NativeChatEffort;
  selectionRevision?: number;
  webSearch?: true;
  messageContext?: NativeChatMessageContext;
  skills?: readonly NativeChatSkillReference[];
}>;

/** Maximum number of items in one negotiated native attachment batch. */
export const NATIVE_CHAT_MAX_ATTACHMENTS = 8;
/** Total selected original raster bytes per negotiated attachment batch. */
export const NATIVE_CHAT_MAX_ATTACHMENT_IMAGE_BYTES = 64 * 1024 * 1024;
/** Maximum number of native chat sessions attached to one Desktop frame. */
export const NATIVE_CHAT_MAX_SESSION_ATTACHMENTS = 16;

/** One explicitly selected item, in the order shown in the composer. */
export type NativeChatAttachmentInput = Readonly<
  | { kind: "image"; file: File; originalFile?: File }
  | { kind: "png" | "file"; name: string; bytes: ArrayBuffer }
  | {
      kind: "reference";
      file: File;
      mimeType?: string;
      preview?: NativeChatAttachmentPreview;
    }
>;

/** Submit the text and complete attachment list under one acceptance identity. */
export type NativeChatAttachmentsInput = Readonly<{
  action: "submit" | "enqueue";
  inputId: string;
  text: string;
  attachments: readonly NativeChatAttachmentInput[];
  operatingRegime: NativeChatOperatingRegime;
  effort?: NativeChatEffort;
  selectionRevision?: number;
  webSearch?: true;
  messageContext?: NativeChatMessageContext;
  skills?: readonly NativeChatSkillReference[];
}>;

/** Address one observed turn. Effort, selection and web search apply only to queue fallback. */
export type NativeChatFollowUpInput = Readonly<{
  expectedTurnId: string;
  inputId: string;
  text: string;
  attachments?: readonly NativeChatAttachmentInput[];
  effort?: NativeChatEffort;
  selectionRevision?: number;
  webSearch?: true;
}>;

export type NativeChatReadState = Readonly<{
  unread: boolean;
  revision: number;
  replyId: string | null;
}>;

export type NativeChatReadChange =
  | Readonly<{ kind: "acknowledge"; revision: number; replyId: string | null }>
  | Readonly<{ kind: "markUnread" }>;

export type NativeChatPage = Readonly<{
  sessionIds: readonly string[];
  readStates?: readonly (NativeChatReadState & { sessionId: string })[];
  titles?: readonly Readonly<{ sessionId: string; title: string }>[];
  /** Message recency on capable catalog hosts, including empty when all rows predate tracking. */
  lastMessage?: readonly Readonly<{ sessionId: string; atMs: number }>[];
  /** Latest local turn's settlement or start time; absent on older hosts. */
  lastActivity?: readonly Readonly<{ sessionId: string; atMs: number }>[];
  /** Listed chats running when the page was read. Older hosts omit this field. */
  runningSessionIds?: readonly string[];
  /** Listed chats with an unanswered question, approval or Library selection. */
  inputNeededSessionIds?: readonly string[];
  nextCursor: string | null;
}>;

export type NativeChatProfileChoice = Readonly<{
  id: string;
  connection: string;
  model: string;
  /** Canonical model on an offered ChatGPT subscription connection. */
  subscriptionModelId?: string;
  /** This exact binding accepts the product's normalized PNG input; no grant. */
  imageInput?: true;
  /** The model accepts a reasoning level, so every effort stop applies. */
  reasoning?: true;
  /** The connection can run Ultra's extended work and independent review. */
  ultra?: true;
  /** New Goals on this connection can enforce a USD spending limit. */
  goalSpending?: true;
  /** The model's context window in tokens, when known. */
  contextWindow?: number;
}>;

export type NativeChatSubscriptionIssue =
  | "disconnected"
  | "unavailable"
  | "reauthenticationRequired"
  | "noCompatibleModels";

export type NativeChatProfileCatalog = Readonly<{
  /** Live named connection. The default connection and a cold workspace both have no named owner. */
  active: string | null;
  /** Last explicitly saved app default, even when its connection is unavailable. */
  newChatDefault?: NativeChatSelection;
  /** Main guards worker replacement and preserves accepted work across chats. */
  modelChanges?: true;
  /** The live host can resolve each accepted input's saved connection independently. */
  inputRoutes?: true;
  /** Current subscription or model discovery status. */
  subscriptionIssue?: NativeChatSubscriptionIssue;
  /** Status of model discovery for a saved OpenAI project key. */
  openAiIssue?:
    | "loading"
    | "unavailable"
    | "keyRejected"
    | "modelsForbidden"
    | "noCompatibleModels";
  /** Discovery status for the configured standalone Gateway connection. */
  gatewayApiKeyIssue?: "unavailable" | "noCompatibleModels";
  /** A currently offered choice recommended only for an untouched new chat. */
  recommendedProfileId?: string;
  /** Context window of the default model, when known. */
  defaultContextWindow?: number;
  /** New Goals on the default connection can enforce a USD spending limit. */
  defaultGoalSpending?: true;
  choices: readonly NativeChatProfileChoice[];
  saved: readonly (NativeChatProfileChoice & {
    available: boolean;
    subscriptionIssue?:
      | NativeChatSubscriptionIssue
      | "unverifiedAccount"
      | "modelNotOffered";
    /** Explicit replacement on the current sign-in lineage for this exact model. */
    currentSubscriptionProfileId?: string;
    /** Current offered profile for the same verified preference and model. */
    renewedSubscriptionProfileId?: string;
    /** Stable app-wide preference for a recognized historical subscription ID. */
    subscriptionPreferenceId?: string;
  })[];
}>;

export type NativeChatProfileSelection =
  | Readonly<{ kind: "default" }>
  | Readonly<{ kind: "new" | "saved"; id: string }>;

export type NativeChatCatalogEntry = Readonly<{
  readState?: NativeChatReadState;
  sessionId: string;
  revision: number;
  title: string | null;
  archived: boolean;
  /** Latest local turn activity, not archive time or exact message time. */
  lastActivityAtMs?: number;
  /** A native titler for this chat is still running. */
  titleGenerationPending?: true;
  deletionAvailable?: true;
  activeForkAvailable?: true;
}>;

export type NativeChatLifecycleOutcome = Readonly<{
  changed?: readonly string[];
  failed?: readonly Readonly<{ sessionId: string; code: string }>[];
}>;

export type NativeChatCatalogChange = Pick<
  NativeChatCatalogEntry,
  "revision" | "title" | "archived"
>;

/**
 * A temporary side chat: an ordinary chat forked from its parent's committed
 * conversation and attached to the frame that opened it. Every chat method
 * takes its `attachmentId`; closing it discards the side chat.
 */
export type NativeChatSideAttachment = NativeChatAttachment &
  Readonly<{
    parentSessionId: string;
    /** The parent's model context had been compacted. */
    compacted: boolean;
    /** The copy leaves out parent material it cannot carry. */
    omitted: boolean;
  }>;

/** What a side chat refuses; its snapshot lists each one. */
export type NativeChatSideRefusal =
  | "fork"
  | "side_chat"
  | "compaction"
  | "goals"
  | "subagents"
  | "delegation"
  | "wakeups"
  | "catalog";

export type NativeChatSideSnapshot = Readonly<{
  parentSessionId: string;
  temporary: true;
  unavailable: readonly NativeChatSideRefusal[];
  /** The current title lives and ends with the side chat. */
  title?: string;
  titleGenerationPending?: true;
}>;

export type NativeChatReadiness =
  | "native-starting"
  | "native-ready"
  | "native-unavailable"
  | "native-gateway-unavailable"
  | "native-provider-key-required"
  | "native-provider-model-unavailable"
  | "native-hooks-review-required"
  | "native-hooks-configuration-invalid"
  | "native-configuration-invalid"
  | "native-provider-endpoint-https-required"
  | "native-provider-endpoint-approval-required"
  | "native-workspace-capacity";

export type NativeChatStartupResult = Readonly<{
  readiness: NativeChatReadiness;
  /** The active worker’s connection when it has a named profile. */
  selectedProfileId?: string;
}>;

export type NativeChatTurn = Readonly<{
  turnId: string;
  /** Model captured for the foreground turn, when recorded. */
  modelId?: string;
  epoch: number;
  journalPosition: number;
  historyPosition: number;
  controlRevision: number;
  paused: boolean;
  cancelled: boolean;
  disposition: "running" | "suspended" | "interrupted" | "settled";
  /** Whether this turn currently has an outstanding request for the person. */
  inputNeeded?: boolean;
  status: "succeeded" | "failed" | "cancelled" | "uncertain" | null;
}>;

/** Progress of a replacement provider request within the same turn. */
export type NativeChatProviderRetry = Readonly<{
  notBeforeMs: number;
  attempt: number;
  maxAttempts: number;
}>;

export type NativeChatSnapshot = Readonly<{
  sessionId: string;
  sessionRevision: number;
  queuedInputs: number;
  /** First page of waiting rows from this observation. Richer details can load separately. */
  queuePreview?: NativeChatQueuePage;
  pendingGoalId?: string;
  /** Changes when action eligibility changes at the same committed session revision. */
  queueActionRevision?: string;
  queueCheckout?: Readonly<{ checkoutId: string; inputId: string }>;
  /** The connected host accepts ordered attachment submissions and edits. */
  attachmentBatches?: true;
  /** The connected host acknowledges manual compaction at admission. */
  compactionStart?: true;
  historyRevisionAvailable?: true;
  subagentsAvailable?: true;
  /** Parent-scoped status, lifecycle and real child conversation observation. */
  subagentActivityAvailable?: true;
  goalNamedChildAvailable?: true;
  goalSpendingAvailable?: true;
  goalManualContinuationAvailable?: true;
  /** Earliest provider retry time in UTC milliseconds for the current turn. */
  retryNotBeforeMs?: number;
  /** Present while the current running turn is recovering its provider request. */
  providerRetry?: NativeChatProviderRetry;
  admissionPaused: boolean;
  /** Main accepts an explicit Resume for this idle, unpaused queue. */
  idleQueueResumeAvailable?: true;
  current: NativeChatTurn | null;
  /** The running main turn offered for a follow-up, including its own image support. */
  steerTarget?: Readonly<{ turnId: string; images: boolean }>;
  latest: NativeChatTurn | null;
  /** Present for a side chat. */
  side?: NativeChatSideSnapshot;
}>;

export type NativeChatObservation = Readonly<{
  observationId: string;
  snapshot: NativeChatSnapshot;
}>;

export type NativeChatRevisionTarget = Readonly<{
  reviewId: string;
  messageId: string;
  text: string;
  subsequentMessages: number;
  /** Identifies the reviewed history view independently of turn controls. */
  historyView?: number;
  effort?: "ultra";
}>;

const NATIVE_CHAT_MAX_REVISION_TEXT_BYTES = 512 * 1024;
const revisionTextEncoder = new TextEncoder();

/** Validate the authored and encoded text limits before a revision is sent. */
export function isValidNativeChatRevisionText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= NATIVE_CHAT_MAX_REVISION_TEXT_BYTES &&
    !!value.trim() &&
    revisionTextEncoder.encode(value).length <=
      NATIVE_CHAT_MAX_REVISION_TEXT_BYTES &&
    revisionTextEncoder.encode(JSON.stringify([{ kind: "text", text: value }]))
      .length <= NATIVE_CHAT_MAX_REVISION_TEXT_BYTES
  );
}

export type NativeChatRevisionInput = Readonly<{
  reviewId: string;
  text: string;
  operatingRegime: NativeChatOperatingRegime;
  effort?: NativeChatEffort;
}>;

export type NativeChatRevisionReceipt = Readonly<{
  sessionId: string;
  view: number;
  inputId: string;
  inputPosition: number;
}>;

export type NativeChatImageArtifact = Readonly<{
  id: string;
  kind: "image";
  mimeType: "image/png";
  label: "Cropped PNG";
  width: number;
  height: number;
  bytes: number;
}>;

export type NativeChatArtifactSaveResult = "saved" | "cancelled" | "failed";

export type NativeChatTokenCategory =
  | "input"
  | "output"
  | "uncached_input"
  | "cached_input"
  | "cache_creation_input"
  | "tool_input"
  | "reasoning_output";

export type NativeChatTokenUsage = Readonly<{
  reported: readonly Readonly<{
    category: NativeChatTokenCategory;
    /** Exact decimal subtotal from the reported attempts. */
    tokens: string;
    partial: boolean;
  }>[];
  attemptsWithoutCounts: number;
}>;

export type NativeChatGatewayChildRef = Readonly<{
  childId: string;
  inputId: string;
}>;

export type NativeChatGatewayAttemptRef = Readonly<{
  operationId: string;
  attemptId: string;
  child?: NativeChatGatewayChildRef;
}>;

export type NativeChatGatewayBillingAttempt = Omit<
  NativeChatGatewayAttemptRef,
  "child"
> &
  Readonly<
    | { kind: "settled"; chargedMills: string; refreshable: false }
    | { kind: "pending" | "unavailable"; refreshable: boolean }
  >;

export type NativeChatGatewayBillingAttempts = Readonly<{
  attempts: readonly NativeChatGatewayBillingAttempt[];
  omittedAttempts: number;
}>;

export type NativeChatGatewayChildBilling = NativeChatGatewayChildRef &
  Readonly<{
    name: string;
    disposition: Readonly<
      | { kind: "queued" | "withdrawn" }
      | { kind: "claimed" | "completed"; turn: string }
      | { kind: "superseded"; replacement: string }
    >;
    billing?: NativeChatGatewayBillingAttempts;
  }>;

export type NativeChatGatewayChildBillingPage = Readonly<{
  assignments: readonly NativeChatGatewayChildBilling[];
  nextAfter?: NativeChatGatewayChildRef;
  coverageIncomplete: boolean;
}>;

export type NativeChatGatewayBilling = NativeChatGatewayBillingAttempts &
  Readonly<{
    review?: NativeChatGatewayBillingAttempts;
    children?: NativeChatGatewayChildBillingPage;
  }>;

export type NativeChatTurnSummary = Readonly<{
  turnId: string;
  status: NonNullable<NativeChatTurn["status"]>;
  text: string;
  textTruncated: boolean;
  steps: number | null;
  unresolvedOperations: number | null;
  toolActivity: Readonly<{
    succeeded: number;
    failed: number;
    cancelled: number;
    unresolved: number;
  }> | null;
  checks: readonly (
    | "allowed"
    | "denied"
    | "failed"
    | "cancelled"
    | "uncertain"
    | "invalid_reply"
    | "unavailable"
    | "deferred"
    | "skipped"
  )[];
  tokenUsage?: NativeChatTokenUsage;
  gatewayBilling?: NativeChatGatewayBilling;
  reviewFindingsCollected?: boolean;
  artifacts?: readonly NativeChatImageArtifact[];
  artifactsOmitted?: number;
}>;

/** How the host classified recorded tool work for presentation. */
export type NativeChatActivityKind =
  | "read"
  | "search"
  | "edit"
  | "execute"
  | "generate"
  | "integration"
  | "delegate"
  | "ask"
  | "other";

export type NativeChatActivityOutcome =
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "uncertain";

/** One display action inferred by the host from an exec_command invocation. */
export type NativeChatCommandAction =
  | Readonly<{ kind: "read"; path: string }>
  | Readonly<{ kind: "list_files"; path?: string; piped?: true }>
  | Readonly<{ kind: "search"; query: string; path?: string; piped?: true }>;

/** Captured pixels from one successful tool result, retained by the native host. */
export type NativeChatToolImage = Readonly<{
  /** Main-issued identity for this exact chat, turn, call and result image. */
  previewId: string;
  mimeType: "image/png";
  size: number;
}>;

export const NATIVE_CHAT_GENERATED_IMAGE_MAX_BYTES = 64 * 1024 * 1024;
export const NATIVE_CHAT_GENERATED_VIDEO_MAX_BYTES = 64 * 1024 * 1024;

export type NativeChatGeneratedImageReadResult = Readonly<{
  bytes: ArrayBuffer;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
}>;

export type NativeChatGeneratedVideoReadResult = Readonly<{
  bytes: ArrayBuffer;
  mimeType: "video/mp4";
}>;

/** One recorded tool call, in the order its message requested it. */
export type NativeChatActivity = Readonly<{
  callId: string;
  /** First-publication position within this call's owning turn; never an execution revision. */
  activityOrder?: number;
  /** This host could not recover a retained position for this visible fact. */
  activityOrderIncomplete?: true;
  /** The tool's identifier. */
  title: string;
  kind: NativeChatActivityKind;
  /** The configured integration name, or "provider" for a hosted search. */
  source?: string;
  outcome: NativeChatActivityOutcome;
  /** Ordered display metadata for recognized commands. Omitted on older hosts. */
  commandActions?: readonly NativeChatCommandAction[];
  /** FX operations attributed by Desktop to this exact native tool call. */
  fxOperations?: readonly Readonly<{
    id: string;
    kind: "call" | "workflow";
    capability?: "image.generate" | "image.edit" | "video.generate";
    /** Funding provider captured for this operation, when the receipt records it. */
    provider?: "chatgpt-subscription" | "openrouter" | "vercel";
    /** Chat-owned files are ready. An explicit workspace copy still needs placement. */
    placement?: "pending" | "unavailable";
    /** The validated provider prompt when attributable to this operation. */
    prompt?: string;
    status:
      | "authorized"
      | "accepted"
      | "pending"
      | "recoverable"
      | "uncertain"
      | "ok"
      | "failed"
      | "cancelled"
      | "waiting"
      | "paused";
    outputs?: readonly Readonly<{
      name: string;
      path: string;
      mediaType: string;
      previewId?: string;
    }>[];
  }>[];
  /** The call's arguments for display; long values are shortened. */
  input?: unknown;
  /** The call's result for display, once it has one. */
  output?: Readonly<{
    text: string;
    /** The tool or the display shortened the result. */
    truncated: boolean;
    /** The tool's structured result, when small. */
    structured?: unknown;
    /** Bounded retained image metadata; bytes require the dedicated reader. */
    images?: readonly NativeChatToolImage[];
    /** Main-issued preview identity for the retained image generated by this call. */
    generatedImage?: Readonly<{ previewId: string }>;
    /** Main-issued preview identity for the chat-owned video generated by this call. */
    generatedVideo?: Readonly<{ previewId: string }>;
    /** Additional result images withheld by the bounded display projection. */
    omittedImages?: number;
  }>;
}>;

/** A provider-attributed link. Offsets count Unicode characters in the
 * complete assistant message and the end is exclusive. */
export type NativeChatUrlCitation = Readonly<{
  url: string;
  title?: string;
  startIndex: number;
  endIndex: number;
}>;

export type NativeChatMessage = Readonly<{
  messageId: string;
  /** The accepted input that authored this user message, where known. */
  inputId?: string;
  /** A user-role input from another chat. Its text cannot speak for the person. */
  delivery?: NativeChatDelivery;
  /** First nonempty public publication, compared only within the same turn. */
  activityOrder?: number;
  /** Missing retained order is explicit; clients must not infer it from arrival. */
  activityOrderIncomplete?: true;
  role: "user" | "assistant";
  text: string;
  /** The turn that committed this message. Absent for inherited history. */
  turnId?: string;
  /**
   * The host's final-answer classification for an assistant message. Other
   * assistant messages are commentary that preceded the answer.
   */
  phase?: "answer" | "progress";
  activity?: readonly NativeChatActivity[];
  citations?: readonly NativeChatUrlCitation[];
  /** Files the person attached to this message. Their bytes stay with the host. */
  attachments?: readonly NativeChatMessageAttachment[];
  /** Passive display parts retained with this accepted message. */
  displayParts?: readonly NativeChatDisplayPart[];
  /** This user message carried a live SVG text binding when accepted. */
  svgTextSelection?: true;
  /** This user message carried a live SVG selection binding when accepted. */
  svgSelection?: true;
  /** A host-attributed question reply. The message text is the person's answer. */
  questionReply?: Readonly<{ waitId: string; question: string }>;
  /** The host-attributed replies to one question batch, in prompt order. */
  questionReplies?: readonly NativeChatQuestionReply[];
}>;

/** A file attached to a person's message, named for display. */
export type NativeChatMessageAttachment = Readonly<{
  name: string;
  mimeType?: string;
  /** Verified relative path of project audio or video. Playback reads the current workspace file. */
  workspacePath?: string;
  /** Bytes, when the host recorded the size. */
  size?: number;
  /** A file attached by reference, with the preview the composer showed. */
  preview?: NativeChatAttachmentPreview;
  /**
   * Opaque Main-issued token for the exact retained image; contains no path.
   * Queued tokens require the queued-preview reader and observed input basis.
   */
  previewId?: string;
}>;

/** One native context compaction, identified across live delivery and replay. */
export type NativeChatCompaction = Readonly<{
  id: string;
  status: "running" | "succeeded" | "failed";
  automatic: boolean;
  startedAtMs?: number;
  finishedAtMs?: number;
  /** Position within the owning turn, when the host retained it. */
  activityOrder?: number;
  summary?: string;
}>;

/** Recorded facts about a turn in a transcript page. */
export type NativeChatTurnRecord = Readonly<{
  turnId: string;
  /** Model captured for the foreground turn, when recorded. */
  modelId?: string;
  status: NonNullable<NativeChatTurn["status"]> | null;
  /** UTC milliseconds at which the turn started. */
  startedAtMs: number;
  /** UTC milliseconds at which the turn first settled; absent until then. */
  settledAtMs?: number;
  approvalReviews?: readonly Readonly<{
    decision: "reviewing" | "approved" | "declined" | "needs_human";
    action: string;
    /** Display identity of the originating tool call when present in the turn. */
    toolCallId?: string;
    /** Present only on a policy denial eligible for user-requested reconsideration. */
    reviewId?: string;
    reconsidered?: true;
    userAuthorization?: "unknown" | "low" | "medium" | "high";
    failure?: NativeApprovalReviewFailure;
    riskLevel?: "low" | "medium" | "high" | "critical";
    rationale?: string;
  }>[];
  /** The turn's input started a goal. */
  goalStart?: true;
  /**
   * The tokens the turn's context occupied at its largest model call, as the
   * provider reported them: the whole prompt (instructions, tools, history)
   * plus the reply. Absent when no call reported usage.
   */
  contextTokens?: number;
  /** Captured context capacity for the turn, when known. */
  contextWindowTokens?: number;
  /** Individual compactions in this turn, including their settled outcome. */
  compactions?: readonly NativeChatCompaction[];
  /** Summary carried by an older host or recovered from a historical turn. */
  compaction?: Readonly<{ summary: string; automatic: boolean }>;
}>;

export type NativeChatTranscriptPage = Readonly<{
  view: number;
  messages: readonly NativeChatMessage[];
  /** Turns that contributed messages, in history order. */
  turns?: readonly NativeChatTurnRecord[];
  older: string | null;
  /** Continuation toward newer messages after seeking to an outline entry. */
  newer?: string | null;
}>;

export type NativeChatTranscriptOutlineEntry = Readonly<{
  messageId: string;
  turnId?: string;
  prompt: string;
  answer?: string;
  /** Pass unchanged to the corresponding transcript page reader. */
  anchor: string;
}>;

export type NativeChatTranscriptOutline = Readonly<{
  view: number;
  /** A bounded page of prompt previews in transcript order. */
  entries: readonly NativeChatTranscriptOutlineEntry[];
  /** Opaque cursor for an earlier outline page in this view. */
  older: string | null;
}>;

export type NativeChatRetainedTranscriptPage = NativeChatTranscriptPage &
  Readonly<{
    /** Archive state from the transcript snapshot. Older hosts omit it. */
    archived?: boolean;
  }>;

export type NativeChatAcceptance = Readonly<{
  sessionId: string;
  inputId: string;
  inputPosition: number;
  turnId: string | null;
  disposition:
    | "queued"
    | "claimed"
    | "completed"
    | "superseded"
    | "withdrawn"
    | "checked_out"
    | "transferred";
  replacementInputId?: string;
  /** Original follow-up delivery, independent of the input's current disposition. */
  outcome?:
    | Readonly<{ kind: "steered"; turnId: string }>
    | Readonly<{
        kind: "queued";
        reason?: "target_unavailable" | "attachment_unsupported";
      }>;
}>;

export type NativeChatControl = Readonly<{
  action: "pause" | "stop" | "resume";
  observationId: string;
  requestId: string;
}>;

export type NativeChatQueueItem = Readonly<{
  inputId: string;
  preview: string | null;
  /** Exact captured input is one plain text part. Absent on older hosts. */
  textOnly?: boolean;
  /** Native host can replace this waiting input's text while retaining its other parts. */
  textEditable?: boolean;
  /** Host eligibility at the current queue and turn observation. */
  checkoutable?: boolean;
  steerable?: boolean;
  /** Display metadata only; bytes require a current queued-preview read. */
  attachments?: readonly NativeChatMessageAttachment[];
  displayParts?: readonly NativeChatDisplayPart[];
  goalStart?: NativeChatGoalRequest;
  operatingRegime?: NativeChatOperatingRegime;
  effort?: "ultra";
}>;

/** Read-only display of one input still waiting in the observed queue. */
export type NativeChatQueuedMessage = Readonly<{
  inputId: string;
  text: string;
  /** Exact captured input is one plain text part, independently of display. */
  textOnly?: boolean;
  /** Factual eligibility for the negotiated text-preserving replacement operation. */
  textEditable?: boolean;
  attachments?: readonly NativeChatMessageAttachment[];
  /** Corresponding retained attachment indexes, scoped to the open checkout. */
  attachmentIndexes?: readonly number[];
  displayParts?: readonly NativeChatDisplayPart[];
}>;

export type NativeChatQueuePage = Readonly<{
  items: readonly NativeChatQueueItem[];
  offset: number;
  previousOffset: number | null;
  nextOffset: number | null;
}>;

export type NativeChatQueueAction =
  | { action: "replace"; inputId: string; text: string }
  /** Replace only text, retaining captured resources and settings. Never fall back to replace. */
  | { action: "replaceText"; inputId: string; text: string }
  | { action: "withdraw"; inputId: string }
  | { action: "move"; inputId: string; direction: "up" | "down" }
  /** Place a waiting message at a position in the whole queue (0 is next). */
  | { action: "place"; inputId: string; index: number }
  | { action: "resume" };

export type NativeChatQueueChange = NativeChatQueueAction & {
  observationId: string;
  requestId: string;
};

export type NativeChatQueueReceipt = Readonly<{
  sessionId: string;
  requestId: string;
  sessionRevision: number;
}>;

export type NativeChatQueueActionReceipt = NativeChatQueueReceipt &
  Readonly<
    | { action: "checkout" | "reinsert"; inputId: string; checkoutId: string }
    | { action: "steer"; inputId: string; turnId: string }
  >;

export type NativeChatQueueCheckoutRequest = Readonly<{
  observationId: string;
  inputId: string;
  requestId: string;
}>;

export type NativeChatQueueReinsertRequest = Readonly<{
  checkoutId: string;
  requestId: string;
  /** An empty string clears the text. Omit both fields to restore the original. */
  text?: string;
  /** Replace the full attachment list. Empty removes all attachments. */
  attachments?: readonly (
    | NativeChatAttachmentInput
    | Readonly<{ kind: "keep"; index: number }>
  )[];
}>;

export type NativeChatQueueReinsertResult =
  | Readonly<{ outcome: "reinserted"; receipt: NativeChatQueueReceipt }>
  /** The host confirmed it made no change and the checkout is still open. */
  | Readonly<{ outcome: "refused" }>;

/** Host-owned checkout of an accepted input. The client never supplies its queue position. */
export type NativeChatQueueCheckout = Readonly<{
  /** Atomically removes a still-waiting input. An exact retry replays the receipt. */
  checkout(
    attachmentId: string,
    request: NativeChatQueueCheckoutRequest
  ): Promise<
    Readonly<{ checkoutId: string; message: NativeChatQueuedMessage }>
  >;
  /**
   * Consume the checkout and restore its position among the remaining inputs.
   * An exact retry replays the result even after the checkout was consumed.
   * A rejection can have an unknown outcome; clients must retry the same intent.
   */
  reinsert(
    attachmentId: string,
    request: NativeChatQueueReinsertRequest
  ): Promise<NativeChatQueueReinsertResult>;
  /** Reopen an observed checkout on an authorized attachment to the same chat. */
  read?(
    attachmentId: string,
    checkoutId: string,
    inputId: string
  ): Promise<NativeChatQueuedMessage>;
  /** Observe a committed action, including after reattachment or restart. */
  receipt?(
    attachmentId: string,
    requestId: string
  ): Promise<NativeChatQueueActionReceipt | null>;
  /** Read an opaque preview belonging to this open checkout. */
  readAttachmentPreview?(
    attachmentId: string,
    checkoutId: string,
    previewId: string
  ): Promise<ArrayBuffer>;
}>;

export type NativeChatGoalUsage = Readonly<{
  workTurns: number;
  inferenceSteps: number;
}>;

export type NativeChatGoalRequest = Readonly<{
  objective: string;
  criteria: readonly string[];
  /** Omitted, the host applies the product's default allowance. */
  allowance?: NativeChatGoalUsage;
  automatic: boolean;
  operatingRegime?: NativeChatOperatingRegime;
  effort?: NativeChatEffort;
  selectionRevision?: number;
  namedChildId?: string;
  /** Exact USD mills under a negotiated provider-enforced allocation. */
  maxCostMills?: string;
}>;

export type NativeChatGoalStartInput = NativeChatGoalRequest &
  Readonly<{ messageContext?: NativeChatMessageContext }>;

export type NativeChatGoalStatus =
  | { status: "active" | "complete" | "exhausted" | "cleared" }
  | {
      status: "blocked";
      reason:
        | "needs_input"
        | "capability_unavailable"
        | "no_progress"
        | "unverified_completion"
        | "uncertain_work";
    };

export type NativeChatGoal = Readonly<
  Omit<
    NativeChatGoalRequest,
    "operatingRegime" | "allowance" | "selectionRevision"
  > & {
    goalId: string;
    allowance: NativeChatGoalUsage;
    state: NativeChatGoalStatus;
    paused: boolean;
    progress: string | null;
    continuationPending?: true;
    spent: NativeChatGoalUsage;
    remaining: NativeChatGoalUsage;
    spending?: Readonly<{
      maxCostMills: string;
      perRequestMaxCostMills: string;
      chargedMills: string;
      heldMills: string;
      remainingMills: string;
      unsettledAttempts: number;
    }>;
    review?: Readonly<{
      status: "pending" | "confirmed";
      turnId: string;
      summary: string;
    }>;
    reservation: Readonly<{
      turnId: string;
      inferenceSteps: number;
      reviewInferenceSteps?: number;
      uncertain: boolean;
    }> | null;
  }
>;

export type NativeChatGoalObservation = Readonly<{
  observationId: string | null;
  goal: NativeChatGoal | null;
  goalRevision?: number;
}>;

export type NativeChatGoalAction =
  | "pause"
  | "resume"
  | "clear"
  | "confirm_completion"
  | "reconcile_review";

export type NativeChatGoalObjective = Readonly<{
  description: string;
  criteria: readonly string[];
}>;

export type NativeChatGoalChange = Readonly<
  | { action: NativeChatGoalAction }
  | { action: "revise"; objective: NativeChatGoalObjective }
>;

export type NativeChatGoalControl = Readonly<{
  observationId: string;
  requestId: string;
}> &
  NativeChatGoalChange;

export type NativeChatGoalReceipt = Readonly<{
  sessionId: string;
  requestId: string;
  sessionRevision: number;
  stateRevision: number;
  turnId: string | null;
  journalPosition: number | null;
}>;

export type NativeChatControlReceipt = Readonly<{
  sessionId: string;
  turnId: string;
  requestId: string;
  sessionRevision: number;
  journalPosition: number;
}>;

/** Captured filesystem and environment reach of one command. */
export type NativeChatCommandScope = Readonly<{
  diskRead: boolean;
  resolvedExecutable: string;
  resolvedCwd: string;
  readRoots: readonly string[];
  writeRoots: readonly string[];
  runtimeRoots: readonly string[];
  privateTempWrite: boolean;
  environmentNames: readonly string[];
}>;

export type NativeChatApprovalAction =
  | NativeChatDeliveryAction
  | NativeChatLifecycleApproval
  | Readonly<{
      tool:
        | "read_file"
        | "list_files"
        | "search_text"
        | "write_file"
        | "edit_file";
      relativePath: string;
      query?: string;
    }>
  | Readonly<{
      tool: "exec_command";
      command: string;
      executable: string;
      cwd: string;
      sandboxPermissions?: "use_default";
      process?: "session" | "terminal";
      managedNetwork?: true;
      access: "read" | "read_write";
      network?: Readonly<{ host: string; port: number }>;
      scope?: NativeChatCommandScope;
    }>
  | Readonly<{
      tool: "exec_command";
      command: string;
      executable: string;
      cwd: string;
      sandboxPermissions: "require_escalated";
      justification: string;
      environmentNames: readonly string[];
      scope?: NativeChatCommandScope;
      access?: "read" | "read_write";
      network?: NativeChatEscalatedCommandNetwork;
    }>;

export type NativeChatLifecycleApproval = Readonly<{
  tool: "saved_chat_lifecycle";
  cwd: string;
  threadId: string;
  title: string | null;
  action:
    | { kind: "rename"; title: string }
    | { kind: "archive"; ifIdle: boolean }
    | { kind: "restore" }
    | { kind: "fork" }
    | { kind: "delete"; ownedChildren: number };
}>;

export type NativeChatEscalatedCommandNetwork =
  | Readonly<{ kind: "denied" }>
  | Readonly<{ kind: "managed" }>
  | Readonly<{ kind: "listen"; port: number }>;

export type NativeApprovalReviewFailure =
  | "timed_out"
  | "interrupted"
  | "unavailable"
  | "invalid_reply"
  | "needs_human";

export type NativeChatApproval = Readonly<{
  reviewId: string;
  root: string;
  reviewHandoff?: true;
  reviewFailure?: NativeApprovalReviewFailure;
}> &
  NativeChatApprovalAction;

export type NativeChatApprovalDecision = "approve_once" | "decline";

export type NativeChatQuestionReply = Readonly<{
  waitId: string;
  id: string;
  question: string;
  answer: string;
  skipped?: true;
}>;

export type NativeChatQuestionItem = Readonly<{
  id: string;
  header?: string;
  question: string;
  options: readonly Readonly<{ label: string; description?: string }>[];
}>;

export type NativeChatQuestionPrompt =
  | Readonly<{ question: string; options: readonly string[] }>
  | Readonly<{ questions: readonly NativeChatQuestionItem[] }>;

export type NativeChatQuestion = Readonly<{
  questionId: string;
  reviewId: string;
  style: "answer_dependent" | "nonblocking";
  /** This optional question can be dismissed until its turn finishes. */
  expiresWithTurn?: true;
}> &
  NativeChatQuestionPrompt;

export type NativeChatSingleQuestionAnswer =
  | { kind: "choice"; index: number }
  | { kind: "text"; text: string }
  | { kind: "skipped" };

export type NativeChatQuestionAnswer =
  | NativeChatSingleQuestionAnswer
  | {
      kind: "batch";
      answers: readonly Readonly<{
        id: string;
        answer: NativeChatSingleQuestionAnswer;
      }>[];
    };

export type NativeChatLibrarySelection = Readonly<{
  selectionId: string;
  reviewId: string;
  initialSearchQuery: string;
  references?: true;
}>;

export type NativeChatLibrarySelectionAnswer =
  | Readonly<{ kind: "selected"; id: string; png: Uint8Array }>
  | Readonly<{
      kind: "references";
      references: readonly DesktopLibrary.Reference[];
    }>
  | Readonly<{ kind: "skipped" }>;

export type NativeChatControlResult =
  | { action: "pause" | "stop"; receipt: NativeChatControlReceipt }
  | { action: "resume"; turn: NativeChatTurn };

export type NativeChatTextUpdate = Readonly<{
  kind: "text";
  role: "user" | "assistant";
  messageId: string;
  text: string;
  turnId: string;
  offsetBytes: number;
  replace: boolean;
  citations?: readonly NativeChatUrlCitation[];
  /** The same first-publication coordinate retained by replayed messages. */
  activityOrder?: number;
  activityOrderIncomplete?: true;
}> &
  Pick<
    NativeChatMessage,
    | "inputId"
    | "delivery"
    | "questionReply"
    | "questionReplies"
    | "displayParts"
  >;

export type NativeChatActivityUpdate = Readonly<{
  kind: "activity";
  messageId: string;
  turnId: string;
  activity: NativeChatActivity;
}>;

/**
 * A command the agent started for a chat that kept running in the background.
 * It runs across turns until the agent ends it, the person stops it, the chat
 * is deleted, its window closes, or the app quits.
 */
export type NativeChatBackgroundProcess = Readonly<{
  /** Unique within the chat and never reused. */
  processId: number;
  /** The shell command line as the agent wrote it. */
  command: string;
  /** Absolute working directory. */
  cwd: string;
  /** Started with a pseudo-terminal. */
  terminal: boolean;
  /** Unix epoch milliseconds. */
  startedAt: number;
  state: "running" | "ended";
  /** Set when the process ended with an exit code. */
  exitCode: number | null;
}>;

/** The chat's complete current process list, sent whenever it changes. */
export type NativeChatBackgroundProcessesUpdate = Readonly<{
  kind: "processes";
  processes: readonly NativeChatBackgroundProcess[];
}>;

export type NativeChatCompactionUpdate = Readonly<{
  kind: "compaction";
  turnId: string;
  item: NativeChatCompaction;
}>;

export type NativeChatStreamUpdate =
  | NativeChatTextUpdate
  | NativeChatCompactionUpdate
  | NativeChatActivityUpdate
  | NativeChatBackgroundProcessesUpdate
  | Readonly<{
      kind: "provider-retry";
      turnId: string;
      journalPosition: number;
      providerRetry: NativeChatProviderRetry | null;
    }>
  | Readonly<{ kind: "resync" }>;

export type NativeChatUpdate =
  | NativeChatStreamUpdate
  | Readonly<{
      kind: "closed";
      reason: "delivery_limit" | "session_deleted";
    }>;

export type NativeChatNotificationFocus = Readonly<{
  sessionId: string;
  profileId?: string;
  /** A temporary side session in the frame which opened it. */
  side?: true;
}>;

/** Available for a native chat in the exact scope selected by Main. */
export type NativeChatWindowState = {
  poppedOut: boolean;
  canReturn: boolean;
  /** Private renderer channel for editor inputs during this window handoff. */
  capturedInputChannel?: string;
  draftClosing?: true;
  draftReturned?: { id: string; draftId: string; scope?: string };
};

export type NativeChatDraftCheckpoint = Readonly<{
  document: string | null;
  attachment: string | null;
}>;

export type NativeChatWindowDraft = Readonly<{
  id: string;
  checkpoint: NativeChatDraftCheckpoint;
  scope?: string;
}>;

export type NativeChatReferenceMetadata = Readonly<{
  workspaceId: string;
  sessionId: string;
  title: string | null;
  status?:
    | "archived"
    | "idle"
    | "interrupted"
    | "needsAnswer"
    | "needsApproval"
    | "paused"
    | "running";
}>;

export type DesktopNativeChat = Partial<NativeSubagentClient> & {
  /** This launch cannot provide native chat for an independently opened file. */
  readonly documentUnavailable?: true;
  /** This host also accepts native chat requests from an admitted root deck. */
  readonly deck?: true;
  /** This host also offers native chat for the exact selected nested deck. */
  readonly nestedDeck?: true;
  /** The file window can lend its active slide's live SVG text selection. */
  readonly deckSvgText?: true;
  /** The host accepts active SVG identities and text operations on SVG captures. */
  readonly svgSelectionContext?: true;
  /** The host accepts typed editor selections, including SVGs placed on boards. */
  readonly editorSelectionContext?: true;
  /** This native package offers chat for the exact selected standalone SVG. */
  readonly document?: true;
  /**
   * Starts the admitted workspace when requested. Setup failures are fixed
   * readiness values. Treat an unrecognized value as unavailable.
   */
  status(start?: boolean): Promise<NativeChatReadiness>;
  /** Open this workspace on its preferred connection. Main coordinates startup and fallback. */
  startWorkspaceChat?(
    preferred?: NativeChatProfileSelection
  ): Promise<NativeChatStartupResult>;
  /** Take the latest notification click for this workbench once, if still current. */
  takeNotificationFocus(): Promise<NativeChatNotificationFocus | null>;
  list(cursor?: string | null): Promise<NativeChatPage>;
  profiles?(): Promise<NativeChatProfileCatalog | null>;
  /** Discover selectable skills before starting a chat or connecting a model. */
  skills?(workspaceId?: string): Promise<readonly NativeChatSkill[]>;
  /**
   * On the Welcome screen only: the connections a new chat can choose before a
   * workspace opens. An optional prior unsent choice can be checked for a
   * verified renewal. Listing starts nothing.
   */
  welcomeProfiles?(priorChoice?: {
    profileId: string;
    modelId: string;
  }): Promise<NativeChatProfileCatalog | null>;
  /** On Welcome only: inspect a new chat's selected route without opening it. */
  welcomeTurnCapabilities?(
    workspaceId: string,
    profileId: string | null
  ): Promise<NativeWelcomeTurnCapabilities | null>;
  /** The review survives same-document Welcome navigation changing only the preset. */
  readonly welcomeFullAccessAcrossPresets?: true;
  /** Reserve automatic review for a new project chat on Welcome. */
  prepareWelcomeAutomaticReview?(
    workspaceId: string
  ): Promise<NativeChatPermissionReview>;
  /** Review Full access for one reserved new chat on Welcome. */
  prepareWelcomeFullAccess?(
    workspaceId: string
  ): Promise<NativeChatPermissionReview>;
  /** Confirm or revoke the reservation in this frame without creating a chat. */
  answerWelcomeFullAccess?(reviewId: string, confirmed: boolean): Promise<void>;
  /** Consume one confirmed reservation. Create the chat without sending input. */
  startWelcomeFullAccess?(
    reviewId: string,
    request: Readonly<{
      workspaceId: string;
      profileId: string | null;
      effort?: NativeChatEffort;
      speed?: NativeChatSpeed;
    }>
  ): Promise<Readonly<{ sessionId: string; profileId: string | null }>>;
  /** Inspect reviewed definitions and retained results without running handlers. */
  inspectHooks?(attachmentId?: string): Promise<NativeHookInspection>;
  /** Main owns file selection and the explicit review of executable authority. */
  importHook?(): Promise<NativeHookInspection | null>;
  removeHook?(id: string, revision: string): Promise<NativeHookInspection>;
  selectProfile?(selection: NativeChatProfileSelection): Promise<void>;
  /** This native build can select a bounded automatic reviewer for workspace chat. */
  acceptsAutomaticApprovalReview?(): Promise<boolean>;
  /** New project drafts start with automatic review when the live host supports it. */
  readonly defaultsToAutomaticReview?: true;
  /** Whether this workspace supports native permission selection. */
  acceptsPermissionMode?(): Promise<boolean>;
  permissionMode?(attachmentId: string): Promise<NativeChatPermissionState>;
  /** Main issues a short-lived intent bound to this exact chat and revision. */
  reviewPermissionMode?(
    attachmentId: string,
    expectedRevision: number,
    requestId: string
  ): Promise<NativeChatPermissionReview>;
  /** The owned app confirmation answers Main's exact intent. Null means cancel. */
  setPermissionMode?(
    attachmentId: string,
    expectedRevision: number,
    requestId: string,
    mode: NativeChatPermissionMode,
    review?: Readonly<{ reviewId: string; confirmed: boolean }>
  ): Promise<NativeChatPermissionState | null>;
  turnCapabilities?(
    target: NativeChatSelectionTarget
  ): Promise<NativeChatTurnCapabilities>;
  selection?(
    target: NativeChatSelectionTarget
  ): Promise<NativeChatSelectionState>;
  /**
   * Explicitly save a complete resulting choice and the new-chat default.
   * Main resolves the profile's model; a stale revision or invalid choice rejects.
   * Retrying the same operation id and arguments preserves the original result;
   * reusing that id for different arguments rejects.
   */
  updateSelection?(
    target: NativeChatSelectionTarget,
    expectedRevision: number,
    operationId: string,
    choice: Readonly<{
      profileId: string | null;
      effort: NativeChatEffort;
      speed?: NativeChatSpeed;
    }>
  ): Promise<NativeChatSelectionState>;
  observeCatalog?(onChanged: () => void): Promise<(() => void) | null>;
  /** Whether the current Desktop page can update a catalog row's read state. */
  canSetReadState?(): boolean;
  setReadState?(sessionId: string, change: NativeChatReadChange): Promise<void>;
  listArchived?(cursor?: string | null): Promise<NativeChatPage>;
  catalogEntry?(attachmentId: string): Promise<NativeChatCatalogEntry>;
  renameSavedChat?(
    sessionId: string,
    change?: Readonly<{ title: string | null; revision: number }>
  ): Promise<NativeChatCatalogEntry>;
  organize?(
    attachmentId: string,
    change: NativeChatCatalogChange
  ): Promise<
    NativeChatCatalogEntry &
      NativeChatLifecycleOutcome &
      Readonly<{ archiveUndo?: string }>
  >;
  /** Restores a recently archived chat from this workspace without opening it. */
  undoArchive?(receipt: string): Promise<NativeChatLifecycleOutcome | void>;
  deleteSavedChat?(
    attachmentId: string,
    observationId: string,
    catalogRevision: number
  ): Promise<boolean>;
  create(): Promise<NativeChatAttachment>;
  /** Reopening the same draft reuses its durable destination and first input. */
  createFromDraft?(
    draftId: string,
    manualApproval?: true
  ): Promise<NativeChatDraftAttachment>;
  commands?(attachmentId: string): Promise<readonly NativeChatCommand[]>;
  runCommand?(
    attachmentId: string,
    command: NativeChatCommand,
    requestId: string
  ): Promise<NativeChatCommandResult>;
  /** Acknowledge manual compaction at admission. The turn owns its outcome. */
  startCompaction?(
    attachmentId: string,
    requestId: string
  ): Promise<NativeChatCompactionAdmission>;
  prepareRevision?(
    attachmentId: string,
    observationId: string,
    messageId: string
  ): Promise<NativeChatRevisionTarget>;
  revise?(
    attachmentId: string,
    input: NativeChatRevisionInput
  ): Promise<NativeChatRevisionReceipt>;
  load(sessionId: string): Promise<NativeChatAttachment>;
  /** Read metadata of an accessible saved chat without attaching or changing focus. */
  resolveChatReference?(
    reference: NativeChatReference
  ): Promise<NativeChatReferenceMetadata | null>;
  /** On explicit navigation, recheck the exact saved chat. Failure preserves focus. */
  openChatReference?(reference: NativeChatReference): Promise<boolean>;
  /** Open a saved workspace chat from its current top-level attachment. */
  openWindow?(attachmentId: string): Promise<void>;
  openDraftWindow?(
    draftId: string,
    checkpoint: NativeChatDraftCheckpoint
  ): Promise<void>;
  draftWindowStatus?(status: "ready" | "returned" | "refused"): Promise<void>;
  getWindowState?(): Promise<NativeChatWindowState>;
  onWindowStateChange?(
    listener: (state: NativeChatWindowState) => void
  ): () => void;
  returnToMainWindow?(): Promise<void>;
  /**
   * Open a new side chat of an attached chat. A chat can have several side
   * chats open; each is attached to this frame only.
   */
  openSideChat?(attachmentId: string): Promise<NativeChatSideAttachment>;
  /** Discard a side chat by its own attachment. */
  closeSideChat?(sideAttachmentId: string): Promise<void>;
  detach(attachmentId: string): Promise<void>;
  publishEditorSurfaces?(
    attachmentId: string,
    snapshot: NativeEditorSurfaceSnapshot,
    presentationRevision?: number
  ): Promise<void>;
  onEditorSurfaceOpen?(
    attachmentId: string,
    open: (request: NativeEditorSurfaceOpen, isCurrent: () => boolean) => void
  ): () => void;
  onEditorSvgText?(
    attachmentId: string,
    invoke: (request: NativeEditorSvgText.Request) => NativeEditorSvgText.Result
  ): () => void;
  onEditorSvgSelection?(
    attachmentId: string,
    invoke: (
      request: NativeEditorSelection.Request
    ) => NativeEditorSelection.Result
  ): () => void;
  /** Freeze the current workbench observation. Only its opaque ID leaves Main. */
  captureEditorContext?(): Promise<string | null>;
  submit(
    attachmentId: string,
    inputId: string,
    text: string
  ): Promise<NativeChatAcceptance>;
  enqueue?(
    attachmentId: string,
    inputId: string,
    text: string
  ): Promise<NativeChatAcceptance>;
  submitInRegime?(
    action: "submit" | "enqueue",
    attachmentId: string,
    inputId: string,
    text: string,
    operatingRegime: NativeChatOperatingRegime,
    effort?: NativeChatEffort,
    editorSvgTargetId?: string,
    selectionRevision?: number,
    editorContextId?: string,
    editorToolContext?: string | NativeEditorSelection.Capture,
    webSearch?: true,
    skills?: readonly NativeChatSkillReference[]
  ): Promise<NativeChatAcceptance>;
  submitMessage?(
    attachmentId: string,
    input: NativeChatMessageInput
  ): Promise<NativeChatAcceptance>;
  acceptsEffort?(): Promise<boolean>;
  acceptsGoalEffort?(): Promise<boolean>;
  /** Whether this chat host lists and stops background processes. */
  acceptsBackgroundProcesses?(): Promise<boolean>;
  /** Running processes first, then ended ones not yet collected. */
  backgroundProcesses?(
    attachmentId: string
  ): Promise<readonly NativeChatBackgroundProcess[]>;
  /** Stops the named processes, or every process of the chat when omitted. */
  stopBackgroundProcesses?(
    attachmentId: string,
    processIds?: readonly number[]
  ): Promise<readonly number[]>;
  /** Uses the composer's selected model or the attached side chat's inherited model. */
  acceptsPng?(attachmentId?: string): Promise<boolean>;
  acceptsLibrarySelection?(): Promise<boolean>;
  acceptsLibraryReferences?(): Promise<boolean>;
  submitWithLibrarySelection?(
    attachmentId: string,
    inputId: string,
    text: string,
    operatingRegime?: NativeChatOperatingRegime,
    effort?: NativeChatEffort,
    selectionRevision?: number,
    editorContextId?: string,
    webSearch?: true,
    skills?: readonly NativeChatSkillReference[]
  ): Promise<NativeChatAcceptance>;
  acceptsFile?(): Promise<boolean>;
  submitImage?(
    attachmentId: string,
    input: NativeChatImageInput
  ): Promise<NativeChatAcceptance>;
  /**
   * Whether the selected model and host accept selected raster image Files.
   * False for text-only models; independent of legacy bounded inline PNG intake.
   */
  acceptsSelectedImage?(attachmentId?: string): Promise<boolean>;
  submitSelectedImage?(
    attachmentId: string,
    input: NativeChatSelectedImageInput
  ): Promise<NativeChatAcceptance>;
  submitFile?(
    attachmentId: string,
    input: NativeChatFileInput
  ): Promise<NativeChatAcceptance>;
  /** Whether this chat takes files by reference. */
  acceptsFileReference?(): Promise<boolean>;
  /** Native Desktop supports folder references, under the same tool permissions. */
  acceptsDirectoryReference?(): Promise<boolean>;
  /** Whether this File names a resource on disk that can be attached by reference. */
  canReferenceFile?(file: File): boolean;
  submitFileReference?(
    attachmentId: string,
    input: NativeChatFileReferenceInput
  ): Promise<NativeChatAcceptance>;
  /** The current host offers ordered attachment batches. */
  acceptsAttachments?(): Promise<boolean>;
  submitAttachments?(
    attachmentId: string,
    input: NativeChatAttachmentsInput
  ): Promise<NativeChatAcceptance>;
  /** Deliver once to the offered turn or queue independently. Recover via inputReceipt. */
  steerFollowUp?(
    attachmentId: string,
    input: NativeChatFollowUpInput
  ): Promise<NativeChatAcceptance>;
  inputReceipt(
    attachmentId: string,
    inputId: string
  ): Promise<NativeChatAcceptance>;
  observe(attachmentId: string): Promise<NativeChatObservation>;
  /** Whether this attached chat is actually on screen for notification gating. */
  setPresented?(attachmentId: string, visible: boolean): Promise<void>;
  /** One optional suggestion for the observed reply. Accepting it only edits a draft. */
  predictPrompt?(
    attachmentId: string,
    observationId: string
  ): Promise<string | null>;
  turnSummary?(
    attachmentId: string,
    observationId: string,
    refreshGatewayAttempt?: NativeChatGatewayAttemptRef,
    childBillingAfter?: NativeChatGatewayChildRef
  ): Promise<NativeChatTurnSummary>;
  readArtifact?(
    attachmentId: string,
    observationId: string,
    artifactId: string
  ): Promise<ArrayBuffer>;
  /** Read a recorded input image for display. Grants no model or filesystem access. */
  readAttachmentPreview?(
    attachmentId: string,
    previewId: string
  ): Promise<ArrayBuffer>;
  /** Read captured tool-result pixels. Accepts no source path or attachment-image token. */
  readToolImage?(attachmentId: string, previewId: string): Promise<ArrayBuffer>;
  /** Read the retained image from this chat's successful generation call. */
  readGeneratedImage?(
    attachmentId: string,
    previewId: string
  ): Promise<NativeChatGeneratedImageReadResult>;
  /** Collect this call's original result under its captured funding. */
  collectFxResult?(
    attachmentId: string,
    turnId: string,
    callId: string,
    operationId: string
  ): Promise<NonNullable<NativeChatActivity["fxOperations"]>[number]>;
  /** Open the workflow viewer or reveal a named, verified chat output in the file manager. */
  openFxResult?(
    attachmentId: string,
    turnId: string,
    callId: string,
    operationId: string,
    outputName?: string
  ): Promise<void>;
  /** Read the retained video from this chat's successful generation call. */
  readGeneratedVideo?(
    attachmentId: string,
    previewId: string
  ): Promise<NativeChatGeneratedVideoReadResult>;
  saveArtifact?(
    attachmentId: string,
    observationId: string,
    artifactId: string
  ): Promise<NativeChatArtifactSaveResult>;
  queue?(
    attachmentId: string,
    observationId: string,
    offset: number
  ): Promise<NativeChatQueuePage>;
  /**
   * Whether the native host supports replaceText. Check this optional method
   * and the input's textEditable fact; neither attachment metadata nor
   * textOnly grants text-preserving replacement authority.
   */
  acceptsQueuedTextReplacement?(): Promise<boolean>;
  queuedText?(
    attachmentId: string,
    observationId: string,
    inputId: string
  ): Promise<string>;
  /**
   * Inspect full queued text and attachment metadata without granting edit or
   * steering authority. Older hosts omit this method. Stale observations and
   * inputs that are no longer queued reject.
   */
  queuedMessage?(
    attachmentId: string,
    observationId: string,
    inputId: string
  ): Promise<NativeChatQueuedMessage>;
  /** Read one opaque preview from this exact observed queued input. */
  readQueuedAttachmentPreview?(
    attachmentId: string,
    observationId: string,
    inputId: string,
    previewId: string
  ): Promise<ArrayBuffer>;
  editQueue?(
    attachmentId: string,
    change: NativeChatQueueChange
  ): Promise<NativeChatQueueReceipt>;
  /** Offered only when the host can recover an unsettled checkout and replay its receipts. */
  queueCheckout?: NativeChatQueueCheckout;
  /** Transfer a queued input into the turn from the supplied observation. */
  steerQueued?(
    attachmentId: string,
    request: NativeChatQueueCheckoutRequest
  ): Promise<NativeChatQueueActionReceipt>;
  goal?(
    attachmentId: string,
    observationId: string
  ): Promise<NativeChatGoalObservation>;
  startGoal?(
    attachmentId: string,
    inputId: string,
    request: NativeChatGoalStartInput
  ): Promise<NativeChatAcceptance>;
  controlGoal?(
    attachmentId: string,
    change: NativeChatGoalControl
  ): Promise<NativeChatGoalReceipt>;
  /**
   * Declare only the action scopes the renderer can show in full. Main must
   * withhold chat delivery review tokens unless acceptsChatDelivery is true.
   */
  approvals?(
    attachmentId: string,
    observationId: string,
    acceptsCommandRetries?: true,
    acceptsManagedOutbound?: true,
    acceptsCommandSessions?: true,
    acceptsChatDelivery?: true,
    acceptsChatLifecycle?: true
  ): Promise<readonly NativeChatApproval[]>;
  reconsiderDenial?(
    attachmentId: string,
    turnId: string,
    reviewId: string
  ): Promise<void>;
  answerApproval?(
    attachmentId: string,
    reviewId: string,
    decision: NativeChatApprovalDecision
  ): Promise<NativeChatControlReceipt>;
  questions?(
    attachmentId: string,
    observationId: string
  ): Promise<readonly NativeChatQuestion[]>;
  answerQuestion?(
    attachmentId: string,
    reviewId: string,
    answer: NativeChatQuestionAnswer
  ): Promise<NativeChatControlReceipt>;
  librarySelections?(
    attachmentId: string,
    observationId: string
  ): Promise<readonly NativeChatLibrarySelection[]>;
  answerLibrarySelection?(
    attachmentId: string,
    reviewId: string,
    answer: NativeChatLibrarySelectionAnswer
  ): Promise<NativeChatControlReceipt>;
  transcript(attachmentId: string): Promise<readonly NativeChatMessage[]>;
  /** Read previews without replaying messages. Null when unsupported. */
  transcriptOutline?(
    attachmentId: string,
    before?: string
  ): Promise<NativeChatTranscriptOutline | null>;
  /** Read saved previews without attaching an agent or acknowledging replies. */
  retainedTranscriptOutline?(
    sessionId: string,
    before?: string
  ): Promise<NativeChatTranscriptOutline | null>;
  transcriptPage?(
    attachmentId: string,
    before?: string
  ): Promise<NativeChatTranscriptPage>;
  /** Read a saved display page in the current workspace, without attaching an agent. */
  retainedTranscriptPage?(
    sessionId: string,
    before?: string
  ): Promise<NativeChatRetainedTranscriptPage | null>;
  control(
    attachmentId: string,
    control: NativeChatControl
  ): Promise<NativeChatControlResult>;
  subscribe(
    attachmentId: string,
    update: (update: NativeChatUpdate) => void,
    /** Pass true when this attachment can render and settle a question batch. */
    acceptsQuestionBatches?: true,
    /** Pass true to receive live per-item compaction updates. */
    acceptsCompactionItems?: true
  ): Promise<string>;
  unsubscribe(subscriptionId: string): Promise<void>;
};
