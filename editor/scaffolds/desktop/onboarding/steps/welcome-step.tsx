"use client";

import { Button } from "@app/ui/components/button";
import { useState } from "react";
import { AgentOptions } from "../../settings/agent-settings";
import { useAgentPreference } from "../../shared/agent-preference";
import type { ChatAgent } from "../../shared/composer-agent";

export function WelcomeStep({ next }: { next: (agent: ChatAgent) => void }) {
  const preference = useAgentPreference();
  const [saving, setSaving] = useState(false);
  const hasLocalAgent =
    preference.enabled &&
    preference.ready &&
    preference.agents.some(
      ({ agent, available }) => agent !== "grida" && available
    );
  const selected =
    hasLocalAgent &&
    preference.agents.some(
      ({ agent, available }) => agent === preference.agent && available
    )
      ? preference.agent
      : "grida";
  return (
    <div
      data-testid="onboarding-step-welcome"
      className="flex min-h-full flex-1 flex-col gap-5"
    >
      <div className="space-y-1.5">
        <h1 className="text-xl font-semibold tracking-tight">
          Welcome to Grida Desktop
        </h1>
        <p className="text-sm text-muted-foreground">
          {hasLocalAgent
            ? "Choose your default agent for new chats. You can change it in Settings."
            : "Design, build, and iterate with an agent that works alongside you."}
        </p>
      </div>

      {hasLocalAgent && (
        <AgentOptions
          preference={preference}
          onboarding
          onSavingChange={setSaving}
        />
      )}

      <div className="mt-auto flex justify-center">
        <Button
          className="w-full max-w-64"
          disabled={saving}
          onClick={() => next(selected)}
        >
          Continue
        </Button>
      </div>
    </div>
  );
}
