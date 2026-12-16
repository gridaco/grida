"use client";

import { useEffect, useState } from "react";
import { DownloadIcon } from "lucide-react";
import { toast } from "sonner";
import type { DesktopUpdateStatus } from "@grida/desktop-bridge";
import { Button } from "@app/ui/components/button";
import { Spinner } from "@app/ui/components/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@app/ui/components/tooltip";
import { cn } from "@app/ui/lib/utils";
import { useDesktopBridge } from "@/lib/desktop/bridge";

// Packaged app verification lives in test/desktop-update-sidebar.md.
export function DesktopUpdateButton() {
  const updates = useDesktopBridge()?.updates;
  const [status, setStatus] = useState<DesktopUpdateStatus>({ kind: "idle" });
  useEffect(() => updates?.observe(setStatus), [updates]);

  if (!updates || status.kind === "idle") return null;
  const ready = status.kind === "ready";
  const label = ready
    ? `Update ready · v${status.version}`
    : "Downloading update…";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-lg"
          className="rounded-full"
          aria-label={label}
          onClick={() =>
            void updates
              .open()
              .catch(() => toast.error("Couldn't open the update window."))
          }
        >
          <span
            aria-hidden
            className={cn(
              "flex size-6 items-center justify-center rounded-full motion-safe:transition-colors",
              ready ? "bg-foreground text-background" : "text-muted-foreground"
            )}
          >
            {ready ? (
              <DownloadIcon className="size-4" />
            ) : (
              <Spinner className="motion-reduce:animate-none" />
            )}
          </span>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}
