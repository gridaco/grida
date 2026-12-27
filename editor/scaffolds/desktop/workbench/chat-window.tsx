"use client";

import type { ReactNode } from "react";
import { PanelLeftOpenIcon } from "lucide-react";
import { Button } from "@app/ui/components/button";
import { TitleBar } from "../chrome/title-bar";

export function ChatWindowFrame({
  children,
  testId,
}: {
  children: ReactNode;
  testId: string;
}) {
  return (
    <main
      className="flex h-full min-h-0 flex-col bg-background"
      aria-label="Chat window"
      data-testid={testId}
    >
      {children}
    </main>
  );
}

export function ChatWindowTitle({
  workspace,
  onReturn,
  disabled,
}: {
  workspace?: string;
  onReturn?: () => void;
  disabled?: boolean;
}) {
  return (
    <TitleBar
      className="border-b-0"
      navigationDisabled
      fallbackPlatform={
        typeof navigator !== "undefined" && /Mac/.test(navigator.platform)
          ? "darwin"
          : undefined
      }
    >
      <h1 className="truncate font-medium text-foreground">{workspace}</h1>
      {onReturn && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="desktop-no-drag ms-auto"
          disabled={disabled}
          aria-label="Return to main window"
          title="Return to main window"
          onClick={onReturn}
        >
          <PanelLeftOpenIcon aria-hidden className="size-3.5" />
        </Button>
      )}
    </TitleBar>
  );
}
