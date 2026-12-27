"use client";
import { createContext, useContext, useEffect, useRef } from "react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import {
  ClaudeLogo,
  CodexLogo,
  GridaMarkInset,
} from "@grida/react-icons/logos";
import type { AcpAgent, AcpIndex } from "@/lib/agent-chat/acp-contract";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@app/ui/components/dropdown-menu";

export type ChatAgent = AcpAgent | "grida";
export const names = { grida: "Grida", claude: "Claude", codex: "Codex" };
const logos = { grida: GridaMarkInset, claude: ClaudeLogo, codex: CodexLogo };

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

export function AgentMark({ agent }: { agent: ChatAgent }) {
  const Logo = logos[agent];
  return (
    <Logo
      className="size-4 shrink-0 text-muted-foreground"
      role="img"
      aria-label={names[agent]}
    />
  );
}
export function EmptyChatAgentPicker({
  agent,
  agents,
  disabled,
  choose,
  refresh,
  focusComposer,
}: {
  agent: ChatAgent;
  agents: readonly { agent: ChatAgent; available: boolean; reason?: string }[];
  disabled?: boolean;
  choose: (agent: ChatAgent) => void;
  refresh: () => void;
  focusComposer: () => void;
}) {
  const Logo = logos[agent];
  const selected = useRef(false);
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) refresh();
      }}
    >
      <h2 aria-label={names[agent]} className="my-auto">
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Choose agent"
            aria-description={names[agent]}
            disabled={disabled}
            className="flex flex-col items-center gap-3 rounded-xl px-7 py-3 text-base font-medium outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none data-[state=open]:bg-muted/60"
          >
            <Logo aria-hidden className="size-8" />
            <span className="relative">
              {names[agent]}
              <ChevronDownIcon
                aria-hidden
                className="absolute top-1/2 -right-5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
            </span>
          </button>
        </DropdownMenuTrigger>
      </h2>
      <DropdownMenuContent
        align="center"
        sideOffset={4}
        collisionPadding={8}
        className="w-52 max-w-[calc(100vw-2rem)]"
        onCloseAutoFocus={(event) => {
          if (!selected.current) return;
          selected.current = false;
          event.preventDefault();
          requestAnimationFrame(focusComposer);
        }}
      >
        {agents.map((entry) => {
          const Mark = logos[entry.agent];
          return (
            <DropdownMenuItem
              key={entry.agent}
              disabled={!entry.available}
              onSelect={() => {
                selected.current = true;
                if (entry.agent !== agent) choose(entry.agent);
              }}
            >
              <Mark aria-hidden className="size-4" />
              <span className="min-w-0 flex-1">{names[entry.agent]}</span>
              {!entry.available && (
                <span
                  className="text-xs text-muted-foreground"
                  title={entry.reason}
                >
                  Not found
                </span>
              )}
              {agent === entry.agent && (
                <CheckIcon aria-hidden className="size-3.5" />
              )}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
