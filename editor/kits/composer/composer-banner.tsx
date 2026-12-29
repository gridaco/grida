"use client";

import { useEffect, useState, type ReactNode } from "react";
import {
  CircleCheckIcon,
  InfoIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { Button } from "@app/ui/components/button";
import { cn } from "@app/ui/lib/utils";

const icons = {
  warning: <TriangleAlertIcon className="text-amber-600 dark:text-amber-400" />,
  success: (
    <CircleCheckIcon className="text-emerald-600 dark:text-emerald-400" />
  ),
  pending: (
    <LoaderCircleIcon className="animate-spin motion-reduce:animate-none" />
  ),
  info: <InfoIcon />,
};

/**
 * A status row inside a composer edge. Key it by the event so ordinary
 * draft updates preserve dismissal. An absolute expiry survives remounts.
 */
export function ComposerBanner({
  placement,
  tone,
  children,
  action,
  dismissible,
  expiresAt,
}: {
  placement: "above" | "below";
  tone: keyof typeof icons;
  children: ReactNode;
  action?: ReactNode;
  dismissible?: boolean;
  expiresAt?: number;
}) {
  const [hidden, setHidden] = useState(
    () => expiresAt !== undefined && expiresAt <= Date.now()
  );
  useEffect(() => {
    if (hidden || expiresAt === undefined) return;
    const timer = window.setTimeout(
      () => setHidden(true),
      expiresAt - Date.now()
    );
    return () => window.clearTimeout(timer);
  }, [expiresAt, hidden]);

  if (hidden) return null;
  return (
    <div
      className={cn(
        "flex min-h-9 items-center gap-2 bg-muted/50 py-1 pr-2 pl-3 text-xs",
        placement === "above"
          ? "rounded-t-[inherit] border-b"
          : "rounded-b-[inherit] border-t"
      )}
    >
      <span
        aria-hidden="true"
        className="shrink-0 text-muted-foreground [&>svg]:size-3.5"
      >
        {icons[tone]}
      </span>
      <div role="status" className="min-w-0 flex-1 text-pretty wrap-anywhere">
        {children}
      </div>
      {action}
      {dismissible && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          aria-label="Dismiss notification"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setHidden(true)}
        >
          <XIcon className="size-3.5" />
        </Button>
      )}
    </div>
  );
}
