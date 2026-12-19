"use client";

import type { ChatGptSubscriptionRecovery } from "@/lib/agent-chat/chatgpt-subscription-recovery";
import { Button } from "@app/ui/components/button";

const MESSAGES: Record<ChatGptSubscriptionRecovery.Notice["kind"], string> = {
  disconnected: "Your ChatGPT subscription is signed out.",
  reauthenticationRequired:
    "Your ChatGPT subscription needs you to sign in again.",
  signingIn: "Finish signing in in your browser",
  checking: "Checking models…",
  unavailable: "Couldn’t load ChatGPT models.",
  noCompatibleModels:
    "This ChatGPT account offers no compatible models. Choose another model connection.",
  chooseModel: "Choose an available model to continue.",
  modelNotOffered:
    "This account does not offer the selected ChatGPT model. Choose an available model.",
};

export function ChatGptRecoveryNotice({
  notice,
  reconnected,
  disabled,
  onReconnect,
  onCancel,
  onRetry,
}: {
  notice?: ChatGptSubscriptionRecovery.Notice;
  reconnected?: boolean;
  disabled?: boolean;
  onReconnect?: () => void;
  onCancel?: () => void;
  onRetry?: () => void;
}) {
  if (!notice && !reconnected) return null;
  const kind = notice?.kind;
  const action =
    kind === "reauthenticationRequired" || kind === "disconnected"
      ? { label: "Reconnect ChatGPT", run: onReconnect }
      : kind === "signingIn"
        ? { label: "Cancel", run: onCancel }
        : kind === "unavailable"
          ? { label: "Retry", run: onRetry }
          : undefined;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <p role="status">{kind ? MESSAGES[kind] : "ChatGPT reconnected"}</p>
      {action?.run && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled}
          onClick={action.run}
        >
          {action.label}
        </Button>
      )}
    </div>
  );
}
