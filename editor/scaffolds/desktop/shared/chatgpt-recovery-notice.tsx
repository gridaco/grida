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
  modelNotOffered:
    "This ChatGPT model is no longer offered. Choose an available model.",
  unverifiedAccount:
    "Grida couldn’t verify this is the saved ChatGPT account. Choose a model on the current account to continue.",
};

export function ChatGptRecoveryNotice({
  notice,
  reconnected,
  disabled,
  onReconnect,
  onCancel,
  onRetry,
  onUseCurrent,
}: {
  notice?: ChatGptSubscriptionRecovery.Notice;
  reconnected?: boolean;
  disabled?: boolean;
  onReconnect?: () => void;
  onCancel?: () => void;
  onRetry?: () => void;
  onUseCurrent?: (profileId: string) => void;
}) {
  if (!notice && !reconnected) return null;
  const kind = notice?.kind;
  const profileId = notice?.currentProfileId;
  const action =
    kind === "reauthenticationRequired" || kind === "disconnected"
      ? { label: "Reconnect ChatGPT", run: onReconnect }
      : kind === "signingIn"
        ? { label: "Cancel", run: onCancel }
        : kind === "unavailable"
          ? { label: "Retry", run: onRetry }
          : kind === "unverifiedAccount" && profileId && onUseCurrent
            ? {
                label: "Use current account",
                run: () => onUseCurrent(profileId),
              }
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
