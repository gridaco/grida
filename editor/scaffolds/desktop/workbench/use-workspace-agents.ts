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
import { useAgentPreference } from "../shared/agent-preference";
import { handoffChat } from "./chat-workbench-handoff";
import type { ChatAgent, OtherChat } from "./chat-agents";

type Route = {
  index: AcpIndex;
  session?: string | null;
  detach?: { agent: ChatAgent; id: string | null };
};
type Listing = Partial<
  Pick<ChatNavigation, "index" | "onIndexChange" | "listGrida">
>;

/** Metadata refreshes never attach to a conversation. A newer navigation or
 * unmount wins over an in-flight history request. */
function useAgentHistory(placement: Listing | undefined) {
  const preference = useAgentPreference();
  // The store retains the last successful snapshot across a failed refresh.
  // While the first read is unavailable keep saved chats usable.
  const preferenceError = !preference.agents.length
    ? preference.error
    : undefined;
  const [route, setRoute] = useState<Route>();
  const [nativeChats, setNativeChats] = useState<OtherChat[]>([]);
  const [error, setError] = useState(false);
  const [historyError, setHistoryError] = useState<string>();
  const [changing, setChanging] = useState(false);
  const generation = useRef(0);
  const historyRetry = useRef<number>(undefined);
  const moving = useRef(false);
  const indexChanged = useRef(false);
  const local = route?.index.grida === false;
  const starting = route?.index.gridaStarting;
  const missing =
    route?.index.grida && route.index.agents.some((a) => !a.available);

  const loadHistory = useCallback(
    (index: AcpIndex, current: () => boolean) => {
      window.clearTimeout(historyRetry.current);
      setHistoryError(undefined);
      const list = placement?.listGrida;
      if (!list || index.grida) return;
      // The native catalog can still be starting when the local chat mounts.
      // Retry this read once. Changing owners invalidates the pending read.
      const read = async (retry: boolean) => {
        if (!current()) return;
        try {
          const chats = await list();
          if (!current()) return;
          setHistoryError(undefined);
          setNativeChats(chats.map((row) => ({ ...row, agent: "grida" })));
        } catch {
          if (!current()) return;
          setNativeChats([]);
          setHistoryError("Couldn’t load Grida chats.");
          if (retry)
            historyRetry.current = window.setTimeout(
              () => void read(false),
              2000
            );
        }
      };
      void read(true);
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
        loadHistory(index, current);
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
    // A Grida pane receives only a signal that the local catalog changed.
    // Subscribe before reading, and recheck events racing a window handoff.
    const unsubscribe = placement?.onIndexChange?.(() => {
      if (moving.current) indexChanged.current = true;
      else refresh();
    });
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      unsubscribe?.();
      indexChanged.current = false;
      window.removeEventListener("focus", refresh);
      window.clearTimeout(historyRetry.current);
      generation.current++;
    };
  }, [placement, refresh]);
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
          loadHistory(next.index, current);
        }
      } catch {
        if (current())
          toast.error(
            "Couldn’t switch chats. Your current chat is still open."
          );
      } finally {
        moving.current = false;
        if (current()) {
          setChanging(false);
          if (indexChanged.current) {
            indexChanged.current = false;
            refresh();
          }
        }
      }
    },
    [loadHistory, refresh]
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
    preferenceReady: preference.ready,
    newChatBlocked: !preference.ready || !!preferenceError,
    preferred:
      preference.enabled && preference.ready && !preferenceError
        ? preference.agent
        : undefined,
    setRoute,
    archives,
    historyError: preferenceError ?? historyError,
  };
}

export function useDetachedAgents(navigation: ChatNavigation | undefined) {
  const {
    route,
    navigate,
    others,
    refresh,
    newChatBlocked,
    preferred,
    changing,
    archives,
    historyError,
  } = useAgentHistory(navigation);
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
            newChatBlocked,
            preferred,
            changing,
            open,
            archives,
            historyError,
          }
        : null,
    [
      route,
      others,
      refresh,
      newChatBlocked,
      preferred,
      changing,
      open,
      archives,
      historyError,
    ]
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
    preferenceReady,
    navigate,
    others,
    refresh,
    newChatBlocked,
    preferred,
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
        const index = await handoffChat(
          surfaceHost,
          { agent, id, from: from ?? chatId },
          handoff,
          current
        );
        if (!index) return;
        return {
          index,
          session: agent === "grida" ? id : undefined,
          detach: options?.detached
            ? { agent, id: agent === "grida" ? id : index.chatId }
            : undefined,
        };
      });
    },
    [placement, chatId, showMainChat, surfaceHost, navigate]
  );
  useEffect(() => placement?.onChoose?.(setRequest), [placement]);
  const handledFocus = useRef<string | undefined>(undefined);
  const focus = route?.index.focus;
  useEffect(() => {
    if (
      !focus ||
      !showMainChat ||
      !route ||
      changing ||
      !bridge ||
      focus.token === handledFocus.current
    )
      return;
    handledFocus.current = focus.token;
    // Local-to-local selection goes through the same workbench confirmation
    // as the sidebar. Only a change of owner needs the pane handoff.
    if (!route.index.grida && focus.agent !== "grida" && focus.id) {
      const id = focus.id;
      void navigate(async () => {
        await bridge.dispatch({ type: "open", id });
        if (placement?.index) return { index: await placement.index() };
      });
    } else if (route.index.grida !== (focus.agent === "grida")) {
      open(focus.agent, focus.id, undefined, { detached: focus.detached });
    }
  }, [focus, showMainChat, route, changing, bridge, placement, navigate, open]);
  useEffect(() => {
    if (!request || !showMainChat || !chatId || changing) return;
    setRequest(undefined);
    // A concurrent index refresh may already have observed the handoff.
    // Reopen the pop-out without asking Main to move the same chat twice.
    const grida = request.agent === "grida";
    if (route && route.index.grida === grida) {
      if (
        grida
          ? route.session === request.id
          : route.index.agent === request.agent &&
            (!request.id || request.id === chatId)
      ) {
        const detach = {
          agent: request.agent,
          id: grida ? request.id : chatId,
        };
        setRoute((current) => current && { ...current, detach });
      }
      return;
    }
    open(request.agent, request.id, request.from, { detached: true });
  }, [request, chatId, showMainChat, changing, open, route, setRoute]);
  // Restore the detached placement only after the new controller is ready.
  // A failed or cancelled open leaves a fully usable chat in the workspace.
  const finishDetach = useCallback(
    () => setRoute((r) => (r?.detach ? { ...r, detach: undefined } : r)),
    [setRoute]
  );
  const detach = route?.detach;
  // Only the visible window may apply a preference to an empty draft.
  // Main publishes the return before delivering the popup's destination.
  // Keep the preference it handled across that intervening workspace mount.
  const [detachedAgent, setDetachedAgent] = useState<ChatAgent>();
  useEffect(() => {
    if (!showMainChat || request || detach) setDetachedAgent(preferred);
    else if (detachedAgent !== preferred) setDetachedAgent(undefined);
  }, [showMainChat, request, detach, preferred, detachedAgent]);
  const returning =
    !showMainChat ||
    !!focus ||
    !!request ||
    (!!detachedAgent && detachedAgent === preferred);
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
        newChatBlocked,
        preferred,
        returning,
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
      newChatBlocked,
      preferred,
      returning,
      changing,
      open,
      finishDetach,
      archives,
      historyError,
    ]
  );
  // The initial index can arrive before the saved default. Don't mount a
  // provisional workspace composer with the preference store's fallback.
  return {
    error,
    session: route?.session,
    host: preferenceReady ? host : undefined,
  };
}
