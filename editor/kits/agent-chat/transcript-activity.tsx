"use client";
import { useCallback } from "react";
import {
  BrainIcon,
  CheckCheckIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  ImageIcon,
  InfoIcon,
  ListChecksIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type { TranscriptActivity } from "@/lib/agent-chat/transcript-activity";
import { ChildActivityView } from "./child-activity";
import { AttachmentImagePreview } from "./retained-media-preview";
import {
  ActivityGroupView,
  CompactionProgress,
  CompactionNotice,
} from "./message";

type Item = Exclude<TranscriptActivity.Item, { kind: "tool" }>;
export type ReadImage = (id: string) => Promise<Uint8Array>;
/** Display a retained event without an active connection or provider SDK. */
export function TranscriptActivityView({
  item,
  active = false,
  readImage,
}: {
  item: Item;
  active?: boolean;
  readImage?: ReadImage;
}) {
  switch (item.kind) {
    case "child":
      return <ChildActivityView child={item.child} active={active} />;
    case "image":
      return <Picture item={item} active={active} readImage={readImage} />;
    case "thinking":
      return (
        <ActivityGroupView
          icon={BrainIcon}
          title={active ? "Thinking" : "Reasoned"}
          shimmer={active}
        />
      );
    case "interaction":
      return (
        <ActivityGroupView
          icon={CheckCheckIcon}
          title={item.label + " · " + item.outcome}
        />
      );
    case "compaction":
      return item.status === "in_progress" && active ? (
        <CompactionProgress />
      ) : item.status === "completed" || item.status === "failed" ? (
        <CompactionNotice failed={item.status === "failed"} />
      ) : (
        <ActivityGroupView
          icon={InfoIcon}
          title={
            item.status === "cancelled"
              ? "Compaction stopped"
              : "Compaction status unknown"
          }
        />
      );
    case "notice":
      return (
        <ActivityGroupView
          icon={item.warning ? TriangleAlertIcon : InfoIcon}
          title={item.title}
        >
          {item.detail ? (
            <p className="text-xs leading-5 whitespace-pre-wrap wrap-anywhere">
              {item.detail}
            </p>
          ) : null}
        </ActivityGroupView>
      );
    case "plan": {
      const done = item.tasks.filter((t) => t.status === "completed").length;
      return (
        <section className="flex flex-col gap-2 text-xs">
          <div className="text-muted-foreground flex items-center gap-2">
            <ListChecksIcon className="size-4" />
            {item.proposal
              ? "Proposed plan"
              : "Plan · " + done + " of " + item.tasks.length}
          </div>
          {item.proposal && (
            <p className="border-l pl-3 leading-5 whitespace-pre-wrap wrap-anywhere">
              {item.proposal}
            </p>
          )}
          {item.tasks.length > 0 && (
            <ol className="space-y-1.5 pl-0.5">
              {item.tasks.map((task, index) => {
                const Icon =
                  task.status === "completed"
                    ? CircleCheckIcon
                    : task.status === "in_progress"
                      ? CircleDotIcon
                      : CircleDashedIcon;
                return (
                  <li
                    key={index}
                    className={
                      "flex items-start gap-2.5 leading-5 wrap-anywhere " +
                      (task.status === "in_progress" && active
                        ? "font-medium"
                        : "text-muted-foreground")
                    }
                  >
                    <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                    <span>
                      <span className="sr-only">
                        {task.status.replace("_", " ")}{" "}
                      </span>
                      {task.text}
                    </span>
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      );
    }
  }
}

function Picture({
  item,
  active,
  readImage,
}: {
  item: Extract<Item, { kind: "image" }>;
  active: boolean;
  readImage?: ReadImage;
}) {
  const mime = item.mime;
  const load = useCallback(
    async (id: string) => {
      if (!readImage) throw Error("Image unavailable");
      return new Blob([new Uint8Array(await readImage(id))], { type: mime });
    },
    [mime, readImage]
  );
  const pending = active && item.status === "running";
  const label =
    item.source === "generated"
      ? "Generated image"
      : item.source === "viewed"
        ? "Viewed image"
        : "Image";
  const title = pending
    ? "Generating image"
    : item.status === "failed"
      ? "Image generation failed"
      : item.status === "running"
        ? "Image status unknown"
        : item.status === "ready"
          ? label
          : label + " · Preview unavailable";
  return (
    <div className="flex flex-col gap-2">
      <ActivityGroupView icon={ImageIcon} title={title} shimmer={pending} />
      {item.digest && (
        <AttachmentImagePreview.View
          previewId={item.digest}
          loader={load}
          name={
            item.path?.split("/").at(-1) ??
            (mime === "image/jpeg" ? "image.jpg" : "image.png")
          }
          maxBytes={6291456}
        />
      )}
      {item.path && (
        <span className="text-muted-foreground text-xs wrap-anywhere">
          {item.path}
        </span>
      )}
    </div>
  );
}

export function TranscriptUsage({
  usage,
}: {
  usage: TranscriptActivity.Usage;
}) {
  const parts = [
    usage.input !== undefined && usage.input.toLocaleString() + " input",
    usage.output !== undefined && usage.output.toLocaleString() + " output",
    usage.cached !== undefined && usage.cached.toLocaleString() + " cached",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <span
      className="text-muted-foreground text-xs tabular-nums"
      title={parts || undefined}
    >
      {usage.total.toLocaleString()} tokens
    </span>
  );
}
