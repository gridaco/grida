import { useSyncExternalStore } from "react";
import { Button } from "@app/ui/components/button";
import type { VideoCommentSubmission } from "./video-comment-submission";

export function VideoCommentNotice({
  submission,
}: {
  submission: VideoCommentSubmission;
}) {
  const state = useSyncExternalStore(
    submission.subscribe,
    submission.read,
    submission.read
  );
  if (!state || state.status === "sending") return null;
  const retrying = state.status === "retrying";
  const heading = {
    retrying: "Retrying comment…",
    unconfirmed: "Couldn’t confirm comment was sent.",
    failed: "Comment couldn’t send.",
  }[state.status];
  const detail =
    !retrying && !state.canRetry
      ? "The original chat is unavailable."
      : state.message;

  return (
    <div className="mx-3 mb-2 flex shrink-0 items-center gap-2 rounded-md border bg-background px-2 py-1.5">
      <div
        role={retrying ? "status" : "alert"}
        className="min-w-0 flex-1 text-xs"
      >
        <p className="font-medium">{heading}</p>
        <p className="truncate text-muted-foreground">{state.label}</p>
        {detail && (
          <p className="wrap-anywhere text-muted-foreground">{detail}</p>
        )}
      </div>
      <Button
        type="button"
        size="xs"
        variant="outline"
        className="aria-disabled:opacity-50"
        disabled={!state.canRetry && !retrying}
        aria-disabled={retrying || undefined}
        onClick={() => submission.retry(state.id)}
      >
        Retry
      </Button>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        className="aria-disabled:opacity-50"
        aria-disabled={retrying || undefined}
        onClick={() => submission.dismiss(state.id)}
      >
        Dismiss
      </Button>
    </div>
  );
}
