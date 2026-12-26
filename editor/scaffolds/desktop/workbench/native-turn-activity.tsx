import {
  Fragment,
  useCallback,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { BoxIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { differenceInCalendarDays } from "date-fns";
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
  ActivityGroupView,
  ChatMessageView,
  CompactionNotice,
  ToolCallGroupView,
  workspace_links,
} from "@/kits/agent-chat";
import { native_tool_parts } from "@/lib/agent-chat/native-tool-parts";
import { ChatOperations } from "@/lib/agent-chat/chat-operations";
import { ResponseCards } from "@/lib/agent-chat/response-cards";
import type { NativeChatReferences } from "@/lib/agent-chat/native-chat-references";
import { NativeChatOperation } from "./native-chat-operation";
import { ChatReference } from "./native-chat-reference";
import { native_message_parts } from "@/lib/agent-chat/native-message-parts";
import { turn_activity } from "@/lib/agent-chat/turn-activity";
import { reviewText } from "../shared/agent-approval";
import { NativeSubagentIdentity } from "./native-subagent-identity";

/**
 * One turn of the native transcript. While the turn runs, its commentary and
 * activity stay in view. Once it finishes, they collapse beneath a header and
 * generated media and the final answer stay visible. Disclosure only reveals
 * recorded work.
 */
export function NativeTurnActivity({
  block,
  references,
  missingWork,
  reveal,
  renderMessage,
  showModelChanges = false,
  subagentEvents = [],
  approvalReviews,
  compactionDurations,
  onReconsider,
  onOpenSubagent,
  loadAttachmentPreview,
  loadToolImage,
  collectFxResult,
  openFxResult,
  loadGeneratedMedia,
}: {
  block: Extract<turn_activity.Block, { kind: "turn" }>;
  references?: NativeChatReferences;
  /** A direct jump and the live tail can cover opposite ends of a long turn. */
  missingWork?: ReactNode;
  reveal?: { messageId: string; dismiss(): void };
  showModelChanges?: boolean;
  approvalReviews?: NativeChatTurnRecord["approvalReviews"];
  compactionDurations?: ReadonlyMap<string, number>;
  onReconsider?: (reviewId: string) => void;
  renderMessage: (
    message: NativeChatMessage,
    completedAnswer?: boolean,
    createdChats?: readonly ResponseCards.CreatedChat[]
  ) => ReactNode;
  subagentEvents?: readonly NativeSubagentLifecycleEvent[];
  onOpenSubagent?: (childId: string, inputId: string) => void;
  loadAttachmentPreview?: (previewId: string) => Promise<Blob>;
  loadToolImage?: (previewId: string) => Promise<Blob>;
  collectFxResult?: (
    turnId: string,
    callId: string,
    operationId: string
  ) => Promise<void>;
  openFxResult?: (
    turnId: string,
    callId: string,
    operationId: string,
    outputName?: string
  ) => void;
  loadGeneratedMedia?: (previewId: string) => Promise<Blob>;
}) {
  const [expanded, setExpanded] = useState(false);
  const createdChats = useMemo(
    () => ResponseCards.createdChats(block),
    [block]
  );
  // A stopped turn shows its partial work as is; there is no answer to keep
  // apart from it.
  const stopped = block.outcome === "cancelled";
  const revealing =
    reveal &&
    block.work.some(
      (item) =>
        item.kind === "commentary" &&
        item.message.messageId === reveal.messageId
    );
  const open = !block.finished || stopped || expanded || !!revealing;
  const timeline = turn_activity.merge(
    block.work,
    subagentEvents,
    block.turnId
  );
  const staysVisible = (item: turn_activity.TimelineItem) =>
    (item.kind === "commentary" && !!item.message.delivery) ||
    (item.kind === "activity" &&
      item.calls.some(
        (call) =>
          ChatOperations.is(call) ||
          (!!loadGeneratedMedia &&
            (call.output?.generatedImage !== undefined ||
              call.output?.generatedVideo !== undefined)) ||
          !!call.fxOperations?.length
      ));
  const visibleWork = open ? timeline.work : timeline.work.filter(staysVisible);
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
            return item.agents.flatMap(({ assignments }) =>
              assignments.flatMap(({ spawn }) => (spawn ? [spawn.callId] : []))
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
    (timeline.work.some((item) => !staysVisible(item)) ||
      timeline.unplaced.length > 0 ||
      !!visibleReviews?.length) &&
    !stopped;
  const renderThreadReference = useCallback(
    (id: string, label: ReactNode) => {
      const target = ChatOperations.referenceFor(
        block.work.flatMap((item) =>
          item.kind === "activity" ? item.calls : []
        ),
        id
      );
      return target ? (
        <ChatReference
          reference={target.reference}
          references={references}
          fallback={target.name}
          inline
        />
      ) : (
        label
      );
    },
    [block.work, references]
  );
  const content = (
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
      {missingWork}
      {(turn_activity.showsHeader({ ...block, work: timeline.work }) ||
        (block.finished &&
          (subagentEvents.length > 0 || !!visibleReviews?.length))) && (
        <div className="border-b pb-1">
          <TurnDisclosure
            open={open}
            label={turn_activity.header(block.outcome, block.durationMs)}
            onToggle={
              hasWork
                ? () => {
                    if (revealing) reveal.dismiss();
                    setExpanded(!open);
                  }
                : undefined
            }
          />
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
      {visibleWork.map((item) =>
        item.kind === "compaction" ? (
          <CompactionNotice
            key={item.compaction.id}
            summary={item.compaction.summary}
            elapsedMs={compactionDurations?.get(item.compaction.id)}
          />
        ) : item.kind === "commentary" && item.message.delivery ? (
          <Fragment key={item.message.messageId}>
            {renderMessage(item.message)}
          </Fragment>
        ) : item.kind === "commentary" ? (
          <ChatMessageView
            key={item.message.messageId}
            revealText={reveal?.messageId === item.message.messageId}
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
            events={[item.event]}
            onOpen={onOpenSubagent}
          />
        ) : item.kind === "subagent-group" ? (
          <SubagentGroup
            key={item.key}
            group={item}
            onOpen={onOpenSubagent}
            reviewCounts={reviewCounts}
          />
        ) : ChatOperations.is(item.calls[0]) ? (
          <NativeChatOperation
            key={item.key}
            call={item.calls[0]}
            references={references}
          />
        ) : (
          <ToolCallGroupView
            key={item.key}
            entries={item.calls.map(native_tool_parts.entry)}
            turnFinished={block.finished}
            loadToolImage={loadToolImage}
            loadGeneratedMedia={loadGeneratedMedia}
            collectFxResult={
              collectFxResult &&
              ((callId, operationId) =>
                collectFxResult(block.turnId, callId, operationId))
            }
            openFxResult={
              openFxResult &&
              ((callId, operationId, outputName) =>
                openFxResult(block.turnId, callId, operationId, outputName))
            }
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
              events={[event]}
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
      {block.answers.map((message, index) => {
        const completedAnswer =
          block.outcome === "succeeded" && index === block.answers.length - 1;
        return renderMessage(
          message,
          completedAnswer,
          completedAnswer ? createdChats : undefined
        );
      })}
    </div>
  );
  return (
    <workspace_links.ThreadReference.Provider
      value={references ? renderThreadReference : null}
    >
      {content}
    </workspace_links.ThreadReference.Provider>
  );
}

export function TurnTimeDivider({ atMs }: { atMs: number }) {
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

export function TurnDisclosure({
  label,
  onToggle,
  open,
}: {
  label: string;
  onToggle?: () => void;
  open: boolean;
}) {
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return onToggle ? (
    <button
      type="button"
      aria-expanded={open}
      className="text-muted-foreground hover:text-foreground flex cursor-pointer items-center gap-1 text-xs"
      onClick={onToggle}
    >
      {label}
      <Chevron className="size-3.5" aria-hidden />
    </button>
  ) : (
    <p className="text-muted-foreground text-xs">{label}</p>
  );
}

export function ModelChangeDivider({ from, to }: { from: string; to: string }) {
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
  "flex w-full items-center gap-2 text-left text-xs text-muted-foreground";
const subagentNames = new Intl.ListFormat("en", { type: "conjunction" });

function SubagentGroup({
  group,
  onOpen,
  reviewCounts,
}: {
  group: Extract<turn_activity.TimelineItem, { kind: "subagent-group" }>;
  onOpen?: (childId: string, inputId: string) => void;
  reviewCounts: ReadonlyMap<string, number>;
}) {
  const { agents } = group;
  const names =
    agents.length <= 3
      ? subagentNames.format(agents.map(({ name }) => name))
      : `${agents.length} subagents`;
  const labels = agents.map(
    ({ assignments }) =>
      new Set(
        assignments.flatMap(({ events }) => events.map(subagentEventLabel))
      )
  );
  const kinds = new Set(labels.flatMap((labels) => [...labels]));
  const positions = agents.flatMap(({ assignments }) =>
    assignments.flatMap(({ events }) =>
      events.map((event) => event.activityOrder!)
    )
  );
  const interleaved = positions.some(
    (position, index) => index > 0 && position < positions[index - 1]
  );
  const outcomes = ["failed", "stopped", "finished · result uncertain"].flatMap(
    (label) => {
      const count = labels.filter((labels) => labels.has(label)).length;
      return count ? [`${count} ${label}`] : [];
    }
  );
  const title =
    kinds.size === 1
      ? `${names} ${[...kinds][0]}`
      : [`${names} worked`, ...outcomes].join(" · ");
  return (
    <ActivityGroupView
      title={title}
      leading={
        <span aria-hidden className="flex shrink-0 items-center gap-0.5">
          {agents.slice(0, 3).map(({ childId }) => (
            <NativeSubagentIdentity
              key={childId}
              childId={childId}
              className="size-3.5"
            />
          ))}
        </span>
      }
    >
      {agents.map(({ childId, name, assignments }) => {
        const rows = assignments.map(({ inputId, events, spawn }, index) => (
          <Fragment key={inputId}>
            {spawn && (
              <ToolCallGroupView
                entries={[native_tool_parts.entry(spawn)]}
                reviewCounts={reviewCounts}
              />
            )}
            <SubagentEventRow
              events={events}
              onOpen={onOpen}
              showPositions={interleaved}
              assignmentNumber={assignments.length > 1 ? index + 1 : undefined}
            />
          </Fragment>
        ));
        return assignments.length === 1 ? (
          <div key={childId} className="space-y-2">
            {rows}
          </div>
        ) : (
          <div key={childId} className="space-y-2">
            <div className={subagentRowClass}>
              <NativeSubagentIdentity childId={childId} className="size-3.5" />
              <bdi>{name}</bdi>
            </div>
            <div className="space-y-2 pl-5">{rows}</div>
          </div>
        );
      })}
    </ActivityGroupView>
  );
}

function SubagentEventRow({
  events,
  onOpen,
  assignmentNumber,
  showPositions = false,
}: {
  events: readonly NativeSubagentLifecycleEvent[];
  onOpen?: (childId: string, inputId: string) => void;
  assignmentNumber?: number;
  showPositions?: boolean;
}) {
  const { childId, inputId, name } = events[0];
  const content = (
    <>
      {assignmentNumber === undefined && (
        <NativeSubagentIdentity childId={childId} className="size-3.5" />
      )}
      <span className="min-w-0 flex-1">
        <bdi>
          {assignmentNumber === undefined
            ? name
            : `Assignment ${assignmentNumber}`}
        </bdi>{" "}
        {events
          .map((event) =>
            showPositions
              ? `#${event.activityOrder} ${subagentEventLabel(event)}`
              : subagentEventLabel(event)
          )
          .join(" · ")}
      </span>
    </>
  );
  return onOpen ? (
    <button
      type="button"
      className={`${subagentRowClass} cursor-pointer transition-colors hover:text-foreground focus-visible:text-foreground`}
      onClick={() => onOpen(childId, inputId)}
    >
      {content}
    </button>
  ) : (
    <div className={subagentRowClass}>{content}</div>
  );
}

function subagentEventLabel(event: NativeSubagentLifecycleEvent): string {
  if (event.kind === "started") return "started working";
  if (event.status === "failed") return "failed";
  if (event.status === "cancelled") return "stopped";
  if (event.status === "uncertain") return "finished · result uncertain";
  return "finished";
}

const REVIEW_FAILURE = {
  timed_out: "Automatic review timed out for",
  interrupted: "Automatic review interrupted for",
  unavailable: "Automatic review unavailable for",
  invalid_reply: "Automatic review failed for",
  needs_human: "Automatic review deferred to you for",
} as const;
