"use client";

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
} from "react";
import {
  DesktopLibrary,
  type DesktopNativeChat,
  type NativeChatProfileSelection,
  type NativeChatTurn,
} from "@grida/desktop-bridge";
import { PlayIcon, SquareIcon, XIcon } from "lucide-react";
import { Button } from "@app/ui/components/button";
import type { ComposerCatalog } from "@/kits/composer/composer-core";
import type { ComposerTransfer } from "@/kits/composer/composer-transfer";
import type { LibraryExplorerPageLoader } from "@/kits/library-explorer";
import { MessageContextParts } from "@/kits/agent-chat/message-context-parts";
import type {
  NativeChatController,
  NativeChatView,
} from "@/lib/agent-chat/native-chat-controller";
import type { NativeComposerPrediction } from "@/lib/agent-chat/native-composer-prediction";
import { AttachmentBatch } from "@/lib/agent-chat/attachment-batch";
import { computeContextUsage } from "@/lib/agent-chat/context-usage";
import { encodeLibraryPng } from "@/lib/agent-chat/image-attachment";
import { LibraryReferenceDisplay } from "@/lib/agent-chat/library-reference-display";
import { turn_activity } from "@/lib/agent-chat/turn-activity";
import { useDesktopBridge } from "@/lib/desktop/bridge";
import { DesktopLibraryClient } from "@/lib/desktop/library-client";
import type { WorkspaceArtifact } from "@/lib/desktop/workspace-artifact";
import { AgentComposer } from "../shared/agent-composer";
import type { AgentComposerDraft } from "../shared/agent-composer-input";
import { AgentLibraryAttachmentPicker } from "../shared/agent-library-attachment-picker";
import { ContextMeter } from "../shared/context-meter";
import { useSkillMentions } from "../shared/use-skill-mentions";
import { useWorkspaceFileMentions } from "../shared/use-workspace-file-mentions";
import { NativeAttachmentCard } from "./native-attachment-card";
import { NativeComposerTray } from "./native-composer-tray";
import layout from "./native-chat-layout.module.css";

const NO_COMMANDS: ComposerCatalog["commands"] = [];
const readNoEditorSelection = () => undefined;

export type ConnectionRecovery = {
  note: string;
  retry(): void;
  connected(selection: NativeChatProfileSelection): void;
};

export type LibraryRequestSource = {
  loadPage: LibraryExplorerPageLoader;
  readPng(id: string, maxBytes: number): Promise<ArrayBuffer>;
};

export function NativeChatComposerPane({
  controller,
  bridge,
  state,
  predictionPreferences,
  presented,
  initialSession,
  workspaceId,
  readWorkspaceDirectory,
  libraryRequestSource,
  recovery,
  draftRef: draft,
  autofocus,
  homeInput,
  turn,
  running,
  pausing,
  onAttachmentTransfer,
  libraryRequest,
  onDismissLibraryRequest,
  renderOutgoingStatus,
}: {
  controller: NativeChatController;
  bridge: DesktopNativeChat;
  state: NativeChatView;
  predictionPreferences?: Parameters<NativeComposerPrediction["connect"]>[0];
  presented: boolean;
  initialSession?: string | null;
  workspaceId?: string;
  readWorkspaceDirectory?: WorkspaceArtifact.Readdir;
  libraryRequestSource?: LibraryRequestSource;
  recovery?: ConnectionRecovery;
  draftRef: Ref<AgentComposerDraft>;
  autofocus: boolean;
  homeInput: boolean;
  turn: NativeChatTurn | null | undefined;
  running: boolean;
  pausing: boolean;
  onAttachmentTransfer: (event: ComposerTransfer.Event) => void;
  libraryRequest: { scope: number; selectionId: string } | null;
  onDismissLibraryRequest: () => void;
  renderOutgoingStatus: (item: NativeChatView["outgoing"][number]) => ReactNode;
}) {
  const queueEdit = state.queueDraft;
  const followUp = homeInput ? undefined : controller.followUp;
  const queuedInputId = queueEdit?.inputId;
  const queueEntries = queueEdit?.attachmentEntries;
  const queueCards =
    queueEntries ??
    queueEdit?.attachments?.map((card, index) =>
      AttachmentBatch.keep(card, index)
    );
  const canStageQueuedAttachment = controller.canEditQueueAttachments;
  const queuedEditHasContent = queueEntries
    ? !!(queueEntries.length || queueEdit?.displayParts?.length)
    : undefined;

  const awaitingProfiles =
    !!bridge.profiles && !controller.fixedSession && !state.profilesLoaded;
  const selectionRead = controller.modelSelectionRead;
  const modelReadError =
    (awaitingProfiles && state.profileReadError) ||
    (selectionRead === "failed" && state.profileError) ||
    null;
  const editorSelection = useSyncExternalStore(
    controller.subscribeToComposerEditorSelection,
    controller.readComposerEditorSelection,
    readNoEditorSelection
  );
  // One preview per staged draft; a new draft object means a new attachment.
  const attachmentPreview = useMemo(
    () => (state.attachmentDraft ? controller.attachmentPreview() : null),
    [controller, state.attachmentDraft]
  );
  const searchMentions = useWorkspaceFileMentions(
    workspaceId,
    readWorkspaceDirectory
  );
  const skillMenu = useSkillMentions(
    controller.fixedSession ||
      (!workspaceId && !readWorkspaceDirectory) ||
      !!queueEdit ||
      state.goalIntent
      ? undefined
      : bridge.skills,
    workspaceId
  );
  const catalog = useMemo(
    () => ({
      commands: NO_COMMANDS,
      mentions: [],
      searchMentions,
      skillMentions: skillMenu.mentions,
    }),
    [searchMentions, skillMenu.mentions]
  );
  const pngPicker = useRef<HTMLInputElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const [libraryScope, setLibraryScope] = useState<number | null>(null);
  const canPickLibrary =
    (workspaceId || libraryRequestSource) &&
    (state.libraryReferencesInput
      ? !queueEdit
      : state.imageInput && (!queueEdit || canStageQueuedAttachment));
  const desktop = useDesktopBridge();
  const chatgptBridge = desktop?.chatgpt;
  useEffect(
    () => controller.observeChatGptConnection(chatgptBridge),
    [controller, chatgptBridge]
  );
  const preferences = predictionPreferences ?? desktop?.composerPredictions;
  const prediction = controller.composerPrediction;
  useEffect(() => prediction.connect(preferences), [prediction, preferences]);
  useLayoutEffect(() => {
    const report = () =>
      prediction.setPresented(
        !controller.fixedSession && presented && !document.hidden
      );
    report();
    document.addEventListener("visibilitychange", report);
    return () => {
      document.removeEventListener("visibilitychange", report);
      prediction.setPresented(false);
    };
  }, [prediction, controller, presented]);
  const canResume = !!turn && controller.hasPausedTurn;
  const goalTurn =
    !!turn && state.goal?.goal?.reservation?.turnId === turn.turnId;
  // A paused turn resumes from the composer; a Goal's own pause resumes from
  // its strip.
  const resumable = canResume && !(goalTurn && state.goal?.goal?.paused);
  const unconfirmedQueueChange = !!state.queueEditRecovery;
  const librarySelection = state.librarySelection;
  const draftMessageContext = state.draftMessageContext;
  const draftDisplayParts = draftMessageContext
    ? LibraryReferenceDisplay.parts(draftMessageContext)
    : [];
  const hasOtherMessageContext =
    !!draftMessageContext?.modelText ||
    !!draftMessageContext?.displayParts.length;
  const queued = state.observation?.snapshot.queuedInputs ?? 0;
  const streamingControlsOnly = running && !bridge.enqueue;
  const selectedProfile =
    state.profiles?.saved.find((p) => p.id === state.profiles?.active) ??
    state.profiles?.choices.find((p) => p.id === state.profiles?.active);
  const modelCapacity =
    selectedProfile?.contextWindow ??
    (state.profiles?.active === null
      ? state.profiles.defaultContextWindow
      : undefined);
  const recordedContext = turn_activity.contextUsage(
    state.turnRecords,
    modelCapacity
  );
  const contextUsage = computeContextUsage(
    state.messages.map((message) => ({
      role: message.role,
      parts: [
        { type: "text", text: message.text },
        ...(message.activity ?? []).map((call) => ({
          type: "dynamic-tool",
          input: { name: call.title, arguments: call.input },
          output: call.output && {
            text: call.output.text,
            structured: call.output.structured,
          },
        })),
      ],
    })),
    recordedContext?.window,
    recordedContext?.tokens
  );
  return (
    <div className={`shrink-0 pt-3 pb-4 ${layout.contentInset}`}>
      {state.imageInput && (
        <input
          key={`png-${state.scope}-${queuedInputId ?? "draft"}`}
          ref={pngPicker}
          type="file"
          multiple={state.attachmentBatches}
          accept={
            state.attachmentBatches
              ? "image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif"
              : "image/png,.png"
          }
          aria-label="Select PNG"
          className="hidden"
          onChange={(event) => {
            const input = event.currentTarget;
            const files = Array.from(input.files ?? []);
            input.value = "";
            if (state.attachmentBatches) {
              void controller.pickTransferredAttachment(
                state.scope,
                files.map((file) => ({ kind: "file", file }))
              );
            } else if (files[0])
              void controller.pickAttachment(state.scope, "png", files[0]);
          }}
        />
      )}
      {(state.fileInput || state.fileReferenceInput) && (
        <input
          key={`file-${state.scope}-${queuedInputId ?? "draft"}`}
          ref={filePicker}
          type="file"
          multiple={state.attachmentBatches}
          aria-label="Select file to attach"
          className="hidden"
          onChange={(event) => {
            const input = event.currentTarget;
            const files = Array.from(input.files ?? []);
            input.value = "";
            void controller.pickTransferredAttachment(
              state.scope,
              files.map((file) => ({ kind: "file", file }))
            );
          }}
        />
      )}
      {!homeInput && state.attachmentReading && (
        <p role="status" className="text-muted-foreground px-1 pb-1 text-xs">
          Reading attachment…
        </p>
      )}
      {!homeInput &&
        state.attachmentDraft &&
        (state.attachmentDraft.error ||
          !(state.attachmentDraft.kind === "image"
            ? state.selectedImageInput
            : state.attachmentDraft.kind === "png"
              ? state.imageInput
              : state.attachmentDraft.kind === "file"
                ? state.fileInput
                : state.fileReferenceInput)) && (
          <p role="status" className="text-muted-foreground px-1 pb-1 text-xs">
            {state.attachmentDraft.error ??
              (state.attachmentDraft.kind === "png" ||
              state.attachmentDraft.kind === "image"
                ? "This connection cannot use the attached PNG. Remove it from this draft or use a compatible connection."
                : "This chat cannot inspect the attached file. Remove it to send the message by itself.")}
          </p>
        )}
      {state.attachmentNotice && (
        <p role="status" className="text-muted-foreground px-1 pb-1 text-xs">
          {state.attachmentNotice}
        </p>
      )}
      {controller.attachmentBatchProblem && (
        <p role="status" className="text-muted-foreground px-1 pb-1 text-xs">
          {controller.attachmentBatchProblem}
        </p>
      )}
      {(state.commandRunning === "fork" ||
        state.commandNotice ||
        controller.canRetryCompactionStart) && (
        <div className="flex items-center gap-2 px-1 pb-1 text-xs">
          <span role="status">
            {state.commandRunning === "fork"
              ? "Creating fork…"
              : state.commandNotice}
          </span>
          {controller.canRetryCompactionStart && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => void controller.retryCompactionStart()}
            >
              Retry compaction
            </Button>
          )}
          {state.commandFork && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => void controller.select(state.commandFork)}
            >
              Open fork
            </Button>
          )}
        </div>
      )}
      <NativeComposerTray
        controller={controller}
        view={state}
        renderOutgoingStatus={renderOutgoingStatus}
      />
      {/* Draft binding and submissionScope handle chat changes. Keep the
            composer mounted so model reattachment preserves its popovers. */}
      <AgentComposer
        access={{
          // Side chats inherit access on open. They cannot read or change
          // that captured mode, so the fallback label would be misleading.
          hidden: controller.fixedSession,
          mode: controller.composerPermissionMode,
          loading:
            state.permissionModeLoading ||
            (!state.scope &&
              !!initialSession &&
              !recovery &&
              controller.supportsPermissionModeRead),
          available: state.permissionModeAvailable,
          fullAccess: state.permissionMode?.available.includes("full_access"),
          automaticReview: state.permissionMode
            ? state.permissionMode.available.includes("approve_for_me")
            : state.draftAutomaticReviewAvailable &&
              state.permissionModeAvailable,
          uncertain: state.permissionModeUncertain,
          onRetry: () => void controller.checkPermissionMode(),
          busy:
            !!queueEdit ||
            state.permissionModeBusy ||
            state.loading ||
            state.acting ||
            state.submitting ||
            state.profileBusy,
          error: state.permissionModeError,
          onChange: (mode) => void controller.selectPermissionMode(mode),
        }}
        draft={controller.composerDraft()}
        history={{
          previous: controller.previousComposerPrompts,
          beforeRecall: controller.recallQueuedPrompt,
          recallBlockedMessage: "This queued message can’t be recalled.",
          attachments: controller.composerHistoryAttachments(state.scope),
          disabled:
            !!homeInput ||
            !!state.draftMessageContext ||
            state.attachmentReading ||
            !!state.attachmentDraft?.error ||
            state.goalIntent ||
            !!state.connectionRecovery ||
            state.loading,
        }}
        prediction={prediction}
        editing={
          queueEdit
            ? {
                id: `${state.selected}:${queueEdit.checkoutId ?? queueEdit.inputId}`,
                text: queueEdit.text,
                savedDocument: queueEdit.savedDocument,
                onWrite: queueEdit.checkoutId
                  ? (document) =>
                      controller.keepQueueEditDocument(
                        queueEdit.checkoutId!,
                        document
                      )
                  : undefined,
                onCancel: () => controller.closeQueueDraft(),
              }
            : undefined
        }
        readOnly={
          controller.composerHandoffBlocked ||
          (!!queueEdit &&
            (state.acting ||
              unconfirmedQueueChange ||
              !!state.connectionRecovery))
        }
        autofocus={autofocus}
        catalog={catalog}
        onSkillMenuOpen={skillMenu.refresh}
        commands={
          queueEdit
            ? []
            : controller.composerCommands.map((id) => ({
                id,
                run: () => controller.runComposerCommand(id),
                ...(id === "compact" &&
                  controller.supportsCompactionStart && {
                    dispatch: () => controller.dispatchCompaction(),
                  }),
              }))
        }
        attachments={
          queueEdit ? (
            queueCards?.length || queueEdit.displayParts?.length ? (
              <>
                {queueEdit.displayParts?.length ? (
                  <MessageContextParts parts={queueEdit.displayParts} />
                ) : null}
                {queueCards?.map((entry) => (
                  <NativeAttachmentCard
                    key={entry.id}
                    name={entry.card.name}
                    size={entry.card.size}
                    mimeType={entry.card.mimeType}
                    png={false}
                    preview={AttachmentBatch.preview(entry)}
                    video={entry.card.preview}
                    queuedPreview={
                      entry.card.previewId
                        ? {
                            inputId: queueEdit.inputId,
                            previewId: entry.card.previewId,
                            read: controller.readQueuedAttachmentPreview,
                          }
                        : undefined
                    }
                    onRemove={
                      canStageQueuedAttachment
                        ? () =>
                            controller.removeAttachmentEntry(
                              state.scope,
                              entry.id
                            )
                        : undefined
                    }
                  />
                ))}
              </>
            ) : null
          ) : (
            !homeInput &&
            (state.draftMessageContext ||
              (state.attachmentDraft && !state.attachmentReading) ||
              state.batchAttachments?.length) && (
              <>
                {state.draftMessageContext && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {draftDisplayParts.length ? (
                      <MessageContextParts
                        parts={draftDisplayParts}
                        onRemoveLibraryReference={
                          controller.canRemoveLibraryReferences
                            ? (id) =>
                                controller.removeLibraryReference(
                                  state.scope,
                                  id
                                )
                            : undefined
                        }
                      />
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        Message context
                      </span>
                    )}
                    {hasOtherMessageContext && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Remove message context"
                        disabled={!controller.canRemoveMessageContext}
                        onClick={() =>
                          controller.removeMessageContext(state.scope)
                        }
                      >
                        <XIcon className="size-3.5" />
                      </Button>
                    )}
                  </div>
                )}
                {state.batchAttachments?.map((entry) => (
                  <NativeAttachmentCard
                    key={entry.id}
                    name={entry.card.name}
                    size={entry.card.size}
                    mimeType={entry.card.mimeType}
                    png={false}
                    preview={AttachmentBatch.preview(entry)}
                    video={entry.card.preview}
                    onRemove={() =>
                      controller.removeAttachmentEntry(state.scope, entry.id)
                    }
                  />
                ))}
                {state.attachmentDraft && !state.attachmentReading && (
                  <NativeAttachmentCard
                    name={state.attachmentDraft.name}
                    size={state.attachmentDraft.size}
                    png={state.attachmentDraft.kind === "png"}
                    preview={attachmentPreview}
                    mimeType={state.attachmentDraft.mimeType}
                    video={state.attachmentDraft.preview}
                    onRemove={() => controller.removeAttachment(state.scope)}
                  />
                )}
              </>
            )
          )
        }
        allowEmptySubmit={
          queueEdit
            ? (queuedEditHasContent ?? !!queueEdit.allowEmpty)
            : controller.canSubmitWithoutText
        }
        selectionLabel={queueEdit ? undefined : editorSelection}
        onClearSelection={controller.clearComposerEditorSelection}
        onAttachmentTransfer={onAttachmentTransfer}
        awaitSubmission
        onCapture={
          followUp?.onCapture ??
          ((text, document, skills) =>
            controller.canSubmitOptimistically(text, skills)
              ? controller.submitOptimistically(
                  text,
                  state.scope,
                  document,
                  skills
                )
              : undefined)
        }
        canSubmit={
          queueEdit
            ? !state.acting &&
              !state.queueEditRecovery &&
              !state.queueLoading &&
              !state.attachmentReading &&
              !queueEntries?.some(({ input }) => !input) &&
              !state.connectionRecovery
            : !homeInput &&
              (followUp?.canSubmit ?? controller.canSubmit) &&
              (!state.goalIntent || controller.canStartGoal)
        }
        busy={!!turn}
        submitting={state.submitting}
        isStreaming={streamingControlsOnly}
        emptyAction={
          resumable || (pausing && !(goalTurn && state.goal?.goal?.paused))
            ? {
                label: "Resume",
                icon: <PlayIcon className="size-3.5 fill-current" />,
                onClick: () => void controller.resumeTurn(),
              }
            : state.acting
              ? undefined
              : running && !turn?.paused
                ? {
                    label: "Pause",
                    icon: <SquareIcon className="size-3 fill-current" />,
                    onClick: () => void controller.control("pause"),
                    confirmWithEscape: true,
                  }
                : controller.canResumeQueue && queued > 0 && !state.acting
                  ? {
                      label: "Resume queue",
                      icon: <PlayIcon className="size-3.5 fill-current" />,
                      onClick: () =>
                        void controller.editQueue({ action: "resume" }),
                    }
                  : undefined
        }
        activeTurnId={turn?.turnId}
        submissionScope={state.scope}
        draftRef={draft}
        onSubmit={(text, document, skills) =>
          controller.submitFromComposer(
            text,
            state.scope,
            queuedInputId,
            queuedEditHasContent,
            document,
            skills
          )
        }
        onStop={() => void controller.control("stop")}
        actions={{
          files:
            state.fileInput || state.fileReferenceInput
              ? {
                  disabled: queueEdit
                    ? !canStageQueuedAttachment
                    : !!homeInput ||
                      state.goalIntent ||
                      !(
                        controller.canAttach("file") ||
                        controller.canAttach("reference")
                      ),
                  onSelect: () => filePicker.current?.click(),
                }
              : undefined,
          image: state.imageInput
            ? {
                disabled: queueEdit
                  ? !canStageQueuedAttachment
                  : !!homeInput ||
                    state.goalIntent ||
                    !controller.canAttach("png"),
                onSelect: () => pngPicker.current?.click(),
              }
            : undefined,
          library: canPickLibrary
            ? {
                disabled: !!homeInput || state.acting || state.goalIntent,
                onSelect: () => setLibraryScope(state.scope),
              }
            : undefined,
          goal: {
            active: !queueEdit && state.goalIntent,
            offered: !!bridge.startGoal && controller.offers("goals"),
            disabled: !!queueEdit || state.acting || !controller.canStartGoal,
            removeDisabled: state.acting,
            onChange: (active) => controller.selectGoalIntent(active),
          },
          plan: {
            active: !queueEdit && state.operatingRegime === "plan",
            offered: !!bridge.submitInRegime,
            disabled: !!queueEdit || state.acting,
            onChange: (active) =>
              controller.selectOperatingRegime(active ? "plan" : "act"),
          },
        }}
        modelLeading={<ContextMeter usage={contextUsage} />}
        model={{
          ...(!controller.fixedSession && {
            subscription: {
              notice: controller.subscriptionRecovery,
              progress: state.subscriptionProgress,
              reconnected:
                state.subscriptionReconnected && !state.connectionRecovery,
            },
          }),
          profiles: state.profiles,
          loading: awaitingProfiles || selectionRead === "loading",
          initialError: modelReadError,
          defaultUnavailable: !!recovery || selectionRead === "unavailable",
          busy:
            !!queueEdit ||
            state.profileBusy ||
            state.connectionRecovery === "reconnecting" ||
            state.acting ||
            state.permissionModeBusy,
          onSelect:
            bridge.selectProfile && !controller.fixedSession
              ? async (selection) => {
                  if (recovery) {
                    if (await controller.selectConnection(selection))
                      recovery.connected(selection);
                  } else await controller.selectProfile(selection);
                }
              : undefined,
          onRefresh: () => {
            if (selectionRead === "failed")
              void controller.select(state.selected, { reattach: true });
            void controller.readProfiles();
          },
          refreshError: state.profileReadError,
          effort: state.effort,
          speed:
            bridge.turnCapabilities &&
            !controller.fixedSession &&
            !state.goalIntent
              ? {
                  value: state.speed,
                  capabilities: state.turnCapabilities,
                  onChange: (speed) => controller.selectSpeed(speed),
                  refresh: () => void controller.refreshTurnCapabilities(),
                }
              : undefined,
          ultraAvailable: controller.ultraAvailability,
          ultraOffered: controller.offers("delegation"),
          goal: state.goalIntent,
          onEffort: recovery
            ? undefined
            : (effort) => controller.selectEffort(effort),
        }}
      />
      {canPickLibrary && libraryScope === state.scope && (
        <AgentLibraryAttachmentPicker
          open
          referenceMode={state.libraryReferencesInput}
          error={state.libraryReferencesInput ? state.attachmentNotice : null}
          loadPage={libraryRequestSource?.loadPage}
          onOpenChange={(open) => {
            if (!open) setLibraryScope(null);
          }}
          onAttach={(pins) => {
            if (state.libraryReferencesInput) {
              const references = DesktopLibrary.parseReferences(pins);
              return references
                ? controller.pickLibraryReferences(state.scope, references)
                : false;
            }
            const [pin] = pins;
            if (!pin) return;
            const readPng = libraryRequestSource?.readPng ?? readLibraryPng;
            const name = `Library: ${pin.title}`;
            void controller.pickLibraryImage(state.scope, name, (maxBytes) =>
              readPng(pin.id, maxBytes)
            );
          }}
        />
      )}
      {librarySelection &&
        libraryRequest?.scope === state.scope &&
        libraryRequest.selectionId === librarySelection.selectionId && (
          <AgentLibraryAttachmentPicker
            key={librarySelection.selectionId}
            open
            referenceMode={librarySelection.references}
            loadPage={libraryRequestSource?.loadPage}
            onOpenChange={(open) => {
              if (!open) onDismissLibraryRequest();
            }}
            onAttach={(pins) => {
              if (librarySelection.references) {
                const references = DesktopLibrary.parseReferences(pins);
                return references
                  ? controller.answerLibrarySelection(
                      librarySelection.selectionId,
                      { references }
                    )
                  : false;
              }
              const [pin] = pins;
              if (pin)
                return controller.answerLibrarySelection(
                  librarySelection.selectionId,
                  {
                    id: pin.id,
                    readPng: (maxBytes) =>
                      (libraryRequestSource?.readPng ?? readLibraryPng)(
                        pin.id,
                        maxBytes
                      ),
                  }
                );
            }}
            request={{
              initialQuery: librarySelection.initialSearchQuery,
              busy: state.acting,
              error: state.librarySelectionError,
              skip: () => {
                void controller.answerLibrarySelection(
                  librarySelection.selectionId,
                  "skip"
                );
              },
              retry: state.librarySelectionRetry
                ? () => {
                    void controller.answerLibrarySelection(
                      librarySelection.selectionId,
                      "retry"
                    );
                  }
                : undefined,
            }}
          />
        )}
    </div>
  );
}

async function readLibraryPng(
  id: string,
  maxBytes: number
): Promise<ArrayBuffer> {
  const source = await DesktopLibraryClient.attachment(id);
  if (!source) throw new Error("library_image_unavailable");
  return encodeLibraryPng(source, maxBytes);
}
