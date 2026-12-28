"use client";

import type { ReactNode } from "react";
import type { ChildActivity } from "@/lib/agent-chat/child-activity";
import { ActivityGroupView } from "./message";
import { SubagentIdentity } from "./subagent-identity";

const outcomes = {
  running: "started",
  completed: "finished",
  failed: "failed",
  cancelled: "stopped",
  uncertain: "· status unknown",
};

const toolOutcomes = {
  running: "Running",
  completed: "Finished",
  failed: "Failed",
  uncertain: "Status unknown",
};

/** Keep the child's tools between its own messages. Tool inputs, actions and
 * external resources do not have a place in this read-only transcript. */
function ChildTranscript({
  child,
  running,
}: {
  child: ChildActivity;
  running: boolean;
}) {
  const rows: ReactNode[] = [];
  let from = 0;
  function textUntil(end: number) {
    if (end > from) {
      rows.push(
        <p
          className="text-foreground whitespace-pre-wrap wrap-anywhere"
          key={from}
          dir="auto"
        >
          {child.text.slice(from, end)}
        </p>
      );
    }
    from = end;
  }
  for (const tool of child.tools) {
    textUntil(tool.textOffset ?? from);
    const status =
      tool.status === "running" && !running ? "uncertain" : tool.status;
    rows.push(
      <div key={tool.id} className="flex items-start justify-between gap-2">
        <bdi className="min-w-0 wrap-anywhere">{tool.title}</bdi>
        <span className={status === "failed" ? "text-destructive" : undefined}>
          {toolOutcomes[status]}
        </span>
      </div>
    );
  }
  textUntil(child.text.length);
  return (
    <div className="text-muted-foreground min-w-0 space-y-2 py-1 text-xs">
      {child.assignment && (
        <p dir="auto" className="wrap-anywhere">
          {child.assignment}
        </p>
      )}
      {rows}
      {child.truncated && <p>Only part of this activity is available.</p>}
    </div>
  );
}

/** Persisted running state alone cannot attest to a live child. */
export function ChildActivityView({
  child,
  active,
}: {
  child: ChildActivity;
  active: boolean;
}) {
  const name = child.parentName
    ? child.parentName + " › " + child.name
    : child.name;
  const status =
    child.status === "running" && !active ? "uncertain" : child.status;
  const waiting = status === "running" && child.waiting;
  const outcome = waiting ? "is waiting for input" : outcomes[status];
  const hasDetails =
    child.assignment || child.text || child.tools.length || child.truncated;
  return (
    <ActivityGroupView
      leading={<SubagentIdentity childId={child.id} className="size-3.5" />}
      title={name + " " + outcome}
      shimmer={status === "running" && !waiting}
    >
      {hasDetails ? (
        <ChildTranscript child={child} running={status === "running"} />
      ) : null}
    </ActivityGroupView>
  );
}
