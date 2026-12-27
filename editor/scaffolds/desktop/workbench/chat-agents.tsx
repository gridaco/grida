"use client";
import { createContext, useContext, useEffect, useRef } from "react";
import type { AcpIndex } from "@/lib/agent-chat/acp-contract";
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
