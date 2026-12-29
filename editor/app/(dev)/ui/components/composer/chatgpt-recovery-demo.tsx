"use client";

import { useEffect, useState } from "react";
import { Button } from "@app/ui/components/button";
import { TooltipProvider } from "@app/ui/components/tooltip";
import { cn } from "@app/ui/lib/utils";
import type {
  NativeChatEffort,
  NativeChatProfileChoice,
} from "@grida/desktop-bridge";
import { AgentComposer } from "@/scaffolds/desktop/shared/agent-composer";
import { ComposerTray } from "@/scaffolds/desktop/workbench/native-composer-tray";
import { NativeQueuedMessagePreview } from "@/scaffolds/desktop/workbench/native-queued-message-preview";

const profile: NativeChatProfileChoice = {
  id: "demo-subscription",
  connection: "ChatGPT Subscription",
  model: "GPT-6.2 Sol",
  subscriptionModelId: "openai/gpt-6.2-sol",
  reasoning: true,
};

type Connection =
  | "disconnected"
  | "signingIn"
  | "checking"
  | { reconnectedAt: number };

export function ChatGptRecoveryDemo() {
  const [connection, setConnection] = useState<Connection>("disconnected");
  const [surface, setSurface] = useState("Workspace");
  const [compact, setCompact] = useState(false);
  const [scope, setScope] = useState(0);
  const [plan, setPlan] = useState(false);
  const [effort, setEffort] = useState<NativeChatEffort>("medium");
  const [sent, setSent] = useState("");
  const connected = typeof connection === "object";

  useEffect(() => {
    if (connection !== "signingIn" && connection !== "checking") return;
    const timer = window.setTimeout(
      () =>
        setConnection(
          connection === "signingIn"
            ? "checking"
            : { reconnectedAt: Date.now() }
        ),
      connection === "signingIn" ? 2000 : 800
    );
    return () => window.clearTimeout(timer);
  }, [connection]);

  return (
    <TooltipProvider>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {["Workspace", "Queued", "Home"].map((name) => (
          <Button
            key={name}
            size="sm"
            variant={surface === name ? "secondary" : "ghost"}
            aria-pressed={surface === name}
            onClick={() => setSurface(name)}
          >
            {name}
          </Button>
        ))}
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={compact}
            onChange={(event) => setCompact(event.target.checked)}
          />
          Compact pane
        </label>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          onClick={() => {
            setConnection("disconnected");
            setScope((value) => value + 1);
            setSent("");
          }}
        >
          Reset
        </Button>
      </div>
      <div
        className={cn(
          "mx-auto flex flex-col",
          compact ? "max-w-80" : "max-w-2xl",
          surface === "Queued" ? "min-h-56" : "min-h-36",
          surface !== "Home" && "justify-end"
        )}
      >
        {surface === "Queued" && (
          <ComposerTray
            held
            disabled={!connected}
            resume={() => setSurface("Workspace")}
          >
            <div className="flex px-3 py-2">
              <NativeQueuedMessagePreview
                inputId="gallery"
                preview="Add a map to the gallery handout."
              />
            </div>
          </ComposerTray>
        )}
        <AgentComposer
          noticePlacement={surface === "Home" ? "below" : "above"}
          submissionScope={scope}
          catalog={{ commands: [], mentions: [] }}
          commands={[]}
          actions={{
            files: null,
            image: null,
            library: null,
            goal: null,
            plan: { active: plan, onChange: setPlan },
          }}
          meter={null}
          access={undefined}
          isStreaming={false}
          canSubmit={connected}
          onSubmit={setSent}
          onAttachmentTransfer={() => {}}
          onStop={() => {}}
          model={{
            profiles: {
              active: profile.id,
              choices: connected ? [profile] : [],
              saved: [{ ...profile, available: connected }],
            },
            busy: false,
            effort,
            onEffort: setEffort,
            onRefresh: () => {},
            subscription: {
              notice: connected ? undefined : { kind: connection },
              progress:
                connection === "signingIn" || connection === "checking"
                  ? connection
                  : undefined,
              reconnectedAt: connected ? connection.reconnectedAt : undefined,
              onReconnect: () => setConnection("signingIn"),
              onCancel: () => setConnection("disconnected"),
            },
          }}
        />
        {sent && (
          <output className="mt-2 block text-sm whitespace-pre-wrap text-muted-foreground">
            Sent in preview{"\n"}
            {sent}
          </output>
        )}
      </div>
    </TooltipProvider>
  );
}
