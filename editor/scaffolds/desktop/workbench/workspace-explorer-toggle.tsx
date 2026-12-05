"use client";

import { PanelRightIcon } from "lucide-react";
import { Toggle } from "@app/ui/components/toggle";
import { cn } from "@app/ui/lib/utils";

export function WorkspaceExplorerToggle({
  open,
  onToggle,
  className,
}: {
  open: boolean;
  onToggle: () => void;
  className?: string;
}) {
  const label = open ? "Hide file tree pane" : "Show file tree pane";
  return (
    <Toggle
      type="button"
      size="sm"
      pressed={open}
      className={cn(
        "desktop-no-drag size-7 min-w-7 shrink-0 p-0 [&_svg:not([class*='size-'])]:size-3.5",
        className
      )}
      onPressedChange={onToggle}
      aria-label={label}
      title={`${label} (⌘B)`}
    >
      <PanelRightIcon
        className={cn(!open && "fill-muted text-muted-foreground")}
      />
    </Toggle>
  );
}
