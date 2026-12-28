"use client";
import { EmptyChatAgent } from "./empty-chat-agent";
import { useChatAgents, usePreferredDraft } from "./chat-agents";

import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  DesktopNativeChat,
  NativeChatMessage,
  NativeChatProfileSelection,
  NativeChatReadiness,
} from "@grida/desktop-bridge";
import { Button } from "@app/ui/components/button";
import { Spinner } from "@app/ui/components/spinner";
import type { NativeComposerPrediction } from "@/lib/agent-chat/native-composer-prediction";
import { GoalIcon, ImagesIcon, XIcon } from "lucide-react";
import {
  ChatComposerSkeleton,
  ChatPaneLayout,
  ChatPrompts,
  ChatSurface,
  ChatTranscript,
} from "./chat-layout";
import {
  AgentPromptCard,
  ChatMessageView,
  ChatResponseCards,
  CompactionNotice,
  CompactionProgress,
  PendingTurnIndicator,
  QuestionPrompt,
  workspace_links,
} from "@/kits/agent-chat";
import {
  NativeChatController,
  type NativeChatEditorSurfaces,
  type NativeChatView,
  type NativeChatInitialComposer,
  type NativeChatFirstInput,
} from "@/lib/agent-chat/native-chat-controller";
import {
  getDesktopBridge,
  useDesktopBridge,
  workspaces as bridgeWorkspaces,
} from "@/lib/desktop/bridge";
import { BrowserOpen } from "@/lib/desktop/browser-open-context";
import { PanelIsPresented } from "./workbench-panel-content";
import { subscribeToNativeNotificationFocus } from "@/lib/desktop/agent-focus-session";
import type { ComposerTransfer } from "@/kits/composer/composer-transfer";
import type {
  ConnectionRecovery,
  LibraryRequestSource,
} from "./native-chat-composer";
import { AgentApprovalPrompt } from "../shared/agent-approval";
import type { AgentComposerDraft } from "../shared/agent-composer-input";
import { AgentPermissionConfirmation } from "../shared/agent-permission-confirmation";
import { useDeferredModule } from "../shared/use-deferred-module";
import { OutgoingMessage, OutgoingMessageStatus } from "./outgoing-message";
import type { WorkspaceArtifact } from "@/lib/desktop/workspace-artifact";
import { SkillMentions } from "@/lib/agent-chat/skill-mentions";
import { ComposerDrafts } from "@/lib/agent-chat/composer-drafts";
import {
  SideChatPlacement,
  type SideChatPresentation,
} from "./side-chat-placement";
import { NativeTurnArtifacts } from "./native-turn-summary";
import { NativeEarlierMessages } from "./native-earlier-messages";
import {
  NativeConversationNavigator,
  NativeNewerMessages,
} from "./native-conversation-navigator";
import { NativeChatFind } from "./native-chat-find";
import { DeferredTranscript } from "./deferred-transcript";
import { bindChatFindShortcut } from "./native-chat-find-shortcuts";
import { NativeDisplayedReply } from "./native-displayed-reply";
import { NativeTurnActivity } from "./native-turn-activity";
import { ChatReference, NativeMessageSender } from "./native-chat-reference";
import { NativeCreatedChatCard } from "./native-created-chat-card";
import { turn_activity } from "@/lib/agent-chat/turn-activity";
import { native_message_parts } from "@/lib/agent-chat/native-message-parts";
import { ResponseCards } from "@/lib/agent-chat/response-cards";
import { NativeMessageRevision } from "./native-message-revision";
import { SubagentPlacement } from "./subagent-placement";
import type { NativeBackgroundProcessController } from "@/lib/agent-chat/native-background-process-controller";

import { NativeChatHeader } from "./native-chat-controls";
import { attachedChatActivity } from "@/lib/agent-chat/native-chat-activity";
import { ChatActivityIndicators } from "./chat-activity-indicators";
import layout from "./native-chat-layout.module.css";
import { ChatControllerDemand } from "./chat-controller-demand";
import { useNativeChatWindowState } from "./use-native-chat-window-state";
import { WorkspaceComposerDrop } from "./workspace-composer-drop";
import type { NativeChatWindowDraft } from "@grida/desktop-bridge";
import { toast } from "sonner";

const MAX_DRAFT_BYTES = 512 * 1024;
const readNoActivity = () => null;
const readNoEditorSurfaces = () => false;
const subscribeNoActivity = () => () => {};
const loadComposer = () => import("./native-chat-composer");
const selectionMemory = {
  getItem: (key: string) => window.localStorage.getItem(key),
  setItem: (key: string, value: string) =>
    window.localStorage.setItem(key, value),
  removeItem: (key: string) => window.localStorage.removeItem(key),
};

// Main admits these reads only after the frame finishes loading.
function afterDesktopFrameLoad(start: () => void | (() => void)) {
  if (document.readyState === "complete") return start();
  let stop: void | (() => void);
  const load = () => {
    stop = start();
  };
  window.addEventListener("load", load, { once: true });
  return () => {
    window.removeEventListener("load", load);
    stop?.();
  };
}

/** One store per window, so a draft outlives any composer instance. */
const COMPOSER_DRAFTS = new ComposerDrafts();
const resumedDraftWindows = new Map<string, string>();

/**
 * A first message chosen before the workspace opened, with its connection.
 * `take` hands the request over once (see `welcome-message.ts`); `waiting`
 * tells whether it is still there to take.
 */
export type NativeFirstMessage = Readonly<{
  profileId: string | null;
  composer?: NativeChatInitialComposer;
  waiting: () => boolean;
  peek?: () => NativeChatFirstInput | null;
  transferNextDraft?: (destination: {
    store: ComposerDrafts;
    key: string;
  }) => void;
  take: () => NativeChatFirstInput | null;
}>;

/** A host can place the viewer elsewhere or supply an overlay inside Chat. */
export type NativeSubagentPlacement =
  | SubagentPlacement
  | { overlay: ComponentType<{ subagents: NativeChatView["subagents"] }> };

type NativeChatPresentation = {
  subagentPlacement?: NativeSubagentPlacement;
  showMainChat?: boolean;
  autofocus?: boolean;
  showBackgroundProcesses?: boolean;
  firstRequestGuidance?: string;
  bindCapturedInput?: (controller: NativeChatController) => () => void;
  allowChatWindow?: boolean;
  draftScope?: string;
  windowDraft?: NativeChatWindowDraft & { applied: boolean };
  onInitialSessionOpened?: () => void;
  /** Working directory already resolved by the owning workspace UI. */
  workingDirectory?: string;
  /** Registered project folder to open from the access confirmation. */
  projectFolderId?: string;
  /** Lends the selected main chat's existing controller to its workspace. */
  onProcessesChange?: (
    processes: NativeBackgroundProcessController | null
  ) => void;
};

type ComposerPredictionPreferences = Parameters<
  NativeComposerPrediction["connect"]
>[0];

export function NativeAgentPaneGate({
  bridge,
  selectionKey,
  draftScope,
  windowDraft,
  workspaceId,
  workingDirectory,
  projectFolderId,
  initialSession,
  initialProfileId,
  onInitialSessionOpened,
  editorSurfaces,
  sideChatPlacement,
  firstMessage,
  firstRequestGuidance,
  allowChatWindow,
  showMainChat = true,
  autofocus,
  showBackgroundProcesses = false,
  bindCapturedInput,
  onProjectOnly,
  onProcessesChange,
  subagentPlacement,
}: {
  bridge: DesktopNativeChat;
  selectionKey?: string;
  workspaceId?: string;
  initialSession: string | null;
  initialProfileId?: string;
  editorSurfaces?: NativeChatEditorSurfaces;
  /** Where this chat's side chats are shown. */
  sideChatPlacement: SideChatPlacement;
  /** Sent once as a new chat's first turn when the chat is ready. */
  firstMessage?: NativeFirstMessage;
  onProjectOnly?: () => void;
} & NativeChatPresentation) {
  const watchEditorSurfaces = useCallback(
    (listener: () => void) =>
      editorSurfaces?.subscribeToEditorSurfaces(listener) ??
      subscribeNoActivity(),
    [editorSurfaces]
  );
  const hasOpenEditorSurfaces = useSyncExternalStore(
    watchEditorSurfaces,
    () => (editorSurfaces?.readEditorSurfaces().open.length ?? 0) > 0,
    readNoEditorSurfaces
  );
  const hostNeedsChat =
    showMainChat || hasOpenEditorSurfaces || showBackgroundProcesses;
  const [demand] = useState(() => new ChatControllerDemand(hostNeedsChat));
  useLayoutEffect(
    () => demand.setHostDemand(hostNeedsChat),
    [demand, hostNeedsChat]
  );
  const needsController = useSyncExternalStore(
    demand.subscribe,
    demand.read,
    demand.read
  );
  const [releasedLaunch, setReleasedLaunch] = useState<string | null>(null);
  // A returning pane resumes the selection rather than replaying its launch URL.
  useLayoutEffect(() => {
    if (!needsController) setReleasedLaunch(initialSession);
  }, [needsController, initialSession]);
  const restoreSelection =
    initialSession !== null && releasedLaunch === initialSession;
  const launchSession = restoreSelection ? null : initialSession;
  const launchProfile = restoreSelection ? undefined : initialProfileId;
  const waitingForProviders = useChatAgents()?.index.gridaStarting;
  const [attempt, setAttempt] = useState(0);
  const [selection, setSelection] = useState<{
    bridge: DesktopNativeChat;
    attempt: number;
    readiness: NativeChatReadiness | null;
    recommendedProfileId?: string;
    recovered?: NativeChatProfileSelection;
  }>();
  useEffect(() => {
    if (!needsController) {
      setSelection(undefined);
      return;
    }
    if (waitingForProviders) return;
    // Start with the connection chosen for the first message or saved chat
    // before falling back to the workspace's remembered model.
    const message = firstMessage?.waiting() ? firstMessage : undefined;
    const memoryKey = selectionKey && `grida.nativeChat.${selectionKey}`;
    const profileId = message
      ? message.profileId
      : (launchProfile ??
        NativeChatController.rememberedProfile(selectionMemory, memoryKey));
    return afterDesktopFrameLoad(() =>
      NativeChatController.watchReadiness(
        bridge,
        (readiness, recommendedProfileId) =>
          setSelection({ bridge, attempt, readiness, recommendedProfileId }),
        profileId
          ? {
              kind:
                message && !message.composer?.preparedSessionId
                  ? "new"
                  : "saved",
              id: profileId,
            }
          : null,
        message
          ? undefined
          : {
              memory: selectionMemory,
              key: memoryKey,
              initialSession: launchSession,
            },
        workspaceId ? "workspace" : "file"
      )
    );
  }, [
    bridge,
    attempt,
    selectionKey,
    firstMessage,
    needsController,
    waitingForProviders,
    launchProfile,
    launchSession,
    workspaceId,
  ]);
  const readiness =
    selection?.bridge === bridge && selection.attempt === attempt
      ? selection.readiness
      : undefined;
  // While the agent starts, the ordinary pane is shown; it connects and
  // accepts sends once startup finishes.
  const starting = readiness === undefined || readiness === "native-starting";
  // Without a usable default connection the pane still opens; its composer
  // asks for a model, and choosing one continues in the same pane.
  const connectionRequired =
    !starting &&
    readiness !== "native-ready" &&
    readiness !== null &&
    readiness !== "native-unavailable" &&
    readiness !== "native-workspace-capacity" &&
    !!workspaceId &&
    !!bridge.profiles &&
    !!bridge.selectProfile;
  const unavailable =
    !starting && readiness !== "native-ready" && !connectionRequired;
  useEffect(() => {
    if (needsController && (unavailable || connectionRequired))
      onProjectOnly?.();
  }, [needsController, unavailable, connectionRequired, onProjectOnly]);
  if (!needsController) return null;
  if (unavailable && !showMainChat) return null;
  const pending = unavailable ? firstMessage?.peek?.() : undefined;
  const unavailableNotice = unavailable ? (
    <div className="flex flex-col gap-2 px-3 py-2 text-xs">
      {pending && (
        <OutgoingMessage
          text={pending.text}
          displayParts={SkillMentions.display(
            pending.skills,
            pending.messageContext?.displayParts
          )}
          attachmentName={
            firstMessage?.composer?.attachment?.file.name ??
            firstMessage?.composer?.missingAttachment?.name
          }
        />
      )}
      <span role="alert" className="text-destructive">
        {readiness === null
          ? "Couldn't check chat availability."
          : (nativeChatConnectionNote[readiness] ??
            "Native chat is unavailable.")}
        {firstMessage?.waiting() &&
          " Your message from Home is still waiting to send."}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => setAttempt((current) => current + 1)}
      >
        Retry
      </Button>
    </div>
  ) : undefined;
  if (unavailableNotice && (!workspaceId || !bridge.retainedTranscriptPage))
    return unavailableNotice;
  return (
    <NativeAgentPane
      key={initialSession}
      bridge={bridge}
      starting={starting || unavailable}
      unavailableNotice={unavailableNotice}
      recovery={
        connectionRequired && readiness
          ? {
              note:
                nativeChatConnectionNote[readiness] ??
                "Choose a model to start chat.",
              retry: () => setAttempt((current) => current + 1),
              connected: (recovered) =>
                setSelection({
                  bridge,
                  attempt,
                  readiness: "native-ready",
                  recovered,
                }),
            }
          : undefined
      }
      recovered={
        readiness === "native-ready" ? selection?.recovered : undefined
      }
      selectionKey={selectionKey}
      draftScope={draftScope}
      windowDraft={windowDraft}
      workspaceId={workspaceId}
      workingDirectory={workingDirectory}
      projectFolderId={projectFolderId}
      initialSession={launchSession}
      initialProfileId={launchProfile}
      onInitialSessionOpened={onInitialSessionOpened}
      startupProfileId={
        readiness === "native-ready"
          ? selection?.recommendedProfileId
          : undefined
      }
      editorSurfaces={editorSurfaces}
      sideChatPlacement={sideChatPlacement}
      firstMessage={firstMessage}
      firstRequestGuidance={firstRequestGuidance}
      allowChatWindow={allowChatWindow}
      showMainChat={showMainChat}
      autofocus={autofocus}
      attachmentDemand={demand}
      bindCapturedInput={bindCapturedInput}
      onProcessesChange={onProcessesChange}
      subagentPlacement={subagentPlacement}
    />
  );
}

/** Startup results a person can act on from the workspace. */
const nativeChatConnectionNote: Partial<Record<NativeChatReadiness, string>> = {
  "native-gateway-unavailable":
    "Grida Gateway is unavailable. Retry the connection or choose another model.",
  "native-hooks-review-required":
    "A configured hook needs review before chat can start. Open Settings → Hooks to review it, or disable it in config.toml.",
  "native-configuration-invalid":
    "The agent configuration couldn’t be loaded. Open Settings → Configuration to review config.toml, then retry.",
  "native-hooks-configuration-invalid":
    "The global hook configuration couldn't be loaded. Open Settings → Hooks to inspect and fix it, then retry.",
  "native-provider-key-required":
    "Add an API key for the selected provider in Desktop settings, or choose another model.",
  "native-provider-model-unavailable":
    "The selected model is unavailable. Choose another model.",
  "native-provider-endpoint-https-required":
    "Native chat requires HTTPS for an endpoint on another device. Update the saved endpoint in Desktop settings, or choose another model.",
  "native-provider-endpoint-approval-required":
    "Save the selected endpoint in Desktop settings and approve its address, or choose another model.",
  "native-workspace-capacity":
    "Chat is already running in as many projects as Desktop keeps open at once. Quit and reopen Grida Desktop, then retry.",
};

export function NativeAgentPane({
  bridge,
  predictionPreferences,
  autofocus,
  starting = false,
  unavailableNotice,
  recovery,
  recovered,
  selectionKey,
  draftScope,
  windowDraft,
  workspaceId,
  readWorkspaceDirectory,
  workingDirectory,
  projectFolderId,
  initialSession,
  initialProfileId,
  onInitialSessionOpened,
  startupProfileId,
  editorSurfaces,
  libraryRequestSource,
  sideChatPlacement,
  firstMessage,
  firstRequestGuidance,
  allowChatWindow,
  showMainChat = true,
  attachmentDemand,
  bindCapturedInput,
  onProcessesChange,
  subagentPlacement,
}: {
  bridge: DesktopNativeChat;
  predictionPreferences?: ComposerPredictionPreferences;
  autofocus?: boolean;
  /** The agent is still starting; the pane shows but does not connect yet. */
  starting?: boolean;
  unavailableNotice?: ReactNode;
  /** No connection can run yet; the composer's model picker starts the chat. */
  recovery?: ConnectionRecovery;
  recovered?: NativeChatProfileSelection;
  selectionKey?: string;
  workspaceId?: string;
  readWorkspaceDirectory?: WorkspaceArtifact.Readdir;
  initialSession: string | null;
  /** An explicit profile for the saved session requested by the host. */
  initialProfileId?: string;
  /** An untouched chat's recommended connection, selected before startup. */
  startupProfileId?: string;
  editorSurfaces?: NativeChatEditorSurfaces;
  libraryRequestSource?: LibraryRequestSource;
  /** Where this chat's side chats are shown; see `side-chat-placement.ts`. */
  sideChatPlacement: SideChatPlacement;
  /** Sent once as a new chat's first turn; see {@link NativeAgentPaneGate}. */
  firstMessage?: NativeFirstMessage;
  /** Lets window-owned dependents retain the controller independently of its view. */
  attachmentDemand?: ChatControllerDemand;
} & NativeChatPresentation) {
  const connectionRequired = !!recovery;
  const multiAgent = useChatAgents();
  const newGrida = multiAgent?.newGrida;
  const controller = useMemo(() => {
    const created = new NativeChatController(
      bridge,
      selectionMemory,
      selectionKey && `grida.nativeChat.${selectionKey}`,
      editorSurfaces,
      !!workspaceId || !!libraryRequestSource,
      undefined,
      firstRequestGuidance
    );
    created.keepDrafts(
      COMPOSER_DRAFTS,
      (windowDraft ? selectionKey : draftScope) ?? workspaceId ?? "standalone",
      {
        preferDraft: newGrida,
        sessionId:
          initialSession ?? firstMessage?.composer?.preparedSessionId ?? null,
        home: firstMessage?.waiting() ? firstMessage.composer : undefined,
        windowDraft:
          windowDraft && draftScope
            ? {
                id: windowDraft.id,
                applied: windowDraft.applied,
                workspace: draftScope,
              }
            : undefined,
      }
    );
    return created;
  }, [
    bridge,
    selectionKey,
    draftScope,
    newGrida,
    windowDraft,
    editorSurfaces,
    workspaceId,
    libraryRequestSource,
    firstRequestGuidance,
  ]);
  const personalization = useDesktopBridge()?.personalization;
  const skipSavedHistory =
    !workspaceId || !!windowDraft || !!firstMessage?.waiting();
  useEffect(() => {
    const prepare = () =>
      controller.prepareSavedHistory(initialSession, skipSavedHistory);
    if (skipSavedHistory) prepare();
    else return afterDesktopFrameLoad(prepare);
  }, [controller, initialSession, skipSavedHistory]);
  useEffect(() => () => controller.disconnect(), [controller]);
  useEffect(
    () => controller.connectPersonalization(personalization),
    [controller, personalization]
  );
  useLayoutEffect(() => {
    const destination = controller.composerDraft();
    if (destination && firstMessage?.waiting())
      firstMessage.transferNextDraft?.(destination);
  }, [controller, firstMessage]);
  useEffect(() => {
    if (!initialSession || !onInitialSessionOpened) return;
    const stop = controller.subscribe(() => {
      if (
        controller.read().selected !== initialSession ||
        !controller.presentedAttachmentId
      )
        return;
      stop();
      // The controller persists the selection immediately after publishing it.
      queueMicrotask(onInitialSessionOpened);
    });
    return stop;
  }, [controller, initialSession, onInitialSessionOpened]);
  useEffect(() => {
    const publish = () =>
      onProcessesChange?.(
        starting || connectionRequired
          ? null
          : controller.read().backgroundProcesses
      );
    publish();
    const unsubscribe = controller.subscribe(publish);
    return () => {
      unsubscribe();
      onProcessesChange?.(null);
    };
  }, [controller, onProcessesChange, starting, connectionRequired]);
  const draft = useRef<AgentComposerDraft>(null);
  const [draftOpening, setDraftOpening] = useState(false);
  const { draftClosing, draftReturned } = useNativeChatWindowState(
    !!allowChatWindow || !!windowDraft
  );
  const readDraft = useCallback(() => {
    const location = controller.composerDraft();
    if (!location) return null;
    const document = draft.current?.readDraftDocument(location);
    return document === undefined
      ? location.store.read(location.key)
      : document;
  }, [controller]);

  async function openDraftWindow() {
    if (!bridge.openDraftWindow) return;
    setDraftOpening(true);
    try {
      const id = await controller.prepareWindowDraft();
      const checkpoint = await controller.checkpointWindowDraft(readDraft);
      if (controller.windowDraftId !== id)
        throw new Error("The selected draft changed.");
      await bridge.openDraftWindow(id, checkpoint);
    } finally {
      setDraftOpening(false);
    }
  }

  useEffect(() => {
    if (!windowDraft || windowDraft.applied || !bridge.draftWindowStatus)
      return;
    const status = bridge.draftWindowStatus;
    if (starting || connectionRequired) {
      let active = true;
      const stop = afterDesktopFrameLoad(() => {
        void controller.prepareWindowDraft().catch(() => {
          if (active) void status("refused").catch(() => {});
        });
      });
      return () => {
        active = false;
        stop?.();
      };
    }
  }, [bridge, controller, windowDraft, starting, connectionRequired]);

  useEffect(() => {
    if (!windowDraft || windowDraft.applied || !bridge.draftWindowStatus)
      return;
    const status = bridge.draftWindowStatus;
    return controller.watchWindowDraft(windowDraft, (restored) => {
      void status(restored ? "ready" : "refused")
        .then(() => {
          if (restored) onInitialSessionOpened?.();
        })
        .catch(() => {});
    });
  }, [bridge, controller, onInitialSessionOpened, windowDraft]);

  useEffect(() => {
    if (!windowDraft || !draftClosing || !bridge.draftWindowStatus) return;
    const status = bridge.draftWindowStatus;
    void (async () => {
      try {
        await controller.saveWindowDraftReturn(readDraft);
        await status("returned");
      } catch (error) {
        const message =
          error instanceof Error && !error.message.startsWith("native_chat_")
            ? error.message
            : "Couldn’t return this draft. It’s still open here.";
        toast.error(message);
        await status("refused").catch(() => {});
      }
    })();
  }, [bridge, controller, draftClosing, readDraft, windowDraft]);

  useLayoutEffect(() => {
    if (
      !allowChatWindow ||
      !showMainChat ||
      !selectionKey ||
      !draftReturned ||
      (draftReturned.scope
        ? `${workspaceId}/${draftReturned.scope}`
        : workspaceId) !== selectionKey ||
      resumedDraftWindows.get(selectionKey) === draftReturned.id
    )
      return;
    resumedDraftWindows.set(selectionKey, draftReturned.id);
    void controller
      .resumeWindowDraft(
        draftReturned.draftId,
        !!starting || connectionRequired
      )
      .catch(() => {
        resumedDraftWindows.delete(selectionKey);
        toast.error("Couldn’t restore this draft in the main window.");
      });
  }, [
    allowChatWindow,
    connectionRequired,
    controller,
    draftReturned,
    selectionKey,
    showMainChat,
    starting,
    workspaceId,
  ]);
  useLayoutEffect(
    () =>
      attachmentDemand?.track(
        controller.subscribe,
        () => controller.read().sideChats.length > 0
      ),
    [attachmentDemand, controller]
  );
  // Side chats show wherever the host places them.
  useEffect(
    () =>
      SideChatPlacement.connect(controller, sideChatPlacement, {
        bridge,
        workspaceId,
        workingDirectory,
        readWorkspaceDirectory,
        editorSurfaces,
      }),
    [
      controller,
      sideChatPlacement,
      bridge,
      workspaceId,
      workingDirectory,
      readWorkspaceDirectory,
      editorSurfaces,
    ]
  );
  useEffect(() => {
    if (starting) return;
    // A message that could not be sent stays with this effect's chat. The
    // controller retains late failures in their original draft before returning.
    let active = true;
    const keep = (text: string | null) => {
      if (active && text) draft.current?.appendText(text, MAX_DRAFT_BYTES);
    };
    if (connectionRequired) {
      controller.connectForSelection();
      return () => controller.disconnect({ keepSavedHistory: true });
    }
    const message = firstMessage?.waiting() ? firstMessage : undefined;
    if (message && !initialSession)
      void controller
        .startChat(message.profileId, message.take, message.composer, recovered)
        .then(keep);
    else
      controller.connect(
        initialSession,
        initialProfileId ?? startupProfileId,
        recovered
      );
    const stopFocus =
      workspaceId &&
      subscribeToNativeNotificationFocus(
        bridge,
        workspaceId,
        (sessionId, profileId, side) =>
          side
            ? void controller.showSideChat(sessionId)
            : void controller.focusChat(sessionId, profileId)
      );
    return () => {
      active = false;
      if (stopFocus) stopFocus();
      controller.disconnect({ keepSavedHistory: true });
    };
  }, [
    bridge,
    controller,
    initialSession,
    initialProfileId,
    startupProfileId,
    recovered,
    firstMessage,
    workspaceId,
    connectionRequired,
    starting,
  ]);
  useEffect(() => {
    if (starting || connectionRequired) return;
    return bindCapturedInput?.(controller);
  }, [bindCapturedInput, controller, starting, connectionRequired]);
  useEffect(() => {
    if (
      !subagentPlacement ||
      "overlay" in subagentPlacement ||
      starting ||
      connectionRequired
    )
      return;
    return SubagentPlacement.connect(
      controller,
      subagentPlacement,
      attachmentDemand?.retain
    );
  }, [
    attachmentDemand,
    controller,
    subagentPlacement,
    starting,
    connectionRequired,
  ]);
  if (!showMainChat) return null;
  return (
    <NativeChatPane
      controller={controller}
      bridge={bridge}
      predictionPreferences={predictionPreferences}
      autofocus={autofocus}
      initialSession={initialSession}
      workspaceId={workspaceId}
      workingDirectory={workingDirectory}
      readWorkspaceDirectory={readWorkspaceDirectory}
      projectFolderId={projectFolderId}
      libraryRequestSource={libraryRequestSource}
      recovery={recovery}
      unavailableNotice={unavailableNotice}
      firstMessage={initialSession ? undefined : firstMessage}
      draftRef={draft}
      windowHandoff={draftOpening || draftClosing}
      subagentPlacement={subagentPlacement}
      header={(state, onFind) => (
        <NativeChatHeader
          onFind={onFind}
          controller={controller}
          state={state}
          workspaceId={workspaceId}
          workingDirectory={workingDirectory}
          disabled={(starting || connectionRequired) && !multiAgent}
          onChatSelected={() => draft.current?.focus()}
          onOpenWindow={allowChatWindow ? bridge.openWindow : undefined}
          onOpenDraftWindow={
            allowChatWindow &&
            bridge.openDraftWindow &&
            !firstMessage?.waiting()
              ? openDraftWindow
              : undefined
          }
        />
      )}
    />
  );
}

/**
 * A side chat, as a placement presents it: the ordinary chat pane bound to
 * the side session, under a header with its title that closes it. It fills
 * the container it is placed in; see `side-chat-placement.ts`.
 */
export function NativeSideChatPane({
  presentation,
}: {
  presentation: SideChatPresentation;
}) {
  const { chat, focus, host, close } = presentation;
  const draft = useRef<AgentComposerDraft>(null);
  // Each request to show the side chat puts the caret in its composer.
  useEffect(() => {
    draft.current?.focus();
  }, [focus]);
  return (
    <NativeChatPane
      controller={chat}
      bridge={host.bridge}
      workspaceId={host.workspaceId}
      workingDirectory={host.workingDirectory}
      readWorkspaceDirectory={host.readWorkspaceDirectory}
      draftRef={draft}
      autofocus
      testId="native-side-chat"
      header={(state) => (
        <header
          className={`flex h-10 shrink-0 items-center gap-2 text-xs font-medium ${layout.contentInset}`}
        >
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {chat.sideChatTitle()}
          </span>
          <ChatActivityIndicators {...attachedChatActivity(state)} />
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close side chat"
            title="Close side chat"
            onClick={close}
          >
            <XIcon className="size-3.5" />
          </Button>
        </header>
      )}
    />
  );
}

/**
 * One chat's conversation, prompts and composer, for whatever chat
 * `controller` is bound to. A chat bound to a fixed session (a side chat)
 * offers only what it can do: no other model, and only the commands and
 * modes its snapshot does not refuse. Choosing among chats belongs to
 * `header`.
 */
function NativeChatPane({
  controller,
  bridge,
  predictionPreferences,
  initialSession,
  workspaceId,
  workingDirectory,
  readWorkspaceDirectory,
  projectFolderId = workspaceId,
  libraryRequestSource,
  recovery,
  unavailableNotice,
  firstMessage,
  draftRef: draft,
  header,
  autofocus = true,
  testId = "workspace-native-chat",
  subagentPlacement,
  windowHandoff,
}: {
  controller: NativeChatController;
  bridge: DesktopNativeChat;
  predictionPreferences?: ComposerPredictionPreferences;
  initialSession?: string | null;
  workspaceId?: string;
  workingDirectory?: string;
  readWorkspaceDirectory?: WorkspaceArtifact.Readdir;
  projectFolderId?: string;
  libraryRequestSource?: LibraryRequestSource;
  /** No connection can run yet; the composer's model picker starts the chat. */
  recovery?: ConnectionRecovery;
  unavailableNotice?: ReactNode;
  firstMessage?: NativeFirstMessage;
  draftRef: RefObject<AgentComposerDraft | null>;
  header: (state: NativeChatView, onFind: () => void) => ReactNode;
  autofocus?: boolean;
  testId?: string;
  subagentPlacement?: NativeSubagentPlacement;
  windowHandoff?: boolean;
}) {
  const openWeb = useContext(BrowserOpen);
  const observeChatCatalog = useDesktopBridge()?.chatCatalog?.observe;
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.read,
    controller.read
  );
  const openWorkspaceLink = useCallback(
    (path: string) => {
      const target = workspace_links.workspacePath(path);
      if (target)
        void controller
          .openTranscriptWorkspaceLink(target, state.scope)
          .catch(() => {});
    },
    [controller, state.scope]
  );
  const canReadPreviews = controller.canReadTranscriptPreviews;
  const loadAttachmentPreview = canReadPreviews
    ? controller.readAttachmentPreview
    : undefined;
  const loadToolImage = canReadPreviews ? controller.readToolImage : undefined;
  const loadGeneratedMedia = canReadPreviews
    ? controller.readGeneratedMedia
    : undefined;
  const [composerReady, setComposerReady] = useState(false);
  const bindComposer = useCallback(
    (composer: AgentComposerDraft | null) => {
      draft.current = composer;
      setComposerReady(composer?.ready === true);
    },
    [draft]
  );
  const handoffInput =
    (!state.selected ||
      state.selected === firstMessage?.composer?.preparedSessionId) &&
    firstMessage?.peek?.();
  const homeInput =
    handoffInput &&
    !state.outgoing.some((item) => item.id === handoffInput.requestId)
      ? handoffInput
      : null;
  const homeAttachmentName =
    firstMessage?.composer?.attachment?.file.name ??
    firstMessage?.composer?.missingAttachment?.name;
  const renderOutgoingStatus = (item: NativeChatView["outgoing"][number]) => (
    <OutgoingMessageStatus
      status={item.status}
      error={item.error}
      onRetry={
        item.retryable === false
          ? undefined
          : () => controller.retryOutgoing(item.id)
      }
      onEdit={
        composerReady && !state.queueDraft
          ? () =>
              controller.editOutgoing(item.id, (doc) =>
                draft.current?.ready
                  ? draft.current.restoreDocument(doc)
                  : false
              )
          : undefined
      }
      onDismiss={() => void controller.dismissOutgoing(item.id)}
    />
  );
  const subagentActivity = useSyncExternalStore(
    state.subagents?.subscribe ?? subscribeNoActivity,
    state.subagents?.read ?? readNoActivity,
    state.subagents?.read ?? readNoActivity
  );
  useEffect(() => {
    const refresh = () => {
      void controller.readProfiles();
      controller.checkObservation();
    };
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [controller]);
  const [questionTranscript, setQuestionTranscript] =
    useState<HTMLDivElement | null>(null);
  const SubagentOverlay =
    subagentPlacement && "overlay" in subagentPlacement
      ? subagentPlacement.overlay
      : undefined;
  const activityOpen = !!SubagentOverlay && !!subagentActivity?.open;
  const panelPresented = useContext(PanelIsPresented);
  const dropAvailable =
    panelPresented && !activityOpen && !homeInput && !windowHandoff;
  const dropOwner = useRef<object | null>(null);
  const queuedInput = state.queueDraft?.inputId;
  const queueCheckout = state.queueDraft?.checkoutId;
  useLayoutEffect(() => {
    dropOwner.current = dropAvailable ? {} : null;
    return () => {
      dropOwner.current = null;
    };
  }, [
    controller,
    dropAvailable,
    state.scope,
    queuedInput,
    queueCheckout,
    workspaceId,
    workingDirectory,
    readWorkspaceDirectory,
  ]);
  const conversationPane = useRef<HTMLDivElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const earlierAnchor = useRef<number | null>(null);
  const [navigationTarget, setNavigationTarget] = useState<string>();
  const revealRequest = useCallback((key?: string) => {
    if (key) setFind(null);
    setNavigationTarget(key);
  }, []);
  const deferred = useMemo(
    () => new DeferredTranscript(),
    [state.scope, state.selected]
  );
  const [find, setFind] = useState<{
    scope: number;
    session: string | null;
    restore: HTMLElement | null;
    reveal?: string;
  } | null>(null);
  const findEnabled =
    panelPresented &&
    !activityOpen &&
    !windowHandoff &&
    !(unavailableNotice && !state.messages.length);
  const openFind = useCallback(() => {
    const pane = conversationPane.current;
    if (!pane || pane.closest("[inert]")) return;
    const input = findInput.current;
    if (input) {
      input.focus({ preventScroll: true });
      input.select();
      return;
    }
    const active = pane.ownerDocument.activeElement;
    setFind({
      scope: state.scope,
      session: state.selected,
      restore:
        active instanceof HTMLElement && pane.contains(active) ? active : null,
    });
  }, [state.scope, state.selected]);
  useEffect(() => {
    const pane = conversationPane.current;
    if (pane && findEnabled) return bindChatFindShortcut(pane, openFind);
  }, [findEnabled, openFind]);
  const finding =
    findEnabled &&
    find?.scope === state.scope &&
    find.session === state.selected
      ? find
      : null;
  useLayoutEffect(() => {
    if (find && !finding) setFind(null);
  }, [find, finding]);
  const revealMatch = useCallback((reveal?: string) => {
    setFind((current) =>
      current && current.reveal !== reveal ? { ...current, reveal } : current
    );
  }, []);
  const attachmentId = controller.presentedAttachmentId;
  useEffect(() => {
    if (!attachmentId || !bridge.setPresented) return;
    const report = (visible: boolean) => {
      // Focus can arrive from another window. The controller may have
      // released this attachment before React runs the previous cleanup.
      if (controller.presentedAttachmentId !== attachmentId) return;
      void bridge.setPresented?.(attachmentId, visible).catch(() => {});
    };
    report(panelPresented && !activityOpen);
    return () => report(false);
  }, [attachmentId, bridge, controller, panelPresented, activityOpen]);
  const composerModule = useDeferredModule(
    loadComposer,
    "Couldn’t load the composer"
  );
  const [libraryRequest, setLibraryRequest] = useState<{
    scope: number;
    selectionId: string;
  } | null>(null);
  const snapshot = state.observation?.snapshot;
  const editHistory = controller.canReviseHistory && !state.revisionDraft;
  const turn = state.connectionRecovery ? null : snapshot?.current;
  const interrupted = turn?.disposition === "interrupted";
  const running =
    turn?.disposition === "running" && !turn.paused && !turn.cancelled;
  // Show Resume as soon as Pause is chosen; it waits for the pause to settle.
  const pausing =
    !!turn &&
    !interrupted &&
    !turn.cancelled &&
    (state.pausing === turn.turnId || turn.paused);
  const approval =
    turn &&
    (turn.disposition === "suspended" || (running && turn.inputNeeded)) &&
    !turn.paused &&
    !turn.cancelled
      ? state.approvals[0]
      : undefined;
  const questions = turn && !turn.cancelled ? state.questions : [];
  const librarySelection = state.librarySelection;
  const stillWorking =
    running &&
    !pausing &&
    !approval &&
    !questions.some((question) => question.style === "answer_dependent");
  const compacting =
    !state.connectionRecovery &&
    !pausing &&
    (state.commandRunning === "compact" ||
      turn_activity.compacting(state.turnRecords, turn, state.pausing));
  const providerRetry = stillWorking ? state.providerRetry : null;
  const settledSummary =
    !state.loading &&
    !state.repairing &&
    state.turnSummary?.turnId === snapshot?.latest?.turnId
      ? state.turnSummary
      : null;
  const failureSummary =
    settledSummary &&
    !settledSummary.detailsUnavailable &&
    (settledSummary.status === "failed" ||
      settledSummary.status === "uncertain")
      ? settledSummary
      : null;
  const outputStarted = state.messages.some(
    (message) =>
      message.turnId === turn?.turnId &&
      message.role === "assistant" &&
      (!!message.text || !!message.activity?.length)
  );
  const unconfirmedQueueChange = !!state.queueEditRecovery;
  const recoverableQueueEdit = controller.recoverableQueueEdit;
  const error =
    state.error ??
    (unconfirmedQueueChange ? "Couldn't confirm the queue change." : null) ??
    state.approvalError ??
    state.questionError ??
    controller.turnOptionsError;

  const blocks = useMemo(
    () =>
      turn_activity.group(
        state.messages,
        state.turnRecords,
        snapshot?.current,
        snapshot?.latest,
        state.transcriptGapBefore
      ),
    [
      state.messages,
      state.turnRecords,
      snapshot?.current,
      snapshot?.latest,
      state.transcriptGapBefore,
    ]
  );
  const records = new Map<string, (typeof state.turnRecords)[number]>();
  const gap = state.newerMessages;
  const gapAt = gap
    ? state.messages.findIndex((m) => m.messageId === state.transcriptGapBefore)
    : -1;
  const gapMessage = state.messages[gapAt];
  const splitTurn =
    gapAt > 0 && gapMessage?.turnId === state.messages[gapAt - 1].turnId
      ? gapMessage.turnId
      : undefined;
  const newer = gap && (
    <NativeNewerMessages controller={controller} gap={gap} />
  );
  for (const record of state.turnRecords)
    if (!records.has(record.turnId)) records.set(record.turnId, record);
  // A turn's actions sit under its final answer only, once it settles.
  const finalAnswer = new Map<string, string>();
  // The first user message of a goal-start turn is the one that set it.
  const firstRequest = new Map<string, string>();
  for (const message of state.messages)
    if (message.role === "assistant" && message.turnId)
      finalAnswer.set(message.turnId, message.messageId);
    else if (
      message.role === "user" &&
      !message.delivery &&
      !message.questionReply &&
      !message.questionReplies &&
      message.turnId &&
      !firstRequest.has(message.turnId)
    )
      firstRequest.set(message.turnId, message.messageId);
  const revisionEditor = state.revisionDraft && (
    <NativeMessageRevision
      key={state.revisionDraft.messageId}
      draft={state.revisionDraft}
      submitting={state.revisionSubmitting}
      effortAvailable={state.effortAvailable}
      disconnected={!!state.connectionRecovery}
      onChange={(text) => controller.changeRevisionText(text)}
      onCancel={() => controller.cancelRevision()}
      onSubmit={(confirmPaused) =>
        void controller.submitRevision(confirmPaused)
      }
    />
  );
  const readState = state.selected
    ? controller.chatReadState(state.selected)
    : undefined;
  const replyId = readState?.replyId;
  const sessionId = state.selected;
  const [drawnReply, setDrawnReply] = useState<{
    node: HTMLDivElement;
    replyId: string;
    sessionId: string;
  } | null>(null);
  const bindReply = useCallback(
    (node: HTMLDivElement | null) => {
      setDrawnReply(
        node && replyId && sessionId ? { node, replyId, sessionId } : null
      );
    },
    [replyId, sessionId]
  );
  const renderMessage = (
    message: NativeChatMessage,
    completedAnswer = false,
    createdChats?: readonly ResponseCards.CreatedChat[]
  ) => {
    if (message.messageId === state.revisionDraft?.messageId)
      return revisionEditor;
    const record = message.turnId ? records.get(message.turnId) : undefined;
    const goalStart =
      record?.goalStart &&
      !!message.turnId &&
      firstRequest.get(message.turnId) === message.messageId;
    const cards =
      openWeb && completedAnswer ? ResponseCards.forReply(message) : undefined;
    return (
      <ChatMessageView
        key={message.messageId}
        sentBy={
          message.role === "user" &&
          message.delivery && (
            <NativeMessageSender
              delivery={message.delivery}
              controller={controller}
              sides={state.sideChats}
            />
          )
        }
        revealText={finding?.reveal === message.messageId}
        ref={replyId === message.messageId ? bindReply : undefined}
        loadAttachmentPreview={loadAttachmentPreview}
        loadToolImage={loadToolImage}
        loadGeneratedMedia={loadGeneratedMedia}
        responseFooter={
          cards?.length || createdChats?.length ? (
            <div className="flex flex-col gap-2">
              {openWeb && cards?.length ? (
                <ChatResponseCards cards={cards} open={openWeb} />
              ) : null}
              {createdChats?.map((card) => {
                const { workspace, owner, session } = card.reference;
                return (
                  <NativeCreatedChatCard
                    key={JSON.stringify([workspace, owner, session])}
                    card={card}
                    references={controller.references}
                    observeCatalog={observeChatCatalog}
                  />
                );
              })}
            </div>
          ) : undefined
        }
        actions={
          message.role === "user"
            ? {
                // Inline revision is for plain-text requests.
                ...(editHistory &&
                  NativeChatController.isRevisionCandidate(message) &&
                  !message.attachments?.length &&
                  !message.displayParts?.length &&
                  !goalStart && {
                    onEdit: (messageId: string) =>
                      void controller.prepareRevision(messageId),
                  }),
                sentAtMs: record?.startedAtMs,
                note: goalStart ? (
                  <>
                    <GoalIcon />
                    Sent as goal
                  </>
                ) : undefined,
              }
            : message.turnId &&
                (finalAnswer.get(message.turnId) !== message.messageId ||
                  (record && record.settledAtMs === undefined))
              ? { hidden: true }
              : record?.settledAtMs !== undefined
                ? { sentAtMs: record.settledAtMs }
                : undefined
        }
        message={{
          id: message.messageId,
          role: message.role,
          parts: native_message_parts.of(message),
        }}
      />
    );
  };

  // A drop anywhere in the pane takes the same intake as one on the composer
  // editor; the composer consumes its own drops first, so each is handled once.
  // (see test/desktop-agent-chat-pane-drop.md)
  const transferAttachment = (event: ComposerTransfer.Event) => {
    const owner = dropOwner.current;
    if (!owner) return;
    const pathForFile = getDesktopBridge()?.shell.get_path_for_file;
    const readDirectory =
      readWorkspaceDirectory ??
      (workspaceId &&
        ((path: string) => bridgeWorkspaces.readdir(workspaceId, path)));
    void WorkspaceComposerDrop.deliver(event, {
      workspace:
        workingDirectory && pathForFile && readDirectory
          ? { root: workingDirectory, pathForFile, readDirectory }
          : undefined,
      isCurrent: () => {
        const current = controller.read();
        return (
          dropOwner.current === owner &&
          !controller.composerHandoffBlocked &&
          current.scope === state.scope &&
          current.queueDraft?.inputId === queuedInput &&
          current.queueDraft?.checkoutId === queueCheckout
        );
      },
      appendReferences: draft.current?.appendWorkspaceMentions,
      attach: (resources) =>
        controller.pickTransferredAttachment(state.scope, resources),
    });
  };

  const host = useChatAgents();
  const empty =
    !!host &&
    testId === "workspace-native-chat" &&
    !firstMessage?.waiting() &&
    !state.selected &&
    !state.messages.length &&
    !state.outgoing.length &&
    !running;
  const retryDefault = usePreferredDraft("grida", () => {
    if (
      !empty ||
      (initialSession && !controller.windowDraftId) ||
      homeInput ||
      windowHandoff ||
      libraryRequest ||
      librarySelection ||
      state.attachmentReading ||
      state.attachmentDraft ||
      state.batchAttachments?.length ||
      state.draftMessageContext ||
      state.goalIntent ||
      state.operatingRegime === "plan" ||
      state.profileBusy ||
      state.permissionModeReview ||
      state.submitting
    )
      return "owned";
    // The startup composer knows about a saved session before its messages
    // arrive. Wait for draft restoration (including attachments) if connected.
    if (!controller.canOpenWindowDraft) return "owned";
    const offline = recovery || unavailableNotice || host?.index.gridaStarting;
    if (!controller.windowDraftId && !offline) return "pending";
    const binding = controller.composerDraft();
    if (!binding) return "owned";
    const { key, store } = binding;
    const hasText = () =>
      !!(draft.current?.readDraftDocument(binding) || store.read(key));
    if (hasText() || store.readMessageContext(key)) return "owned";
    if (controller.windowDraftId) return "empty";
    // A fresh local chat doesn't depend on the Grida service starting. In
    // that case the native controller hasn't restored non-text drafts yet.
    const modes = store.readModes(key);
    if (modes.goal || modes.plan) return "owned";
    return (async () => {
      if (
        (await store.readPending(key)) ||
        (await store.readAttachment(key)) ||
        (await store.readAttachmentBatch(key)) ||
        (await store.readMissingAttachment(key)) ||
        hasText()
      )
        return "owned" as const;
      return "empty" as const;
    })();
  });
  if (!host && unavailableNotice && !state.messages.length)
    return unavailableNotice;

  const profileAlert = controller.profileAlert;
  const chatContent = (
    <>
      <ChatPaneLayout
        ref={conversationPane}
        inert={activityOpen}
        header={header(state, openFind)}
        composer={
          composerModule === "error" ? (
            <p role="alert" className="text-sm">
              Couldn’t load the composer.
            </p>
          ) : composerModule ? (
            <composerModule.NativeChatComposerPane
              controller={controller}
              bridge={bridge}
              state={state}
              predictionPreferences={predictionPreferences}
              presented={panelPresented && !activityOpen}
              initialSession={initialSession}
              workspaceId={workspaceId}
              readWorkspaceDirectory={readWorkspaceDirectory}
              libraryRequestSource={libraryRequestSource}
              recovery={recovery}
              draftRef={bindComposer}
              autofocus={autofocus}
              homeInput={!!homeInput}
              turn={turn}
              running={running}
              pausing={pausing}
              onAttachmentTransfer={transferAttachment}
              libraryRequest={libraryRequest}
              onDismissLibraryRequest={() => setLibraryRequest(null)}
              renderOutgoingStatus={renderOutgoingStatus}
            />
          ) : (
            <ChatComposerSkeleton />
          )
        }
      >
        {unavailableNotice}
        {(profileAlert ||
          state.catalogEntryError ||
          state.permissionModeError) && (
          <p
            role="alert"
            className={`py-1 text-xs text-destructive ${layout.contentInset}`}
          >
            {profileAlert ??
              state.catalogEntryError ??
              state.permissionModeError}
          </p>
        )}
        {recovery && !empty && (
          <div
            className={`py-1 text-xs text-muted-foreground ${layout.contentInset}`}
          >
            <p role="status">{recovery.note}</p>
            {firstMessage?.waiting() && (
              <p>Your message from Home is still waiting to send.</p>
            )}
            {state.profiles &&
              state.profiles.choices.length + state.profiles.saved.length ===
                0 && (
                <p>
                  Add a provider in Desktop settings, then return here to choose
                  a model.
                </p>
              )}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={state.profileBusy}
              onClick={recovery.retry}
            >
              Retry
            </Button>
          </div>
        )}
        {empty ? (
          <EmptyChatAgent agent="grida" onReselect={retryDefault} />
        ) : (
          <workspace_links.Opener.Provider
            value={
              controller.canOpenTranscriptWorkspaceLinks
                ? openWorkspaceLink
                : null
            }
          >
            <ChatTranscript
              running={running}
              working={stillWorking || compacting}
              questions={questions.length > 0}
              navigator={
                findEnabled &&
                state.selected && (
                  <NativeConversationNavigator
                    key={state.scope}
                    controller={controller}
                    state={state}
                    earlierAnchor={earlierAnchor}
                    reveal={navigationTarget}
                    onReveal={revealRequest}
                  />
                )
              }
              find={
                finding &&
                conversationPane.current && (
                  <NativeChatFind
                    earlierAnchor={earlierAnchor}
                    deferred={deferred}
                    input={findInput}
                    pane={conversationPane.current}
                    controller={controller}
                    blocks={blocks}
                    editing={state.revisionDraft?.messageId}
                    onReveal={revealMatch}
                    onClose={() => {
                      setFind(null);
                      if (finding.restore?.isConnected)
                        finding.restore.focus({ preventScroll: true });
                      else
                        conversationPane.current
                          ?.querySelector<HTMLElement>(
                            '[data-slot="scroll-area-viewport"]'
                          )
                          ?.focus({ preventScroll: true });
                    }}
                  />
                )
              }
            >
              {sessionId && readState && (
                <NativeDisplayedReply
                  controller={controller}
                  sessionId={sessionId}
                  readState={readState}
                  pane={conversationPane}
                  message={
                    drawnReply?.sessionId === sessionId &&
                    drawnReply.replyId === replyId
                      ? drawnReply.node
                      : null
                  }
                  historyLoaded={controller.hasOpenedHistory}
                  presented={
                    panelPresented && !activityOpen && !state.connectionRecovery
                  }
                />
              )}
              <NativeEarlierMessages
                anchor={earlierAnchor}
                canLoad={state.canReadEarlier}
                loading={state.readingEarlier}
                error={state.earlierError}
                count={state.messages.length}
                onLoad={() => void controller.loadEarlierMessages()}
              />
              {/* See test/desktop-agent-chat-turn-activity.md. */}
              {/* A refresh may replace the target before a lost receipt is
                  confirmed. Keep its editor in the transcript for Retry. */}
              {state.revisionDraft &&
                !state.messages.some(
                  (message) =>
                    message.messageId === state.revisionDraft?.messageId
                ) &&
                revisionEditor}
              {deferred.render(
                blocks,
                navigationTarget ?? finding?.reveal,
                (block) =>
                  block.kind === "turn" ? (
                    <Fragment key={block.turnId}>
                      {!splitTurn &&
                        block.turnId === gapMessage?.turnId &&
                        newer}
                      <NativeTurnActivity
                        block={block}
                        references={controller.references}
                        missingWork={block.turnId === splitTurn && newer}
                        reveal={
                          finding?.reveal
                            ? {
                                messageId: finding.reveal,
                                dismiss: () => setFind(null),
                              }
                            : undefined
                        }
                        compactionDurations={state.liveCompactionDurations}
                        showModelChanges={!controller.fixedSession}
                        approvalReviews={
                          records.get(block.turnId)?.approvalReviews
                        }
                        onReconsider={
                          controller.canReconsiderDenials
                            ? (reviewId) =>
                                void controller.reconsiderDenial(
                                  block.turnId,
                                  reviewId
                                )
                            : undefined
                        }
                        renderMessage={renderMessage}
                        loadAttachmentPreview={loadAttachmentPreview}
                        loadToolImage={loadToolImage}
                        loadGeneratedMedia={loadGeneratedMedia}
                        collectFxResult={
                          controller.canCollectFxResult
                            ? controller.collectFxResult
                            : undefined
                        }
                        openFxResult={
                          canReadPreviews ? controller.openFxResult : undefined
                        }
                        subagentEvents={subagentActivity?.events.filter(
                          (event) => event.parentTurnId === block.turnId
                        )}
                        onOpenSubagent={
                          subagentPlacement
                            ? (childId, inputId) =>
                                void state.subagents?.openChild(
                                  childId,
                                  inputId
                                )
                            : undefined
                        }
                      />
                      {failureSummary?.turnId === block.turnId && (
                        <p
                          role="status"
                          className="text-xs text-muted-foreground"
                        >
                          {failureSummary.text}
                        </p>
                      )}
                    </Fragment>
                  ) : block.kind === "compaction" ? (
                    <CompactionNotice
                      key={block.compactionId}
                      summary={block.summary}
                      failed={block.failed}
                      elapsedMs={state.liveCompactionDurations?.get(
                        block.compactionId
                      )}
                    />
                  ) : gapMessage?.messageId === block.message.messageId ? (
                    <Fragment key={block.message.messageId}>
                      {newer}
                      {renderMessage(block.message)}
                    </Fragment>
                  ) : (
                    renderMessage(block.message)
                  )
              )}
              {!gapMessage && newer}
              {homeInput && (
                <OutgoingMessage
                  text={homeInput.text}
                  displayParts={SkillMentions.display(
                    homeInput.skills,
                    homeInput.messageContext?.displayParts
                  )}
                  attachmentName={homeAttachmentName}
                  attachmentNames={
                    firstMessage?.composer?.attachments?.map(
                      ({ file }) => file.name
                    ) ??
                    firstMessage?.composer?.missingAttachments?.map(
                      ({ name }) => name
                    )
                  }
                />
              )}
              {state.outgoing
                .filter((item) => item.placement === "transcript")
                .map((item) => (
                  <OutgoingMessage
                    key={item.id}
                    text={item.text}
                    attachmentName={item.attachment?.name}
                    attachmentNames={item.attachments?.map(({ name }) => name)}
                    displayParts={item.displayParts}
                  >
                    {renderOutgoingStatus(item)}
                  </OutgoingMessage>
                ))}
              {subagentPlacement &&
                subagentActivity?.activityAvailable &&
                !subagentActivity.eventsComplete && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="self-start text-muted-foreground"
                    onClick={() => state.subagents?.show()}
                  >
                    More subagent activity is available in Subagents
                  </Button>
                )}
              {compacting ? (
                <CompactionProgress />
              ) : providerRetry ? (
                <div
                  role="status"
                  className="flex items-center gap-2 text-xs text-muted-foreground"
                >
                  <Spinner aria-hidden="true" className="size-3.5 shrink-0" />
                  <span>
                    Reconnecting to the provider… {providerRetry.attempt}/
                    {providerRetry.maxAttempts}
                  </span>
                </div>
              ) : stillWorking ? (
                <PendingTurnIndicator
                  key={turn?.turnId}
                  progress={state.progressRevision}
                  immediate={!outputStarted}
                />
              ) : null}
              <div ref={setQuestionTranscript} className="contents" />
              {/* See test/desktop-agent-chat-transcript-history.md. */}
              {!turn && settledSummary && bridge.readArtifact && (
                <NativeTurnArtifacts
                  key={settledSummary.turnId}
                  summary={settledSummary}
                  controller={controller}
                />
              )}
            </ChatTranscript>
          </workspace_links.Opener.Provider>
        )}
        {!state.revisionDraft && state.revisionSubmitting ? (
          <div
            role="status"
            className={`pt-2 text-xs text-muted-foreground ${layout.contentInset}`}
          >
            Opening edit…
          </div>
        ) : null}
        {state.connectionRecovery === "reconnecting" && (
          <div
            role="status"
            className={`pt-2 text-xs text-muted-foreground ${layout.contentInset}`}
          >
            Reconnecting to this chat…
          </div>
        )}
        {state.connectionRecovery === "disconnected" && (
          <div
            role="alert"
            className={`flex items-center gap-2 pt-2 text-xs ${layout.contentInset}`}
          >
            <span className="flex-1">
              {controller.canReconnect
                ? "This chat is disconnected. Saved messages are still visible."
                : "This side chat has ended."}
            </span>
            {controller.canReconnect && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => void controller.repair()}
              >
                Reconnect
              </Button>
            )}
          </div>
        )}
        {interrupted && (
          <div
            role="status"
            className={`flex items-center gap-2 pt-2 text-xs ${layout.contentInset}`}
          >
            <span className="flex-1">
              {turn.cancelled
                ? "This turn was interrupted before it finished stopping."
                : "This turn was interrupted. Review any partial work before continuing."}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={state.acting}
              onClick={() => void controller.control("stop")}
            >
              {turn.cancelled ? "Finish ending turn" : "End interrupted turn"}
            </Button>
          </div>
        )}
        {(error || recoverableQueueEdit) && !state.connectionRecovery && (
          <div
            role={error ? "alert" : "status"}
            className={`flex items-center gap-2 pt-2 text-xs ${error ? "text-destructive" : "text-muted-foreground"} ${layout.contentInset}`}
          >
            <span className="flex-1">
              {error ?? "You have an unsaved queued edit."}
            </span>
            {error ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={unconfirmedQueueChange && state.acting}
                onClick={() =>
                  void (unconfirmedQueueChange
                    ? controller.retryQueueEdit()
                    : controller.repair())
                }
              >
                {unconfirmedQueueChange ? "Retry" : "Refresh"}
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => void controller.continueQueueEdit()}
                >
                  Continue editing
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => void controller.restoreQueueEdit()}
                >
                  Restore original
                </Button>
              </>
            )}
          </div>
        )}
        {(approval || questions.length > 0 || librarySelection) && (
          <ChatPrompts>
            {approval && (
              <AgentApprovalPrompt
                approval={approval}
                recipient={
                  approval.tool === "send_message_to_thread" &&
                  approval.ownerId && (
                    <ChatReference
                      reference={{
                        workspace: approval.cwd,
                        owner: approval.ownerId,
                        session: approval.threadId,
                      }}
                      references={controller.references}
                      fallback="Other chat"
                    />
                  )
                }
                disabled={state.acting}
                onDecision={(decision) =>
                  controller.answerApproval(approval.reviewId, decision)
                }
              />
            )}
            {questions.map((question, index) => (
              <QuestionPrompt
                key={JSON.stringify([state.scope, question.questionId])}
                dismissal={
                  question.expiresWithTurn
                    ? {
                        transcript: questionTranscript,
                        initiallyClosed: index > 0,
                      }
                    : undefined
                }
                input={{
                  questions:
                    "questions" in question
                      ? question.questions
                      : [
                          {
                            question: question.question,
                            options: question.options.map((label) => ({
                              label,
                            })),
                          },
                        ],
                }}
                onSubmit={async (survey) => {
                  if ("questions" in question) {
                    const answers = survey.batchAnswers();
                    return answers
                      ? controller.answerQuestion(question.questionId, {
                          kind: "batch",
                          answers,
                        })
                      : false;
                  }
                  const answer = survey.singleAnswer();
                  return answer
                    ? controller.answerQuestion(question.questionId, answer)
                    : false;
                }}
                submitDisabled={!state.questionReady || state.acting}
              />
            ))}
            {librarySelection && (
              <AgentPromptCard
                role="group"
                aria-label="Library request"
                className="shrink-0"
              >
                <div className="flex min-h-6 items-center gap-2 px-2 text-muted-foreground">
                  <ImagesIcon aria-hidden="true" className="size-4" />
                  Library request
                </div>
                <p className="px-2">
                  The agent is asking for a Library reference.
                </p>
                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="xs"
                    className="text-sm font-normal"
                    disabled={
                      state.acting ||
                      !composerModule ||
                      composerModule === "error"
                    }
                    onClick={() =>
                      setLibraryRequest({
                        scope: state.scope,
                        selectionId: librarySelection.selectionId,
                      })
                    }
                  >
                    {state.librarySelectionRetry
                      ? "Review answer"
                      : "Choose reference"}
                  </Button>
                </div>
              </AgentPromptCard>
            )}
          </ChatPrompts>
        )}
        {state.catalogEntry?.archived && (
          <p
            role="status"
            className={`py-2 text-xs text-muted-foreground ${layout.contentInset}`}
          >
            Unarchive this chat to send a message.
          </p>
        )}
      </ChatPaneLayout>
      {SubagentOverlay && <SubagentOverlay subagents={state.subagents} />}
    </>
  );

  return (
    <ChatSurface
      inert={windowHandoff}
      data-testid={testId}
      onTransfer={transferAttachment}
      onReferenceDrop={{
        accepts: () =>
          !!dropOwner.current &&
          !controller.composerHandoffBlocked &&
          !!draft.current?.appendWorkspaceMentions,
        receive: (references) =>
          draft.current?.appendWorkspaceMentions?.(references) ?? false,
      }}
    >
      <AgentPermissionConfirmation
        review={
          state.permissionModeReview && {
            workspaceName: state.permissionModeReview.workspaceName,
            workspaceId: projectFolderId,
          }
        }
        onAnswer={(confirmed) =>
          controller.answerPermissionModeReview(confirmed)
        }
      />
      {chatContent}
    </ChatSurface>
  );
}
