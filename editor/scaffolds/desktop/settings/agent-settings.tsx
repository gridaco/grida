"use client";

import { useId, useState } from "react";
import { ArrowUpRightIcon, ChevronRightIcon } from "lucide-react";
import { SettingsNavigation } from "@/lib/desktop/settings-navigation";
import { Button } from "@app/ui/components/button";
import { RadioGroup, RadioGroupItem } from "@app/ui/components/radio-group";
import { useAgentPreference } from "../shared/agent-preference";
import { AgentMark, names, type ChatAgent } from "../shared/composer-agent";
import { RecommendedBadge, SettingsSection } from "./settings-layout";

export function AgentSettings() {
  const preference = useAgentPreference();
  if (!preference.enabled) return null;
  return (
    <SettingsSection
      data-testid="agent-settings"
      title="Default agent"
      description="Choose the agent for new chats. Existing chats keep their agent."
    >
      <AgentOptions preference={preference} />
      <Button
        type="button"
        variant="outline"
        className="h-auto w-full justify-between rounded-xl px-4 py-3 text-left shadow-none"
        onClick={() => SettingsNavigation.select("models")}
      >
        <span className="flex flex-col gap-0.5">
          LLM Providers
          <span className="text-xs font-normal text-muted-foreground">
            Manage model connections for Grida.
          </span>
        </span>
        <ChevronRightIcon
          aria-hidden
          className="size-4 text-muted-foreground"
        />
      </Button>
    </SettingsSection>
  );
}

const setupGuides = {
  codex: "https://learn.chatgpt.com/docs/codex/cli",
  claude: "https://code.claude.com/docs/en/quickstart",
} satisfies Record<Exclude<ChatAgent, "grida">, string>;

/** Welcome only shows an unavailable agent if it is already the default. */
export function AgentOptions({
  preference,
  onboarding = false,
  onSavingChange,
}: {
  preference: ReturnType<typeof useAgentPreference>;
  onboarding?: boolean;
  onSavingChange?: (saving: boolean) => void;
}) {
  const { agent, agents, ready, setAgent, error } = preference;
  const groupId = useId();
  const recommendationId = `${groupId}-recommended`;
  const recommendedAgent = onboarding ? undefined : "grida";
  const [pending, setPending] = useState<ChatAgent>();
  const [saveError, setSaveError] = useState<string>();

  async function select(value: string) {
    const choice = agents.find((entry) => entry.agent === value);
    if (!choice?.available || pending || choice.agent === agent) return;
    setSaveError(undefined);
    setPending(choice.agent);
    onSavingChange?.(true);
    try {
      await setAgent(choice.agent);
    } catch {
      setSaveError("Couldn’t save your default agent. Try again.");
    } finally {
      setPending(undefined);
      onSavingChange?.(false);
    }
  }

  return (
    <>
      {ready && agents.length > 0 ? (
        <RadioGroup
          aria-label="Default agent"
          aria-busy={!!pending}
          value={pending ?? agent}
          onValueChange={(value) => void select(value)}
          className="gap-0 divide-y overflow-hidden rounded-xl border"
        >
          {agents.map((entry) => {
            const { agent: id, available } = entry;
            if (onboarding && !available && id !== agent) return null;
            const inputId = `${groupId}-${id}`;
            const statusId = `${inputId}-status`;
            return (
              <div
                key={id}
                className="flex min-h-11 items-center gap-3 pr-4 text-sm font-medium hover:bg-muted/50 has-disabled:text-muted-foreground has-disabled:hover:bg-transparent"
              >
                <label
                  htmlFor={inputId}
                  className="flex flex-1 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 self-stretch py-2.5 pl-4 aria-disabled:cursor-default"
                  aria-disabled={!available}
                >
                  <span aria-hidden className="mr-1">
                    <AgentMark agent={id} />
                  </span>
                  {names[id]}
                  {id === recommendedAgent && (
                    <RecommendedBadge id={recommendationId} />
                  )}
                </label>
                {!available && id !== "grida" && (
                  <span className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 py-2 text-xs font-normal">
                    <span id={statusId}>Not installed</span>
                    <a
                      href={setupGuides[id]}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Set up ${names[id]}`}
                      className="inline-flex items-center gap-0.5 rounded-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-ring"
                    >
                      Set up
                      <ArrowUpRightIcon aria-hidden className="size-3.5" />
                    </a>
                  </span>
                )}
                <RadioGroupItem
                  id={inputId}
                  value={id}
                  aria-label={names[id]}
                  aria-describedby={
                    !available
                      ? statusId
                      : id === recommendedAgent
                        ? recommendationId
                        : undefined
                  }
                  disabled={!available}
                />
              </div>
            );
          })}
        </RadioGroup>
      ) : error ? null : (
        <p className="text-sm text-muted-foreground" role="status">
          Checking installed agents…
        </p>
      )}
      {(saveError || error) && (
        <p role="alert" className="text-sm text-destructive">
          {saveError ?? error}
        </p>
      )}
    </>
  );
}
