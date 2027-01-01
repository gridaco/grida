"use client";

import { ComposerBanner } from "@/kits/composer";
import { ChatGptSubscriptionRecovery } from "@/lib/agent-chat/chatgpt-subscription-recovery";
import { Button } from "@app/ui/components/button";

const CONFIRMATION_MS = 3000;

const MESSAGES: Record<ChatGptSubscriptionRecovery.Notice["kind"], string> = {
  disconnected: "ChatGPT signed out",
  reauthenticationRequired: "ChatGPT sign-in required",
  signingIn: "Continue in your browser",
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
  placement,
  reconnectedAt,
  disabled,
  onReconnect,
  onCancel,
  onRetry,
}: {
  notice?: ChatGptSubscriptionRecovery.Notice;
  /** The picker keeps its own actions available after a banner is dismissed. */
  placement?: "above" | "below";
  reconnectedAt?: number;
  disabled?: boolean;
  onReconnect?: () => void;
  onCancel?: () => void;
  onRetry?: () => void;
}) {
  if (!notice) {
    if (!placement || reconnectedAt === undefined) return null;
    return (
      <ComposerBanner
        key={reconnectedAt}
        placement={placement}
        tone="success"
        dismissible
        expiresAt={reconnectedAt + CONFIRMATION_MS}
      >
        ChatGPT reconnected
      </ComposerBanner>
    );
  }
  const { kind } = notice;
  const needsSignIn = ChatGptSubscriptionRecovery.needsSignIn(notice);
  const action = needsSignIn
    ? { label: "Reconnect ChatGPT", run: onReconnect }
    : kind === "signingIn"
      ? { label: "Cancel", run: onCancel }
      : kind === "unavailable"
        ? { label: "Retry", run: onRetry }
        : undefined;
  const button = action?.run && (
    <Button
      type="button"
      size="xs"
      variant="outline"
      aria-label={action.label}
      disabled={disabled}
      onClick={action.run}
    >
      {placement && needsSignIn ? "Reconnect" : action.label}
    </Button>
  );
  if (placement) {
    const pending = kind === "signingIn" || kind === "checking";
    return (
      <ComposerBanner
        key={kind}
        placement={placement}
        tone={pending ? "pending" : needsSignIn ? "warning" : "info"}
        dismissible={needsSignIn}
        action={button}
      >
        {MESSAGES[kind]}
      </ComposerBanner>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <p role="status">{MESSAGES[kind]}</p>
      {button}
    </div>
  );
}
