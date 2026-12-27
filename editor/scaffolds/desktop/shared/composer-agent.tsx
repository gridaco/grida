"use client";
import { createContext, useContext, useRef } from "react";
import { Button } from "@app/ui/components/button";
import {
  ComposerToolbarTooltip,
  composerToolbarButtonClassName,
} from "@/kits/composer";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { cn } from "@app/ui/lib/utils";
import {
  ClaudeLogo,
  CodexLogo,
  GridaMarkInset,
} from "@grida/react-icons/logos";
import type { AcpAgent } from "@/lib/agent-chat/acp-contract";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@app/ui/components/dropdown-menu";

export type ChatAgent = AcpAgent | "grida";
export const names = { grida: "Grida", claude: "Claude", codex: "Codex" };
const logos = { grida: GridaMarkInset, claude: ClaudeLogo, codex: CodexLogo };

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

/** Both entry points describe the same unsent draft. Existing conversations
 * and composers without an alternate agent have no choice provider. */
export type AgentChoice = {
  agent: ChatAgent;
  agents: readonly { agent: ChatAgent; available: boolean; reason?: string }[];
  disabled?: boolean;
  choose: (agent: ChatAgent) => void;
  refresh: () => void;
  focusComposer: () => void;
};
export const ComposerAgent = createContext<AgentChoice | null>(null);

export function AgentPicker({ auxiliary = false }: { auxiliary?: boolean }) {
  const choice = useContext(ComposerAgent);
  const selected = useRef(false);
  if (!choice) return null;
  const { agent, agents, disabled, choose, refresh, focusComposer } = choice;
  const Logo = logos[agent];
  const picker = (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) refresh();
      }}
    >
      {auxiliary ? (
        <h2 aria-label={names[agent]} className="my-auto">
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Change agent"
              aria-description={names[agent]}
              disabled={disabled}
              className="flex min-w-32 flex-col items-center justify-center gap-3 rounded-xl px-7 py-3 text-base font-medium outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none data-[state=open]:bg-muted/60"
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
      ) : (
        <ComposerToolbarTooltip label={"Choose agent · " + names[agent]}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={disabled}
              aria-label="Choose agent"
              aria-description={names[agent]}
              className={cn(
                composerToolbarButtonClassName,
                "w-7 shrink-0 gap-1 text-muted-foreground @[26rem]:w-[5.5rem]"
              )}
            >
              <Logo aria-hidden className="size-3.5 text-foreground" />
              <span className="hidden @[26rem]:inline">{names[agent]}</span>
              <ChevronDownIcon
                aria-hidden
                className="hidden size-3 @[26rem]:inline"
              />
            </Button>
          </DropdownMenuTrigger>
        </ComposerToolbarTooltip>
      )}
      <DropdownMenuContent
        align={auxiliary ? "center" : "start"}
        side={auxiliary ? "bottom" : "top"}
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
  return auxiliary ? (
    <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 py-4 text-center">
      {picker}
    </div>
  ) : (
    picker
  );
}
