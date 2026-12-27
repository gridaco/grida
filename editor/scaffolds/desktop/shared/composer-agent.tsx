"use client";
import type { ChatAgent } from "@/lib/agent-chat/acp-contract";
import {
  ClaudeLogo,
  CodexLogo,
  GridaMarkInset,
} from "@grida/react-icons/logos";

export type { ChatAgent };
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

/** The empty state identifies the agent that will handle the next message. */
export function AgentIdentity({ agent }: { agent: ChatAgent }) {
  const Logo = logos[agent];
  return (
    <h2 className="my-auto flex flex-col items-center justify-center gap-3 px-7 py-3 text-base font-medium">
      <Logo aria-hidden className="size-8" />
      {names[agent]}
    </h2>
  );
}
