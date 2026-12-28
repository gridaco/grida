"use client";
import { useState } from "react";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@app/ui/components/dropdown-menu";
import { useAgentPreference } from "../shared/agent-preference";
import {
  AgentIdentity,
  AgentMark,
  names,
  type ChatAgent,
} from "../shared/composer-agent";

/** Only the empty state offers this shortcut. The normal preference listener
 * owns draft checks, agent changes and window handoffs. */
export function EmptyChatAgent({
  agent,
  onReselect,
}: {
  agent: ChatAgent;
  onReselect?: () => void;
}) {
  const preference = useAgentPreference();
  const [saving, setSaving] = useState(false);

  const interactive =
    preference.writable && preference.agents.length > 0 && !!onReselect;

  async function choose(next: ChatAgent) {
    if (next === preference.agent) {
      if (next !== agent) onReselect?.();
      return;
    }
    setSaving(true);
    try {
      await preference.setAgent(next);
    } catch {
      toast.error("Couldn’t save your default agent. Try again.");
      void preference.refresh();
    } finally {
      setSaving(false);
    }
  }
  return (
    <h2
      aria-label={names[agent]}
      className="my-auto flex justify-center text-base font-medium"
    >
      {interactive ? (
        <DropdownMenu
          onOpenChange={(open) => {
            if (open) void preference.refresh();
          }}
        >
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Change default agent"
              aria-description={names[agent]}
              disabled={saving}
              className="rounded-xl outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 data-[state=open]:bg-muted/60"
            >
              <AgentIdentity agent={agent}>
                <ChevronDownIcon
                  aria-hidden
                  className="absolute top-1/2 -right-5 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
              </AgentIdentity>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="center"
            collisionPadding={8}
            aria-label="Default agent"
            className="min-w-40"
          >
            {preference.agents.map((entry) => {
              const selected = entry.agent === preference.agent;
              return (
                <DropdownMenuItem
                  key={entry.agent}
                  role="menuitemradio"
                  aria-checked={selected}
                  disabled={!entry.available}
                  onSelect={() => void choose(entry.agent)}
                >
                  <span aria-hidden>
                    <AgentMark agent={entry.agent} />
                  </span>
                  {names[entry.agent]}
                  {!entry.available && (
                    <span
                      className="ml-auto text-xs text-muted-foreground"
                      title={entry.reason}
                    >
                      Not found
                    </span>
                  )}
                  {selected && (
                    <CheckIcon aria-hidden className="ml-auto size-4" />
                  )}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <AgentIdentity agent={agent} />
      )}
    </h2>
  );
}
