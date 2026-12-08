import { useState, type ReactNode } from "react";
import { BoxIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { differenceInCalendarDays } from "date-fns";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@app/ui/components/collapsible";
import { models } from "@grida/ai/catalogue";
import {
  CHATGPT_SUBSCRIPTION_MODEL_METADATA,
  isChatGptSubscriptionModelId,
} from "@grida/ai-host";
import type {
  NativeChatMessage,
  NativeChatTurnRecord,
  NativeSubagentLifecycleEvent,
} from "@grida/desktop-bridge";
import {
  ChatMessageView,
  CompactionNotice,
  ToolCallGroupView,
} from "@/kits/agent-chat";
import { native_tool_parts } from "@/lib/agent-chat/native-tool-parts";
import { native_message_parts } from "@/lib/agent-chat/native-message-parts";
import { turn_activity } from "@/lib/agent-chat/turn-activity";
import { reviewText } from "../shared/agent-approval";
import { NativeSubagentIdentity } from "./native-subagent-identity";

/**
 * One turn of the native transcript. While the turn runs, its commentary and
 * activity stay in view. Once it finishes, they collapse beneath a header and
 * the final answer stays visible. Disclosure only reveals recorded work.
 */
export function NativeTurnActivity({
  block,
  renderMessage,
  showModelChanges = false,
  subagentEvents = [],
  approvalReviews,
  compactionDurations,
  onReconsider,
  onOpenSubagent,
  loadAttachmentPreview,
  loadToolImage,
}: {
  block: Extract<turn_activity.Block, { kind: "turn" }>;
  showModelChanges?: boolean;
  approvalReviews?: NativeChatTurnRecord["approvalReviews"];
  compactionDurations?: ReadonlyMap<string, number>;
  onReconsider?: (reviewId: string) => void;
  renderMessage: (
    message: NativeChatMessage,
    completedAnswer?: boolean
  ) => ReactNode;
  subagentEvents?: readonly NativeSubagentLifecycleEvent[];
  onOpenSubagent?: (childId: string, inputId: string) => void;
  loadAttachmentPreview?: (previewId: string) => Promise<Blob>;
  loadToolImage?: (previewId: string) => Promise<Blob>;
}) {
  const [expanded, setExpanded] = useState(false);
  // A stopped turn shows its partial work as is; there is no answer to keep
  // apart from it.
  const stopped = block.outcome === "cancelled";
  const open = !block.finished || stopped || expanded;
  const timeline = turn_activity.merge(
    block.work,
    subagentEvents,
    block.turnId
  );
  const visibleReviews = approvalReviews?.filter(
    (review) =>
      review.decision !== "approved" && review.failure !== "interrupted"
  );
  const pending =
    visibleReviews?.filter((review) => review.decision === "reviewing") ?? [];
  const displayedCalls = new Set(
    pending.length
      ? timeline.work.flatMap((item) => {
          if (item.kind === "activity")
            return item.calls.map((call) => call.callId);
          if (item.kind === "subagent-group")
            return item.starts.flatMap(({ spawn }) =>
              spawn ? [spawn.callId] : []
            );
          return [];
        })
      : []
  );
  const reviewCounts = new Map<string, number>();
  for (const { toolCallId } of pending) {
    if (toolCallId) {
      reviewCounts.set(toolCallId, (reviewCounts.get(toolCallId) ?? 0) + 1);
    }
  }
  const unplacedReviews = pending.filter(
    ({ toolCallId }) => !toolCallId || !displayedCalls.has(toolCallId)
  );
  const decisions = visibleReviews?.filter(
    (review) => review.decision !== "reviewing"
  );
  const hasWork =
    (timeline.work.length > 0 ||
      timeline.unplaced.length > 0 ||
      !!visibleReviews?.length) &&
    !stopped;
  return (
    <div
      data-testid="native-turn-activity"
      data-turn-id={block.turnId}
      data-state={
        block.finished ? (open ? "expanded" : "collapsed") : "running"
      }
      className="flex flex-col gap-4"
    >
      {showModelChanges && block.modelChange && (
        <ModelChangeDivider {...block.modelChange} />
      )}
      {block.timeDividerAtMs !== undefined && (
        <TurnTimeDivider atMs={block.timeDividerAtMs} />
      )}
      {block.requests.map((message) => renderMessage(message))}
      {(turn_activity.showsHeader({ ...block, work: timeline.work }) ||
        (block.finished &&
          (subagentEvents.length > 0 || !!visibleReviews?.length))) && (
        <div className="border-b pb-1">
          {hasWork ? (
            <button
              type="button"
              aria-expanded={open}
              className="text-muted-foreground hover:text-foreground flex cursor-pointer items-center gap-1 text-xs"
              onClick={() => setExpanded((value) => !value)}
            >
              {turn_activity.header(block.outcome, block.durationMs)}
              {open ? (
                <ChevronDownIcon className="size-3.5" />
              ) : (
                <ChevronRightIcon className="size-3.5" />
              )}
            </button>
          ) : (
            <p className="text-muted-foreground text-xs">
              {turn_activity.header(block.outcome, block.durationMs)}
            </p>
          )}
        </div>
      )}
      {decisions?.map((approvalReview, index) => (
        <p key={index} className="text-xs text-muted-foreground break-words">
          {approvalReview.decision === "needs_human"
            ? "Automatic review deferred to you for"
            : approvalReview.failure
              ? REVIEW_FAILURE[approvalReview.failure]
              : "Automatically declined"}{" "}
          <bdi>{reviewText(approvalReview.action)}</bdi>
          {approvalReview.decision === "declined" &&
            approvalReview.riskLevel &&
            ` (${approvalReview.riskLevel} risk)`}
          {approvalReview.decision === "declined" &&
            approvalReview.rationale && (
              <span className="block">
                <bdi>{approvalReview.rationale}</bdi>
              </span>
            )}
          {approvalReview.reviewId &&
            onReconsider &&
            (approvalReview.reconsidered ? (
              <span className="block">Reconsideration requested.</span>
            ) : (
              <button
                type="button"
                className="block cursor-pointer underline underline-offset-2"
                onClick={() => onReconsider(approvalReview.reviewId!)}
              >
                Request reconsideration
              </button>
            ))}
        </p>
      ))}
      {open &&
        timeline.work.map((item) =>
          item.kind === "compaction" ? (
            <CompactionNotice
              key={item.compaction.id}
              summary={item.compaction.summary}
              elapsedMs={compactionDurations?.get(item.compaction.id)}
            />
          ) : item.kind === "commentary" ? (
            <ChatMessageView
              key={item.message.messageId}
              // A turn's actions sit under its final answer only.
              actions={{ hidden: true }}
              loadAttachmentPreview={loadAttachmentPreview}
              message={{
                id: item.message.messageId,
                role: item.message.role,
                parts: native_message_parts.of(item.message),
              }}
            />
          ) : item.kind === "subagent" ? (
            <SubagentEventRow
              key={item.key}
              event={item.event}
              onOpen={onOpenSubagent}
            />
          ) : item.kind === "subagent-group" ? (
            <SubagentStartGroup
              key={item.key}
              group={item}
              onOpen={onOpenSubagent}
              reviewCounts={reviewCounts}
            />
          ) : (
            <ToolCallGroupView
              key={item.key}
              entries={item.calls.map(native_tool_parts.entry)}
              loadToolImage={loadToolImage}
              reviewCounts={reviewCounts}
            />
          )
        )}
      {open && timeline.unplaced.length > 0 && (
        <section
          className="space-y-2"
          aria-label="Subagent events — relative order unavailable"
        >
          <p className="text-xs text-muted-foreground">
            Subagent events — relative order unavailable
          </p>
          {timeline.unplaced.map((event) => (
            <SubagentEventRow
              key={event.eventId}
              event={event}
              onOpen={onOpenSubagent}
            />
          ))}
        </section>
      )}
      {open && unplacedReviews.length > 0 && (
        <div className="text-xs text-muted-foreground" role="status">
          {unplacedReviews.length === 1 ? (
            <p className="truncate">
              Reviewing access ·{" "}
              <bdi>{reviewText(unplacedReviews[0].action)}</bdi>
            </p>
          ) : (
            <>
              Reviewing {unplacedReviews.length} approval requests
              {unplacedReviews.slice(0, 3).map((review, index) => (
                <bdi key={index} className="block truncate">
                  {reviewText(review.action)}
                </bdi>
              ))}
            </>
          )}
        </div>
      )}
      {block.answers.map((message, index) =>
        renderMessage(
          message,
          block.outcome === "succeeded" && index === block.answers.length - 1
        )
      )}
    </div>
  );
}

function TurnTimeDivider({ atMs }: { atMs: number }) {
  const date = new Date(atMs);
  const now = new Date();
  const daysAgo = differenceInCalendarDays(now, date);
  const day =
    daysAgo === 0 || daysAgo === 1
      ? new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(
          -daysAgo,
          "day"
        )
      : date.toLocaleDateString([], {
          month: "short",
          day: "numeric",
          year:
            date.getFullYear() === now.getFullYear() ? undefined : "numeric",
        });
  return (
    <time
      dateTime={date.toISOString()}
      className="text-muted-foreground mt-4 block text-center text-xs font-light first-letter:uppercase"
    >
      <span className="font-normal">{day}</span>{" "}
      {date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
    </time>
  );
}

function ModelChangeDivider({ from, to }: { from: string; to: string }) {
  const fromLabel = modelLabel(from);
  const toLabel = modelLabel(to);
  const sameLabel = fromLabel === toLabel;
  return (
    <p className="flex w-full items-center gap-3 px-1 text-center text-xs text-muted-foreground select-none">
      <span aria-hidden className="h-px min-w-2 flex-1 bg-border" />
      <span className="flex min-w-0 items-center gap-1.5">
        <BoxIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 wrap-anywhere">
          Model changed from {sameLabel ? from : fromLabel} to{" "}
          {sameLabel ? to : toLabel}.
        </span>
      </span>
      <span aria-hidden className="h-px min-w-2 flex-1 bg-border" />
    </p>
  );
}

function modelLabel(id: string): string {
  if (isChatGptSubscriptionModelId(id))
    return CHATGPT_SUBSCRIPTION_MODEL_METADATA[id].label;
  return models.text.modelSpecById(id)?.label ?? id;
}

const subagentRowClass =
  "flex w-full items-center gap-2 rounded-md py-1 text-left text-xs text-[color-mix(in_oklab,var(--color-muted-foreground)_80%,var(--color-foreground))]";
const subagentNames = new Intl.ListFormat("en", { type: "conjunction" });

function SubagentStartGroup({
  group,
  onOpen,
  reviewCounts,
}: {
  group: Extract<turn_activity.TimelineItem, { kind: "subagent-group" }>;
  onOpen?: (childId: string, inputId: string) => void;
  reviewCounts: ReadonlyMap<string, number>;
}) {
  const caption =
    group.starts.length <= 3
      ? subagentNames.format(group.starts.map(({ item }) => item.event.name))
      : `${group.starts.length} subagents`;
  return (
    <Collapsible>
      <CollapsibleTrigger
        className={`group cursor-pointer hover:text-foreground ${subagentRowClass}`}
      >
        <span aria-hidden className="flex shrink-0 items-center gap-1">
          {group.starts.slice(0, 3).map(({ item }) => (
            <NativeSubagentIdentity
              key={item.key}
              childId={item.event.childId}
              className="size-5"
            />
          ))}
        </span>
        <span className="min-w-0 break-words">
          <bdi>{caption}</bdi> started working
        </span>
        <ChevronDownIcon
          aria-hidden
          className="size-3.5 shrink-0 group-data-[state=open]:rotate-180"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="ml-2.5 space-y-1 border-l pl-3">
        {group.starts.map(({ item, spawn }) => (
          <div key={item.key}>
            {spawn && (
              <ToolCallGroupView
                entries={[native_tool_parts.entry(spawn)]}
                reviewCounts={reviewCounts}
              />
            )}
            <SubagentEventRow event={item.event} onOpen={onOpen} />
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

function SubagentEventRow({
  event,
  onOpen,
}: {
  event: NativeSubagentLifecycleEvent;
  onOpen?: (childId: string, inputId: string) => void;
}) {
  const content = (
    <>
      <NativeSubagentIdentity childId={event.childId} className="size-5" />
      <span className="min-w-0 flex-1">
        <span className="font-medium transition-colors group-hover/subagent:text-foreground group-focus-visible/subagent:text-foreground">
          {event.name}
        </span>{" "}
        {event.kind === "started"
          ? "started working"
          : event.status === "failed"
            ? "failed"
            : event.status === "cancelled"
              ? "stopped"
              : event.status === "uncertain"
                ? "finished · result uncertain"
                : "finished"}
      </span>
    </>
  );
  return onOpen ? (
    <button
      type="button"
      className={`group/subagent ${subagentRowClass}`}
      onClick={() => onOpen(event.childId, event.inputId)}
    >
      {content}
    </button>
  ) : (
    <div className={subagentRowClass}>{content}</div>
  );
}

const REVIEW_FAILURE = {
  timed_out: "Automatic review timed out for",
  interrupted: "Automatic review interrupted for",
  unavailable: "Automatic review unavailable for",
  invalid_reply: "Automatic review failed for",
  needs_human: "Automatic review deferred to you for",
} as const;
