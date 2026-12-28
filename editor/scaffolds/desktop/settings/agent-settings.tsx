"use client";

import { useId, useState } from "react";
import { ChevronRightIcon } from "lucide-react";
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

/** The first-run screen offers only agents available on this device. */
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
  const recommendationId = useId();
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
          {agents.map((entry) =>
            onboarding && !entry.available ? null : (
              <label
                key={entry.agent}
                className="flex min-h-11 cursor-pointer items-center gap-3 px-4 py-2.5 text-sm font-medium hover:bg-muted/50 has-disabled:cursor-default has-disabled:text-muted-foreground has-disabled:hover:bg-transparent"
              >
                <span aria-hidden>
                  <AgentMark agent={entry.agent} />
                </span>
                <span className="flex flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                  <span>{names[entry.agent]}</span>
                  {entry.agent === recommendedAgent && (
                    <RecommendedBadge id={recommendationId} />
                  )}
                </span>
                {!entry.available && (
                  <span
                    title={entry.reason}
                    className="text-xs font-normal text-muted-foreground"
                  >
                    Not found
                  </span>
                )}
                <RadioGroupItem
                  value={entry.agent}
                  aria-label={names[entry.agent]}
                  aria-describedby={
                    entry.agent === recommendedAgent
                      ? recommendationId
                      : undefined
                  }
                  disabled={!entry.available}
                />
              </label>
            )
          )}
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
