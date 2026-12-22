import { useEffect, useRef, useState } from "react";
import { CircleCheckIcon } from "lucide-react";
import { Button } from "@app/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "@app/ui/components/dialog";
import { Progress } from "@app/ui/components/progress";
import type {
  VideoExportStatus,
  VideoHostBridge,
} from "../../src/bridge/video-comment";

function exportError(error: unknown) {
  return error instanceof Error
    ? error.message.replace(
        /^Error invoking remote method '[^']+': Error: /,
        ""
      )
    : "Couldn’t export the video.";
}

export function VideoExportDialog({
  bridge,
  projectId,
  available,
  disabled,
}: {
  bridge: VideoHostBridge;
  projectId: string;
  available: boolean;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<
    VideoExportStatus | { state: "choosing" }
  >({ state: "idle" });
  const [cancelling, setCancelling] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const run = useRef<AbortController | null>(null);
  useEffect(() => () => run.current?.abort(), []);

  const rendering = status.state === "running" || status.state === "cancelling";
  const completed = status.state === "completed";
  const busy = rendering || status.state === "choosing";
  const progress =
    rendering && status.frames > 0
      ? Math.min(100, Math.floor((100 * status.rendered) / status.frames))
      : 0;

  async function start() {
    if (run.current || disabled) return;
    const lifetime = new AbortController();
    run.current = lifetime;
    setStatus({ state: "choosing" });
    setActionError(undefined);
    try {
      let job = await bridge.exportVideo(projectId, "start");
      while (!lifetime.signal.aborted) {
        setStatus(job ?? { state: "idle" });
        if (job?.state !== "running" && job?.state !== "cancelling") break;
        await new Promise((resolve) => window.setTimeout(resolve, 150));
        if (lifetime.signal.aborted) break;
        job = await bridge.exportVideo(projectId, "status");
        // The viewer can close its session while a job is running.
        if (!job || job.state === "idle") job = { state: "cancelled" };
      }
    } catch (error) {
      if (!lifetime.signal.aborted)
        setStatus({ state: "failed", error: exportError(error) });
    } finally {
      run.current = null;
      if (!lifetime.signal.aborted) setCancelling(false);
    }
  }

  async function cancel() {
    const lifetime = run.current;
    setCancelling(true);
    setActionError(undefined);
    try {
      await bridge.exportVideo(projectId, "cancel");
    } catch (error) {
      if (lifetime && run.current === lifetime && !lifetime.signal.aborted) {
        setActionError(exportError(error));
        setCancelling(false);
      }
    }
  }

  async function reveal() {
    setActionError(undefined);
    try {
      await bridge.exportVideo(projectId, "reveal");
    } catch {
      setActionError("Couldn’t show the exported file.");
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        if (next) {
          setStatus({ state: "idle" });
          setActionError(undefined);
        }
        setOpen(next);
      }}
    >
      <div
        className="desktop-no-drag ml-auto mr-2 shrink-0"
        title={
          available
            ? undefined
            : "This Nothing runtime doesn’t support MP4 export."
        }
      >
        <DialogTrigger asChild>
          <Button
            className="h-7 text-xs"
            size="sm"
            variant="outline"
            disabled={disabled || !available}
          >
            Export
          </Button>
        </DialogTrigger>
      </div>
      <DialogContent
        className="video-export-dialog sm:max-w-sm"
        data-testid="dialog-video-export"
        showCloseButton={!busy}
      >
        <div className="space-y-2" aria-live="polite">
          <DialogTitle className="flex items-center gap-2">
            {completed && (
              <CircleCheckIcon aria-hidden="true" className="size-5 shrink-0" />
            )}
            {completed ? "Export complete" : "Export video"}
          </DialogTitle>
          <DialogDescription className="break-all">
            {completed ? status.filename : "Save this project as an MP4."}
          </DialogDescription>
        </div>
        {status.state === "choosing" && (
          <p className="text-sm text-muted-foreground" role="status">
            Choose where to save your video…
          </p>
        )}
        {rendering && (
          <div className="space-y-2">
            <p className="text-sm" role="status">
              {cancelling || status.state === "cancelling"
                ? "Cancelling export…"
                : `Exporting… ${progress}%`}
            </p>
            <Progress aria-label="Export progress" value={progress} />
          </div>
        )}
        {status.state === "failed" && (
          <p className="text-sm text-destructive" role="alert">
            {status.error}
          </p>
        )}
        {actionError && (
          <p className="text-sm text-destructive" role="alert">
            {actionError}
          </p>
        )}
        {status.state === "cancelled" && <p role="status">Export cancelled.</p>}
        <DialogFooter>
          {rendering ? (
            <Button
              variant="outline"
              disabled={cancelling || status.state === "cancelling"}
              onClick={() => void cancel()}
            >
              Cancel export
            </Button>
          ) : completed ? (
            <>
              <Button variant="outline" onClick={() => void reveal()}>
                Show in Folder
              </Button>
              <Button onClick={() => setOpen(false)}>Done</Button>
            </>
          ) : (
            <Button disabled={busy || disabled} onClick={() => void start()}>
              Choose location…
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
