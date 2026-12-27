"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { NATIVE_CHAT_MAX_ATTACHMENTS } from "@grida/desktop-bridge";
import { toast } from "sonner";
import type { ComposerCatalog } from "@/kits/composer";
import type {
  AcpAgent,
  AcpHomeBridge,
  AcpIndex,
} from "@/lib/agent-chat/acp-contract";
import type { ComposerDrafts } from "@/lib/agent-chat/composer-drafts";
import type { Workspace } from "@/lib/desktop/bridge";
import { AgentComposerLayout } from "../shared/agent-composer";
import type { AgentComposerDraft } from "../shared/agent-composer-input";
import { ContextMeter } from "../shared/context-meter";
import {
  planAction,
  planMode,
  useAcpAccess,
  type AcpSettingsController,
} from "../workbench/acp-access";
import { AcpChatController } from "../workbench/acp-chat-controller";
import { AcpModelPicker } from "../workbench/acp-model-picker";
import type { ChatAgent } from "../workbench/chat-agents";
import { HomeLocalSettings } from "./home-local-settings";

export function useHomeAgents() {
  const bridge =
    typeof window === "undefined"
      ? undefined
      : (window as Window & { gridaLocalAgents?: AcpHomeBridge })
          .gridaLocalAgents;
  const [agent, choose] = useState<ChatAgent>("grida");
  const [agents, setAgents] = useState<AcpIndex["agents"]>([]);
  const revision = useRef(0);
  const refresh = useCallback(() => {
    if (!bridge) return;
    const current = ++revision.current;
    void bridge.agents().then(
      (available) => {
        if (current === revision.current) setAgents(available);
      },
      () => {
        // A discovery error must not replace an in-progress local draft.
        // Focus or reopening the picker retries the lookup.
      }
    );
  }, [bridge]);
  useEffect(() => {
    if (!bridge) return;
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      ++revision.current;
      window.removeEventListener("focus", refresh);
    };
  }, [bridge, refresh]);
  return { agent, choose, agents, bridge, refresh };
}

export function explainLocalFiles() {
  toast.info("Use + → Files or @ to add files from this project.");
}

type Options = {
  settings: HomeLocalSettings;
  selection: HomeLocalSettings.Selection;
};

/** Key by destination and agent. The editor owns a separate draft and never
 * inherits Grida's provider, staged attachments or full-access approval. */
export function HomeLocalComposer({
  bridge,
  agent,
  agents,
  destination,
  drafts,
  editing,
  searchMentions,
  busy,
  submitting,
  setSubmitting,
  onOpen,
  reportError,
}: {
  bridge: AcpHomeBridge;
  agent: AcpAgent;
  agents: AcpIndex["agents"];
  destination: Workspace | null;
  drafts: ComposerDrafts;
  editing: RefObject<AgentComposerDraft | null>;
  searchMentions: ComposerCatalog["searchMentions"];
  busy: boolean;
  submitting: boolean;
  setSubmitting: (busy: boolean) => void;
  onOpen: (workspace: Workspace) => void;
  reportError: (error: unknown) => void;
}) {
  const workspaceId = destination?.id;
  const chatId = JSON.stringify(["home", agent, workspaceId]);
  // Preserve the draft across visits. Responses from an earlier visit,
  // even to the same project and agent, cannot modify the new editor.
  const draft = useMemo(
    () => ({ key: chatId, store: drafts, bindingRevision: Symbol() }),
    [chatId, drafts]
  );
  const [options, setOptions] = useState<Options>();
  const [error, setError] = useState<string>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!workspaceId) return;
    let current = true;
    setError(undefined);
    void bridge.preview(workspaceId, agent).then(
      (preview) => {
        if (!current) return;
        const settings = new HomeLocalSettings(agent, preview);
        setOptions({ settings, selection: settings.preview });
      },
      () => {
        if (current) setError("Couldn’t load models.");
      }
    );
    return () => {
      current = false;
    };
  }, [bridge, workspaceId, agent, attempt]);

  const available = agents.some(
    (entry) => entry.agent === agent && entry.available
  );
  useEffect(() => {
    if (!available || !error) return;
    const refresh = () => retry((value) => value + 1);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [available, error]);
  const state: AcpChatController.Snapshot = {
    pending: busy ? "send" : undefined,
    error,
  };
  const view = {
    ...options?.selection,
    agent,
    agents,
    chatId,
    workspace: destination?.name ?? "",
    chats: [],
    status: "idle" as const,
    loadingModels: !!workspaceId && !options && !error,
  };
  const controller: AcpSettingsController = {
    dispatch(action) {
      if (busy || !("chatId" in action) || action.chatId !== chatId) return;
      if (action.type === "prepare") {
        if (!options?.selection.models) retry((value) => value + 1);
        return;
      }
      setOptions(
        (current) =>
          current && {
            settings: current.settings,
            selection: current.settings.select(current.selection, action),
          }
      );
    },
  };
  const { access, confirmation } = useAcpAccess(controller, state, view);
  const plan = planMode(view);
  function choosePlan(active: boolean) {
    controller.dispatch(planAction(view, active));
    editing.current?.focus();
  }
  const catalog = useMemo<ComposerCatalog>(
    () => ({
      commands: [],
      mentions: [],
      searchMentions,
    }),
    [searchMentions]
  );
  const [picking, setPicking] = useState(false);

  async function addFiles() {
    if (!workspaceId || picking || busy) return;
    const document = JSON.stringify(editing.current?.readDraftDocument(draft));
    if (document === undefined) return;
    const current = () =>
      JSON.stringify(editing.current?.readDraftDocument(draft)) === document;
    setPicking(true);
    try {
      const paths = await bridge.pickFiles(workspaceId);
      if (!current()) return;
      const references = paths.map((path) => ({ kind: "file" as const, path }));
      if (
        paths.length &&
        !editing.current?.appendWorkspaceMentions?.(references)
      )
        toast.error("Couldn’t add the selected files to this draft.");
    } catch {
      if (current())
        toast.error(
          "Choose up to " +
            NATIVE_CHAT_MAX_ATTACHMENTS +
            " available files in this project."
        );
    } finally {
      setPicking(false);
      if (editing.current?.readDraftDocument(draft) !== undefined)
        editing.current.focus();
    }
  }

  return (
    <>
      {confirmation}
      <AgentComposerLayout
        autofocus
        draft={draft}
        draftRef={editing}
        submissionScope={chatId}
        catalog={catalog}
        history={{ previous: () => [], retainSent: true, disabled: busy }}
        isStreaming={false}
        onStop={() => {}}
        onAttachmentTransfer={explainLocalFiles}
        allowEmptySubmit
        emptySubmitLabel="Open workspace"
        awaitSubmission
        readOnly={submitting || !destination}
        submitting={submitting}
        canSubmit={!busy && !picking && available && !!destination}
        onSubmit={async (text) => {
          if (!destination || !available)
            throw new Error("Choose an available agent and workspace.");
          if (AcpChatController.tooLong(text))
            throw new Error(
              "Shorten this message to 64 KiB or less to send it."
            );
          setSubmitting(true);
          try {
            await bridge.start(
              destination.id,
              agent,
              text,
              options?.settings.choices(options.selection)
            );
            onOpen(destination);
          } finally {
            setSubmitting(false);
          }
        }}
        onSubmitError={reportError}
        access={access}
        actions={{
          files: {
            disabled: busy || picking || !workspaceId,
            onSelect: () => void addFiles(),
          },
          plan: plan
            ? { active: plan === "plan", disabled: busy, onChange: choosePlan }
            : undefined,
        }}
        commandActions={
          plan
            ? [
                {
                  id: "plan",
                  title: "plan",
                  description: "Plan before making changes",
                  standalone: true,
                  run: () => choosePlan(true),
                },
              ]
            : undefined
        }
        onCommandSelect={({ id }) => {
          if (id !== "plan" || !plan) return false;
          choosePlan(true);
          return true;
        }}
        modelLeading={<ContextMeter usage={undefined} quota={view.quota} />}
        modelPicker={
          <AcpModelPicker controller={controller} state={state} view={view} />
        }
      />
    </>
  );
}
