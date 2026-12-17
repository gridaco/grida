"use client";

import { useId, type ReactNode } from "react";
import type {
  NativeChatApproval,
  NativeChatApprovalDecision,
} from "@grida/desktop-bridge";
import { Button } from "@app/ui/components/button";
import { ShieldIcon } from "lucide-react";
import { AgentPromptCard } from "@/kits/agent-chat/prompt-card";

const APPROVAL_ACTION = {
  read_file: "Read file",
  list_files: "List folder",
  search_text: "Search files",
  write_file: "Replace file",
  edit_file: "Edit file",
} as const;
const FILE_REASON = {
  read_file: "The agent is asking for permission to read this file.",
  list_files: "The agent is asking for permission to list this folder.",
  search_text: "The agent is asking for permission to search this folder.",
  write_file:
    "The agent is asking for permission to replace its settings file.",
  edit_file: "The agent is asking for permission to edit its settings file.",
} as const;
const REVIEW_FAILURE = {
  timed_out: "Automatic review timed out.",
  interrupted: "Automatic review was interrupted.",
  unavailable: "Automatic review was unavailable.",
  invalid_reply: "The reviewer could not give a valid decision.",
  needs_human: "The reviewer needs your decision.",
} as const;

// GRIDA-SEC-004: Display the captured action and scope. The response carries
// only the choice back to the controller with its retained review token.
export function AgentApprovalPrompt({
  approval,
  recipient,
  disabled,
  onDecision,
}: {
  approval: NativeChatApproval;
  /** Optional host-resolved shortcut. The exact reviewed IDs remain visible. */
  recipient?: ReactNode;
  disabled?: boolean;
  onDecision: (decision: NativeChatApprovalDecision) => void | Promise<void>;
}) {
  const reasonId = useId();
  const command = approval.tool === "exec_command" ? approval : undefined;
  const escalated =
    command?.sandboxPermissions === "require_escalated" ? command : undefined;
  const confined =
    command?.sandboxPermissions !== "require_escalated" ? command : undefined;
  const scope = command?.scope;
  const delivery =
    approval.tool === "send_message_to_thread" ||
    approval.tool === "create_thread";
  const lifecycle =
    approval.tool === "saved_chat_lifecycle" ? approval : undefined;
  const verified =
    scope && (!escalated || (escalated.access && escalated.network));
  const status = approval.reviewFailure
    ? REVIEW_FAILURE[approval.reviewFailure]
    : approval.reviewHandoff
      ? "Automatic review needs your decision."
      : undefined;
  return (
    <AgentPromptCard
      key={approval.reviewId}
      role="group"
      aria-label="Permission approval"
      aria-describedby={reasonId}
      className={
        delivery ? "min-h-40 grid-rows-[auto_minmax(0,1fr)_auto]" : "shrink-0"
      }
    >
      <div className="min-w-0 space-y-1 px-2">
        <div className="flex min-h-6 items-start gap-2">
          <ShieldIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          />
          <p id={reasonId} dir="auto" className="min-w-0 wrap-anywhere">
            {approvalReason(approval)}
          </p>
        </div>
        {status && (
          <p role="status" className="pl-6 text-xs text-muted-foreground">
            {status}
          </p>
        )}
      </div>
      <div
        className="max-h-[min(32vh,12rem)] min-w-0 overflow-y-auto px-2 wrap-anywhere [scrollbar-width:thin]"
        role="region"
        aria-label={
          delivery
            ? "Message and destination"
            : lifecycle
              ? "Saved chat and action"
              : command
                ? "Command and permissions"
                : "File and permissions"
        }
        tabIndex={0}
      >
        {approval.tool === "send_message_to_thread" && recipient && (
          <div className="flex min-w-0 items-center gap-1">
            <span className="text-muted-foreground">To</span>
            {recipient}
          </div>
        )}
        <div
          className={`space-y-0.5 text-xs whitespace-pre-wrap text-foreground/80 ${
            delivery ? "" : "font-mono"
          }`}
        >
          {delivery ? (
            <>
              {approval.title && (
                <div>New chat {reviewText(approval.title)}</div>
              )}
              <p className="py-1 text-sm text-foreground">
                Message {reviewText(approval.message)}
              </p>
              {approval.model && <div>Model {reviewText(approval.model)}</div>}
              {approval.reasoningEffort && (
                <div>Reasoning {approval.reasoningEffort}</div>
              )}
              {approval.speed && <div>Speed {approval.speed}</div>}
              <div>Working folder {reviewText(approval.cwd)}</div>
              {approval.tool === "send_message_to_thread" && (
                <>
                  <div>Chat ID {reviewText(approval.threadId)}</div>
                  {approval.ownerId && (
                    <div>Owner {reviewText(approval.ownerId)}</div>
                  )}
                </>
              )}
            </>
          ) : approval.tool === "saved_chat_lifecycle" ? (
            <>
              <div>Chat {reviewText(approval.title ?? "Untitled chat")}</div>
              <div>Chat ID {reviewText(approval.threadId)}</div>
              <div>Working folder {reviewText(approval.cwd)}</div>
              {approval.action.kind === "rename" && (
                <div>New title {reviewText(approval.action.title)}</div>
              )}
              {approval.action.kind === "delete" &&
                approval.action.ownedChildren > 0 && (
                  <div>Spawned chats {approval.action.ownedChildren}</div>
                )}
            </>
          ) : approval.tool === "exec_command" ? (
            <>
              <div>Command {reviewText(approval.command)}</div>
              <div>Shell {reviewText(approval.executable)}</div>
              {confined &&
                scope &&
                scope.resolvedExecutable !== approval.executable && (
                  <div>
                    Resolved shell {reviewText(scope.resolvedExecutable)}
                  </div>
                )}
              <div>
                Working folder {reviewText(scope?.resolvedCwd ?? approval.cwd)}
              </div>
              <div>
                {confined?.network ? (
                  <>
                    Destination {reviewText(confined.network.host)} port{" "}
                    {confined.network.port}
                  </>
                ) : verified && escalated?.network?.kind === "listen" ? (
                  <>
                    Incoming TCP on port {escalated.network.port}. The command
                    chooses the listen address. It can connect to loopback on
                    that port for readiness checks.
                  </>
                ) : verified &&
                  (escalated?.network?.kind === "managed" ||
                    confined?.managedNetwork) ? (
                  "Outbound destinations are approved separately as the command connects."
                ) : verified ? (
                  "Network access denied"
                ) : null}
              </div>
              {confined?.network && verified && (
                <p className="font-sans">
                  This command can reconnect to this host and port while it
                  runs.
                </p>
              )}
              {escalated?.access === "read_write" &&
                verified &&
                escalated.network?.kind === "denied" && (
                  <p className="font-sans">
                    This command can change version-control metadata in the
                    project.
                  </p>
                )}
              {confined?.process && verified && (
                <p className="font-sans">
                  {confined.process === "terminal"
                    ? "The command can accept terminal input and may keep running after this turn."
                    : "The command may keep running after this turn."}
                </p>
              )}
              {escalated && verified && (
                <p className="font-sans">
                  Protected locations stay restricted. It may keep running after
                  this turn.
                </p>
              )}
              {verified ? (
                <>
                  <div>
                    {scope.diskRead
                      ? "Can read files outside the project, except protected locations."
                      : "File reads are limited to the listed folders and runtime paths."}
                  </div>
                  {scope.readRoots.length > 0 && (
                    <div>
                      Read folders {scope.readRoots.map(reviewText).join(", ")}
                    </div>
                  )}
                  <div>
                    {scope.writeRoots.length
                      ? "Writable folders " +
                        scope.writeRoots.map(reviewText).join(", ")
                      : "No writable project folders"}
                  </div>
                  {scope.privateTempWrite && (
                    <div>Can write private temporary files.</div>
                  )}
                  {(scope.runtimeRoots.length > 0 ||
                    scope.environmentNames.length > 0) && (
                    <details>
                      <summary>Runtime paths and environment</summary>
                      {scope.runtimeRoots.length > 0 && (
                        <div>
                          Runtime paths{" "}
                          {scope.runtimeRoots.map(reviewText).join(", ")}
                        </div>
                      )}
                      {scope.environmentNames.length > 0 && (
                        <div>
                          Environment variables{" "}
                          {scope.environmentNames.map(reviewText).join(", ")}
                        </div>
                      )}
                    </details>
                  )}
                </>
              ) : (
                <p>
                  The host could not verify this command’s permissions. Decline
                  this request to continue.
                </p>
              )}
            </>
          ) : (
            <>
              <div>
                {APPROVAL_ACTION[approval.tool]}{" "}
                {reviewText(
                  approval.root === "/"
                    ? "/" + approval.relativePath
                    : approval.relativePath || "."
                )}
              </div>
              {approval.root !== "/" && (
                <div>Folder {reviewText(approval.root)}</div>
              )}
              {approval.query !== undefined && (
                <div>Search {reviewText(approval.query)}</div>
              )}
            </>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="text-sm font-normal"
          disabled={disabled}
          onClick={() => void onDecision("decline")}
        >
          Decline
        </Button>
        <Button
          type="button"
          size="xs"
          className="text-sm font-normal"
          disabled={disabled || (command !== undefined && !verified)}
          onClick={() => void onDecision("approve_once")}
        >
          {lifecycle?.action.kind === "delete"
            ? "Review deletion"
            : "Allow once"}
        </Button>
      </div>
    </AgentPromptCard>
  );
}

function approvalReason(approval: NativeChatApproval): string {
  switch (approval.tool) {
    case "create_thread":
      return "Create a saved chat and send this message?";
    case "send_message_to_thread":
      return "Send this message to the other chat? It can start or steer its work.";
    case "saved_chat_lifecycle":
      switch (approval.action.kind) {
        case "rename":
          return "Rename this saved chat?";
        case "archive":
          return approval.action.ifIdle
            ? "Archive this saved chat and its spawned chats if all are idle?"
            : "Archive this saved chat and its spawned chats? Ongoing work will stop.";
        case "restore":
          return "Restore this saved chat and its archived spawned chats?";
        case "fork":
          return "Create a separate chat from this chat’s completed history?";
        case "delete":
          return "The agent is asking to permanently delete this saved chat.";
      }
    case "exec_command":
      if (approval.sandboxPermissions === "require_escalated") {
        const reason = approval.justification?.trim();
        if (reason) return escapeInvisible(reason);
        switch (approval.network?.kind) {
          case "listen":
            return "The agent is asking to run a command that listens for connections.";
          case "managed":
            return "The agent is asking to run a command that can request network access.";
          case "denied":
            return "The agent is asking to run a command with additional file access.";
          default:
            return "The agent is asking to run this command again with additional access.";
        }
      }
      if (approval.network)
        return "The agent is asking to let this command connect to a network destination.";
      if (approval.managedNetwork)
        return "The agent is asking to run a command that can request network access.";
      return "The agent is asking to run this command in the sandbox.";
    default:
      return FILE_REASON[approval.tool];
  }
}

/** Quote untrusted approval details and make invisible controls visible. */
export function reviewText(value: string): string {
  return escapeInvisible(JSON.stringify(value));
}

function escapeInvisible(value: string): string {
  return value.replace(
    /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu,
    (char) => {
      const hex = char.codePointAt(0)!.toString(16);
      return hex.length <= 4 ? `\\u${hex.padStart(4, "0")}` : `\\u{${hex}}`;
    }
  );
}
