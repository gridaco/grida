"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type {
  AcpBridge,
  AcpIndex,
  ChatDestination,
  ChatNavigation,
} from "@/lib/agent-chat/acp-contract";
import { WorkspaceMention } from "@/kits/composer/workspace-mention";
import type { AgentPaneProps } from "./agent-pane";
import type { ChatAgent, OtherChat } from "./chat-agents";

type Route = {
  index: AcpIndex;
  session?: string | null;
  detach?: { agent: ChatAgent; id: string | null };
};
type Listing = Partial<Pick<ChatNavigation, "index" | "listGrida">>;

/** Metadata refreshes never attach to a conversation. A newer navigation or
 * unmount wins over an in-flight history request. */
function useAgentHistory(placement: Listing | undefined) {
  const [route, setRoute] = useState<Route>();
  const [nativeChats, setNativeChats] = useState<OtherChat[]>([]);
  const [error, setError] = useState(false);
  const [historyError, setHistoryError] = useState<string>();
  const [changing, setChanging] = useState(false);
  const generation = useRef(0);
  const moving = useRef(false);
  const local = route?.index.grida === false;
  const starting = route?.index.gridaStarting;
  const missing =
    route?.index.grida && route.index.agents.some((a) => !a.available);

  const loadHistory = useCallback(
    async (index: AcpIndex, current: () => boolean) => {
      setHistoryError(undefined);
      if (!placement?.listGrida || index.grida) return;
      try {
        const chats = await placement.listGrida();
        if (current())
          setNativeChats(chats.map((row) => ({ ...row, agent: "grida" })));
      } catch {
        if (!current()) return;
        setNativeChats([]);
        setHistoryError("Couldn’t load Grida chats.");
      }
    },
    [placement]
  );
  const refresh = useCallback(() => {
    if (!placement?.index || moving.current) return;
    const revision = ++generation.current;
    const current = () => revision === generation.current;
    void placement.index().then(
      (index) => {
        if (!current()) return;
        setError(false);
        setRoute((previous) => ({ ...previous, index }));
        void loadHistory(index, current);
      },
      () => {
        if (current()) {
          setError(true);
          setHistoryError("Couldn’t refresh chat history.");
        }
      }
    );
  }, [placement, loadHistory]);
  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      generation.current++;
    };
  }, [refresh]);
  useEffect(() => {
    if (!starting && !missing && !error) return;
    const timer = window.setInterval(
      () => {
        if (!document.hidden) refresh();
      },
      starting ? 2000 : 5000
    );
    return () => window.clearInterval(timer);
  }, [starting, missing, error, refresh]);
  const others = useMemo<OtherChat[]>(
    () =>
      local
        ? nativeChats
        : (route?.index.chats ?? [])
            .filter((row) => !row.archived && row.title)
            .map((row) => ({
              ...row,
              title: WorkspaceMention.previewText(row.title),
            })),
    [local, route?.index.chats, nativeChats]
  );

  const navigate = useCallback(
    async (action: (current: () => boolean) => Promise<Route | void>) => {
      if (moving.current) return;
      const revision = ++generation.current;
      const current = () => revision === generation.current;
      moving.current = true;
      setChanging(true);
      try {
        const next = await action(current);
        if (current() && next) {
          setRoute(next);
          void loadHistory(next.index, current);
        }
      } catch {
        if (current())
          toast.error(
            "Couldn’t switch chats. Your current chat is still open."
          );
      } finally {
        moving.current = false;
        if (current()) setChanging(false);
      }
    },
    [loadHistory]
  );
  const archives = useCallback(async () => {
    if (!placement?.index || !placement.listGrida)
      throw Error("History unavailable");
    const [index, grida] = await Promise.allSettled([
      placement.index(),
      placement.listGrida(true),
    ]);
    if (index.status === "rejected" && grida.status === "rejected")
      throw Error("History unavailable");
    const rows: OtherChat[] = [];
    if (index.status === "fulfilled") {
      for (const row of index.value.chats) {
        if (row.archived)
          rows.push({
            ...row,
            title: WorkspaceMention.previewText(row.title) || "New chat",
          });
      }
    }
    if (grida.status === "fulfilled") {
      for (const row of grida.value) rows.push({ ...row, agent: "grida" });
    }
    return {
      rows,
      warning:
        index.status === "rejected"
          ? "Couldn’t load local archives."
          : grida.status === "rejected"
            ? "Couldn’t load Grida archives."
            : undefined,
    };
  }, [placement]);
  return {
    route,
    error,
    navigate,
    others,
    refresh,
    changing,
    setRoute,
    archives,
    historyError,
  };
}

export function useDetachedAgents(navigation: ChatNavigation | undefined) {
  const { route, navigate, others, refresh, changing, archives, historyError } =
    useAgentHistory(navigation);
  const open = useCallback(
    (
      agent: ChatAgent,
      id: string | null,
      from?: string,
      options?: { archived?: boolean }
    ) => {
      if (navigation)
        void navigate(() =>
          navigation.choose({ agent, id, from, archived: options?.archived })
        );
    },
    [navigation, navigate]
  );
  return useMemo(
    () =>
      route
        ? {
            index: route.index,
            hosted: false,
            others,
            refresh,
            changing,
            open,
            archives,
            historyError,
          }
        : null,
    [route, others, refresh, changing, open, archives, historyError]
  );
}

// (see test/desktop-agent-chat-agent-choice.md)
/** Only the presented agent owns the composer, editor selection and workbench.
 * The other source offers history metadata without attaching to a session. */
export function useWorkspaceAgents(
  props: AgentPaneProps,
  bridge: AcpBridge | undefined
) {
  const placement =
    bridge?.window?.role === "workspace" ? bridge.window : undefined;
  const { showMainChat = true, surfaceHost } = props;
  const {
    route,
    error,
    navigate,
    others,
    refresh,
    changing,
    setRoute,
    archives,
    historyError,
  } = useAgentHistory(placement);
  const [request, setRequest] = useState<ChatDestination>();
  const chatId = route?.index.chatId;
  const open = useCallback(
    (
      agent: ChatAgent,
      id: string | null,
      from?: string,
      options?: { archived?: boolean; detached?: boolean }
    ) => {
      const handoff = placement?.handoff;
      if (!handoff || !chatId || !showMainChat) return;
      void navigate(async (current) => {
        try {
          const allowed = await surfaceHost?.beforeWorkbenchChange?.(
            current,
            id ? { kind: "chat", id } : undefined
          );
          if (allowed === false || !current()) return;
          const index = await handoff(
            agent === "grida"
              ? { type: "grida", chatId: from ?? chatId }
              : id
                ? { type: "open", id }
                : { type: "draft", agent }
          );
          return {
            index,
            session: agent === "grida" ? id : undefined,
            detach: options?.detached
              ? { agent, id: agent === "grida" ? id : index.chatId }
              : undefined,
          };
        } catch (error) {
          if (current()) surfaceHost?.cancelWorkbenchChange?.();
          throw error;
        }
      });
    },
    [placement, chatId, showMainChat, surfaceHost, navigate]
  );
  useEffect(() => placement?.onChoose?.(setRequest), [placement]);
  useEffect(() => {
    if (!request || !showMainChat || !chatId || changing) return;
    setRequest(undefined);
    open(request.agent, request.id, request.from, { detached: true });
  }, [request, chatId, showMainChat, changing, open]);
  // Restore the detached placement only after the new controller is ready.
  // A failed or cancelled open leaves a fully usable chat in the workspace.
  const finishDetach = useCallback(
    () => setRoute((r) => (r?.detach ? { ...r, detach: undefined } : r)),
    [setRoute]
  );
  const detach = route?.detach;
  useEffect(() => {
    if (!detach) return;
    const timer = window.setTimeout(finishDetach, 15000);
    return () => window.clearTimeout(timer);
  }, [detach, finishDetach]);
  const host = useMemo(
    () =>
      route && {
        index: route.index,
        hosted: false,
        others,
        refresh,
        changing,
        open,
        archives,
        historyError,
        newGrida: route.session === null,
        detach: route.detach,
        finishDetach,
      },
    [
      route,
      others,
      refresh,
      changing,
      open,
      finishDetach,
      archives,
      historyError,
    ]
  );
  return { error, session: route?.session, host };
}
