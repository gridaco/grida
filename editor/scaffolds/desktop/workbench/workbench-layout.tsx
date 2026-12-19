import type { PointerEvent as ReactPointerEvent } from "react";
import { HouseIcon } from "lucide-react";
import { Button } from "@app/ui/components/button";
import { ResizableHandle } from "@app/ui/components/resizable";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@app/ui/components/tooltip";
import { cn } from "@app/ui/lib/utils";
import type { nav, Workspace } from "@/lib/desktop/bridge";
import { TitleBar } from "@/scaffolds/desktop/chrome/title-bar";
import { WorkspaceTitleMenu } from "./workspace-title-menu";
import styles from "./workspace-workbench.module.css";

export const WORKBENCH_CHAT_PANEL_PERCENT = 30;
export const WORKBENCH_CHAT_PANEL_SIZE = {
  defaultSize: `${WORKBENCH_CHAT_PANEL_PERCENT}%`,
  minSize: "320px",
};

export const RESIZE_HANDLE_HIGHLIGHT_CLASS =
  "before:pointer-events-none before:absolute before:z-10 before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2 before:bg-linear-to-b before:from-transparent before:via-muted-foreground/55 before:to-transparent before:opacity-0 before:transition-opacity hover:before:opacity-100 data-[separator=hover]:before:opacity-100 data-[separator=active]:before:via-foreground/70 data-[separator=active]:before:opacity-100 focus-visible:before:opacity-100 aria-[orientation=horizontal]:before:inset-x-0 aria-[orientation=horizontal]:before:inset-y-auto aria-[orientation=horizontal]:before:left-0 aria-[orientation=horizontal]:before:top-1/2 aria-[orientation=horizontal]:before:h-px aria-[orientation=horizontal]:before:w-full aria-[orientation=horizontal]:before:-translate-y-1/2 aria-[orientation=horizontal]:before:translate-x-0 aria-[orientation=horizontal]:before:bg-linear-to-r";

export function captureResizeHandlePointer(
  event: ReactPointerEvent<HTMLDivElement>
) {
  if (event.isPrimary && event.button === 0) {
    event.currentTarget.setPointerCapture(event.pointerId);
    // Electron can route moves into a webview despite shell pointer capture.
    // Suspend guest hit-testing before the first move, without hiding the page.
    event.currentTarget.dataset.workbenchResizeCapture = "";
  }
}

/**
 * Separators remain keyboard-focusable for arrow-key resizing, but pointer
 * interaction should not leave their focus ring pinned on screen afterward.
 */
export function finishResizeHandlePointer(
  event: ReactPointerEvent<HTMLDivElement>
) {
  if (!event.isPrimary) return;
  delete event.currentTarget.dataset.workbenchResizeCapture;
  event.currentTarget.blur();
}

export function ChatPaneResizeHandle({
  label,
  hidden,
}: {
  label: string;
  hidden: boolean;
}) {
  return (
    <ResizableHandle
      aria-label={label}
      hidden={hidden}
      disabled={hidden}
      className={cn(
        "desktop-no-drag-overlay z-20 bg-transparent after:pointer-events-none focus-visible:ring-0 focus-visible:ring-offset-0",
        RESIZE_HANDLE_HIGHLIGHT_CLASS,
        styles.chatSeparator
      )}
      onPointerDown={captureResizeHandlePointer}
      onPointerUp={finishResizeHandlePointer}
      onPointerCancel={finishResizeHandlePointer}
      onLostPointerCapture={finishResizeHandlePointer}
    />
  );
}

export function WorkbenchTitleBar({
  className,
  workspace,
  onHome,
  navigationScope = "workspace",
  reserveRightWindowControls = false,
}: {
  className?: string;
  workspace?: Workspace;
  onHome: () => void;
  navigationScope?: nav.Scope;
  reserveRightWindowControls?: boolean;
}) {
  return (
    <TitleBar
      className={cn("min-w-0 border-b-0", className)}
      reserveRightWindowControls={reserveRightWindowControls}
      hideNavigationTo="home"
      navigationScope={navigationScope}
      leading={
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="desktop-no-drag"
              aria-label="Home"
              onClick={onHome}
            >
              <HouseIcon className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">Home</TooltipContent>
        </Tooltip>
      }
    >
      {workspace && (
        <div className="flex min-w-0 flex-1 items-center">
          <WorkspaceTitleMenu workspace={workspace} />
        </div>
      )}
    </TitleBar>
  );
}
