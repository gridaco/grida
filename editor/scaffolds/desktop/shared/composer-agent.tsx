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

/** The mark and label always identify the owner of this draft. */
export function AgentIdentity({
  agent,
  children,
}: {
  agent: ChatAgent;
  children?: React.ReactNode;
}) {
  const Logo = logos[agent];
  return (
    <span className="flex min-w-32 flex-col items-center justify-center gap-3 px-7 py-3">
      <Logo aria-hidden className="size-8" />
      <span className="relative">
        {names[agent]}
        {children}
      </span>
    </span>
  );
}
