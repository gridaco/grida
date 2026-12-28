import type {
  DesktopVoice,
  NativeChatMessageContext,
  NativeChatReadState,
  NativeChatWindowState,
} from "@grida/desktop-bridge";
import type { TranscriptActivity } from "./transcript-activity";
import type { QuestionSpec } from "./chat-question";
import type { AccountQuota } from "./account-quota";

/** Isolated development workspace chat. Only Main can select a directory or launch a CLI. */
export type AcpAgent = "codex" | "claude";
export type AcpTool = TranscriptActivity.Tool;
/** A live survey. Its transport schema and response mapping stay in main. */
export type AcpQuestion = {
  id: string;
  owner?: { id: string; name: string };
  questions: QuestionSpec[];
};

export type AcpPermission = {
  id: string;
  title: string;
  description?: string;
  options: { id: string; label: string; kind: string }[];
};
export type AcpModels = {
  selected: string;
  /** Display alias only. The peer's selected value still owns the session. */
  resolvedDefaultId?: string;
  options: { id: string; name: string; description?: string }[];
};

/** Settings shared by live sessions and Home. Only advertised options are selectable. */
export namespace AcpSettings {
  /** Apply the model before its dependent settings, then recheck access last. */
  export const keys = [
    "model",
    "effort",
    "speed",
    "ultracode",
    "plan",
    "mode",
  ] as const;
  export type Key = (typeof keys)[number];
  export function field(key: Key) {
    return key === "model" ? "models" : key;
  }
  export type Snapshot = Partial<Record<ReturnType<typeof field>, AcpModels>>;

  /** Only the selected options travel with a waiting message. No agent
   * catalog or permission confirmation is persisted. */
  export type Selection = Partial<Record<Key, AcpModels["options"][number]>> & {
    beforePlan?: "auto" | "acceptEdits";
    /** Inherited controls may disappear when the agent switches models. */
    inherited?: ("effort" | "speed" | "ultracode")[];
  };

  /** Home transports these controls as booleans, the session uses option IDs. */
  export const toggles = {
    plan: { agent: "codex", on: "plan", off: "default" },
    ultracode: { agent: "claude", on: "on", off: "off" },
  } as const satisfies Partial<
    Record<Key, { agent: AcpAgent; on: string; off: string }>
  >;
  export function isToggle(key: Key): key is keyof typeof toggles {
    return Object.hasOwn(toggles, key);
  }

  export type Action =
    | { type: Exclude<Key, "mode">; chatId: string; id: string }
    | {
        type: "mode";
        chatId: string;
        agent: AcpAgent;
        id: string;
        confirmed?: boolean;
        profile?: { name: string; description?: string };
      };
  export function isAction(action: AcpAction): action is Action {
    return keys.some((key) => key === action.type);
  }
}

export type AcpMessage = TranscriptActivity.Record & {
  id: string;
  role: "user" | "assistant";
  tools: AcpTool[];
  selectionLabel?: string;
  /** Locally retained refusal that never entered the agent’s history. */
  notInserted?: true;
  /** Passive editor context, separate from the visible note. No image bytes. */
  messageContext?: NativeChatMessageContext;
  guidance?: string;
  frameDigest?: string;
  createdAtMs?: number;
  completedAtMs?: number;
  stopped?: boolean;
  failure?: string;
};

/** Replacing text cannot reproduce a captured selection or frame. */
export function canReviseAcpMessage(message: AcpMessage | undefined) {
  return (
    message?.role === "user" &&
    !message.notInserted &&
    message.messageContext === undefined &&
    message.selectionLabel === undefined
  );
}

export const ACP_QUEUE_LIMIT = 20;
export type AcpQueue = {
  revision: string;
  items: { id: string; text: string; plan?: boolean; commentLabel?: string }[];
  held: boolean;
  editing?: { id: string; text: string; checkoutId?: string };
  steeringId?: string;
};
export type AcpQueueChange =
  | { type: "remove" | "edit"; id: string }
  | { type: "cancel"; id: string; checkoutId?: string }
  | { type: "move"; id: string; position: number }
  | { type: "apply" | "write"; id: string; text: string; checkoutId?: string }
  | { type: "resume" }
  | { type: "steer"; id: string; turnId: string };

export type AcpView = AcpSettings.Snapshot & {
  readState?: NativeChatReadState;
  /** The observed prompt is the only eligible target for a correction. */
  turnId?: string;
  canSteer?: boolean;
  /** A newly requested plan must start its own turn. */
  queueOnly?: boolean;
  followUp?: "queue" | "steer";
  queue?: AcpQueue;
  queueNotice?: string;
  workspace: string;
  film?: { projectId: string; channel: string };
  agents: { agent: AcpAgent; available: boolean; reason?: string }[];
  chats: {
    id: string;
    agent: AcpAgent;
    title: string;
    updatedAtMs?: number;
    draftOnly?: boolean;
    archived?: boolean;
    unread?: boolean;
    running?: boolean;
    inputNeeded?: boolean;
    uncertain?: boolean;
  }[];
  chatId: string;
  agent: AcpAgent;
  draft: string;
  /** Identifies a restored prompt so in-flight keystrokes cannot replace it. */
  restoredDraftId?: string;
  /** Unsubmitted text stays outside peer history and the accepted-turn lifecycle. */
  outgoing?: { id: string; text: string; status: "sending" | "failed" }[];
  messages: AcpMessage[];
  status: "idle" | "connecting" | "running" | "stopping" | "uncertain";
  error?: string;
  integrationNotice?: string;
  selectionLabel?: string;
  permissions: AcpPermission[];
  questions?: AcpQuestion[];
  suggestions?: string[];
  /** Claude session preference to restore when explicitly leaving Plan. */
  beforePlan?: "auto" | "acceptEdits";
  preparing?: boolean;
  loadingModels?: boolean;
  canFork?: boolean;
  forkBefore?: string[];
  /** User messages the agent can replace in this same session. */
  reviseBefore?: string[];
  parentChatId?: string;
  commands?: { name: string; description: string; hint?: string }[];
  usage?: { used: number; size: number };
  quota?: AccountQuota;
};
export type AcpAction =
  | {
      type: "enqueue";
      chatId: string;
      turnId: string;
      text: string;
      delivery: "queue" | "steer";
    }
  | { type: "queue"; chatId: string; revision: string; change: AcpQueueChange }
  | { type: "openFile"; chatId: string; path: string }
  | {
      type: "capturedInput";
      chatId: string;
      turnId?: string;
      agent: AcpAgent;
      projectId: string;
      requestId: string;
      text: string;
      messageContext: NativeChatMessageContext;
      frame?: Uint8Array;
    }
  | { type: "new" | "select"; agent: AcpAgent }
  | { type: "open"; id: string }
  | {
      type: "acknowledge";
      chatId: string;
      replyId: string | null;
      revision: number;
    }
  | {
      type: "fork";
      chatId: string;
      messageId?: string;
      command?: boolean;
    }
  | { type: "revise"; chatId: string; messageId: string; text: string }
  | { type: "clearSelection"; chatId: string }
  | { type: "prepare"; chatId: string }
  | AcpSettings.Action
  | { type: "rename"; id: string; title: string }
  | { type: "archive" | "restore" | "unread" | "delete"; id: string }
  | { type: "outgoing"; chatId: string; id: string; change: "edit" | "dismiss" }
  | { type: "draft"; text: string; chatId: string; restoredDraftId?: string }
  | { type: "send"; text: string; chatId: string }
  | { type: "answerQuestion"; chatId: string; id: string; answers: string[][] }
  | { type: "answer"; chatId: string; id: string; option: string }
  | { type: "stop"; chatId: string }
  | { type: "refresh"; installationsOnly?: boolean };
/** Metadata only. Listing the other chats must never launch a CLI or load a session. */
export type AcpIndex = Pick<
  AcpView,
  "chatId" | "agent" | "agents" | "chats"
> & {
  grida: boolean;
  gridaStarting?: boolean;
  /** One Main-resolved notification click. No prompts or connection details. */
  focus?: ChatDestination & { token: string; detached: boolean };
};
/** GRIDA-SEC-004 — classify only known IDs for the agent that advertised them. */
export namespace AcpAccessMode {
  const standard: Record<AcpAgent, readonly string[]> = {
    claude: ["default", "auto", "acceptEdits", "plan"],
    codex: ["workspace-write", "agent", "read-only"],
  };

  export function kind(agent: AcpAgent, id: string) {
    if (standard[agent].includes(id)) return "standard";
    if (id === (agent === "claude" ? "bypassPermissions" : "agent-full-access"))
      return "full_access";
    if (agent === "codex" && /^permission-profile:[^:\s].*$/u.test(id))
      return "profile";
  }

  /** Custom profiles still require review in the open workspace. */
  export function home(agent: AcpAgent, id: string, confirmed?: boolean) {
    const mode = kind(agent, id);
    return mode === "full_access"
      ? confirmed === true
      : mode === "standard" && !confirmed;
  }
}
export type AcpHomeChoices = {
  [K in AcpSettings.Key]?: K extends "mode"
    ? string | { id: string; confirmed: true }
    : K extends keyof typeof AcpSettings.toggles
      ? boolean
      : string;
};
export type AcpHomePreview = AcpSettings.Snapshot & Pick<AcpView, "quota">;
export type ChatAgent = "grida" | AcpAgent;
export type AgentPreferenceSnapshot = {
  agent: ChatAgent;
  agents: readonly { agent: ChatAgent; available: boolean; reason?: string }[];
};
export type AgentPreferencesBridge = {
  get(): Promise<AgentPreferenceSnapshot>;
  set?(agent: ChatAgent): Promise<void>;
  onChange(callback: () => void): () => void;
  open(): Promise<void>;
};

export type AcpHomeBridge = {
  preferGrida(workspaceId: string): Promise<void>;
  pickFiles(workspaceId: string): Promise<string[]>;
  preview(workspaceId: string, agent: AcpAgent): Promise<AcpHomePreview>;
  start(
    workspaceId: string,
    agent: AcpAgent,
    text: string,
    choices?: AcpHomeChoices
  ): Promise<void>;
};
export type AcpHandoff =
  | { type: "grida"; chatId: string }
  | { type: "open"; id: string }
  | { type: "draft"; agent: AcpAgent };
export type GridaChatSummary = {
  id: string;
  title: string;
  updatedAtMs?: number;
  unread?: boolean;
  running?: boolean;
  inputNeeded?: boolean;
};
/** Navigation never transports a prompt, attachment, credential or grant. */
export type ChatDestination = {
  agent: "grida" | AcpAgent;
  id: string | null;
  from?: string;
  archived?: boolean;
};
export type ChatNavigation = {
  index(): Promise<AcpIndex>;
  onIndexChange?(listener: () => void): () => void;
  listGrida(archived?: boolean): Promise<GridaChatSummary[]>;
  choose(target: ChatDestination): Promise<void>;
};
export type AcpBridge = {
  /** Only the workspace can transfer ownership or create a chat window. */
  window?:
    | {
        role: "workspace";
        index?(): Promise<AcpIndex>;
        onIndexChange?(listener: () => void): () => void;
        listGrida?(archived?: boolean): Promise<GridaChatSummary[]>;
        onChoose?(fn: (target: ChatDestination) => void): () => void;
        handoff?(target: AcpHandoff): Promise<AcpIndex>;
        popOut(chatId: string): Promise<void>;
        getWindowState(): Promise<NativeChatWindowState>;
        onWindowStateChange(
          fn: (value: NativeChatWindowState) => void
        ): () => void;
      }
    | {
        role: "chat";
        navigation?: ChatNavigation;
        returnToMainWindow(): Promise<void>;
        voice?: Pick<
          DesktopVoice,
          "getSettings" | "subscribe" | "transcribe" | "cancel"
        > & {
          openSettings(): Promise<void>;
        };
      };
  /** Main copies the active workspace root without disclosing it to the renderer. */
  copyWorkingDirectory?(chatId: string): Promise<void>;
  /** Selected project paths only. Cancelling returns an empty list. */
  pickFiles?(chatId: string): Promise<string[]>;
  /** Up to eight workspace-relative names. Never returns file contents. */
  searchPaths?(
    chatId: string,
    query: string
  ): Promise<import("@grida/desktop-bridge").WorkspacePathMatch[]>;
  readImage?(chatId: string, digest: string): Promise<Uint8Array>;
  read(): Promise<AcpView>;
  subscribe(fn: (view: AcpView) => void): () => void;
  dispatch(action: AcpAction): Promise<void>;
};
