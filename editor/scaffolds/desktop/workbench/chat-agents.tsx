"use client";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { AcpAgent, AcpIndex } from "@/lib/agent-chat/acp-contract";
import type { ChatAgent } from "../shared/composer-agent";
export { names, AgentMark, type ChatAgent } from "../shared/composer-agent";

export type OtherChat = {
  id: string;
  agent: ChatAgent;
  title: string;
  unread?: boolean;
  updatedAtMs?: number;
  running?: boolean;
  inputNeeded?: boolean;
};
type Host = {
  index: AcpIndex;
  changing: boolean;
  preferred?: ChatAgent;
  newChatBlocked?: boolean;
  returning?: boolean;
  hosted?: boolean;
  newGrida?: boolean;
  detach?: { agent: ChatAgent; id: string | null };
  finishDetach?: () => void;
  others: readonly OtherChat[];
  refresh: () => void;
  historyError?: string;
  archives?: () => Promise<{ rows: OtherChat[]; warning?: string }>;
  open: (
    agent: ChatAgent,
    id: string | null,
    from?: string,
    options?: { archived?: boolean }
  ) => void;
};
export const ChatAgents = createContext<Host | null>(null);
export const useChatAgents = () => useContext(ChatAgents);

type DraftStatus = "pending" | "empty" | "owned";
/** Apply the preference once at startup and once per actual change. A
 * preference change during editing never takes effect later on draft clear. */
export function usePreferredDraft(
  owner: ChatAgent | undefined,
  inspect: () => DraftStatus | Promise<DraftStatus>,
  local?: { id: string; select: (agent: AcpAgent) => void }
) {
  const host = useChatAgents();
  const [handled, setHandled] = useState<ChatAgent | "retry">();
  useEffect(() => {
    const next = host?.preferred;
    if (!next || !host || !owner || host.changing || next === handled) return;
    const settle = (status: DraftStatus) => {
      if (status === "pending") return;
      setHandled(next);
      if (status === "empty") {
        if (local && next !== "grida") local.select(next);
        else host.open(next, null, local?.id);
      }
    };
    // Docking suppresses the preference already handled in the other window.
    // A fresh click can retry it, still subject to the usual draft checks.
    const status =
      next !== owner && !host.detach && (!host.returning || handled === "retry")
        ? inspect()
        : "owned";
    if (typeof status === "string") return settle(status);
    let current = true;
    void status.then(
      (result) => {
        if (current) settle(result);
      },
      () => {
        if (current) settle("owned");
      }
    );
    return () => {
      current = false;
    };
  }, [host, owner, inspect, local, handled]);

  if (host && owner && !host.changing && !host.newChatBlocked && !host.detach)
    return () => setHandled("retry");
}

/** Consume a window request once, and only for the intended chat. */
export function useRestoreChatWindow(
  agent: ChatAgent | undefined,
  id: string | null | undefined,
  ready: boolean,
  open: () => void
) {
  const host = useChatAgents();
  const request = host?.detach;
  const claimed = useRef<typeof request>(undefined);
  useEffect(() => {
    if (
      !request ||
      request === claimed.current ||
      request.agent !== agent ||
      request.id !== id ||
      !ready
    )
      return;
    claimed.current = request;
    host?.finishDetach?.();
    open();
  }, [request, agent, id, ready, open, host]);
}
