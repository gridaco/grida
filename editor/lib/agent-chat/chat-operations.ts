import {
  parseNativeChatReference,
  type NativeChatActivity,
  type NativeChatReference,
} from "@grida/desktop-bridge";

/** Presentation of a native chat operation. Only the host's result can supply links. */
export namespace ChatOperations {
  const verbs = {
    list_threads: ["Listing chats", "Listed chats", "Couldn’t list chats"],
    read_thread: ["Reading chat", "Read chat", "Couldn’t read chat"],
    create_thread: ["Creating chat", "Created chat", "Couldn’t create chat"],
    send_message_to_thread: [
      "Sending message to chat",
      "Sent message to chat",
      "Couldn’t send message to chat",
    ],
    wait_threads: [
      "Waiting for chats",
      "Waited for chats",
      "Couldn’t wait for chats",
    ],
    set_thread_title: ["Renaming chat", "Renamed chat", "Couldn’t rename chat"],
    archive_thread: [
      "Archiving chat",
      "Archived chat",
      "Couldn’t archive chat",
    ],
    unarchive_thread: [
      "Restoring chat",
      "Restored chat",
      "Couldn’t restore chat",
    ],
    fork_thread: ["Forking chat", "Forked chat", "Couldn’t fork chat"],
    delete_thread: [
      "Permanently deleting chat",
      "Permanently deleted chat",
      "Couldn’t permanently delete chat",
    ],
  } as const;
  type Tool = keyof typeof verbs;
  export type Call = NativeChatActivity & { title: Tool };

  export function is(call: NativeChatActivity): call is Call {
    return !call.source && Object.hasOwn(verbs, call.title);
  }

  /** A saved destination and its first message have independent outcomes. */
  export function createdChat(call: NativeChatActivity) {
    if (
      !is(call) ||
      call.title !== "create_thread" ||
      call.outcome === "running"
    )
      return;
    const result = row(call.output?.structured);
    if (
      result.created !== true ||
      (result.status !== "accepted" &&
        result.status !== "failed" &&
        result.status !== "unconfirmed")
    )
      return;
    const { reference } = target(result);
    if (reference)
      return { reference, title: string(row(call.input).title) ?? "New chat" };
  }

  export type Target = {
    name: string;
    id?: string;
    workspace?: string;
    reference?: NativeChatReference;
    status?: string;
    answer?: string;
    shortened?: boolean;
  };

  export type Display = {
    icon: "archive" | "clock" | "message" | "create" | "delete";
    title: string;
    summary?: string;
    target?: Target;
    rows: Target[];
    details: string[];
    message?: string;
  };

  /** Resolve an inline ID only when the observed owner and workspace agree. */
  export function referenceFor(
    calls: Iterable<NativeChatActivity>,
    id: string
  ) {
    let match: { reference: NativeChatReference; name: string } | undefined;
    for (const call of calls) {
      if (!is(call) || call.outcome !== "succeeded") continue;
      const { target, rows } = describe(call);
      for (const item of [target, ...rows]) {
        const reference = item?.reference;
        if (!reference || reference.session !== id) continue;
        if (
          match &&
          (match.reference.workspace !== reference.workspace ||
            match.reference.owner !== reference.owner)
        )
          return undefined;
        match = { reference, name: item.name };
      }
    }
    return match;
  }

  type Row = Record<string, unknown>;
  function row(value: unknown): Row {
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Row)
      : {};
  }
  function rows(value: unknown): Row[] {
    return Array.isArray(value) ? value.map(row) : [];
  }
  function string(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() ? value : undefined;
  }
  function count(n: number): string {
    return n + (n === 1 ? " chat" : " chats");
  }
  function status(value: Row): string {
    if (value.stale || value.cursorReset) return "Stale observation";
    if (value.changed === false && value.status !== "running")
      return "No new activity";
    switch (value.status) {
      case "needsApproval":
        return "Needs approval";
      case "needsAnswer":
        return "Needs an answer";
      case "running":
        return "Still working";
      case "stopping":
        return "Stopping";
      case "completed":
        return "Finished";
      case "failed":
        return "Failed";
      case "stopped":
        return "Stopped";
      case "paused":
        return "Paused";
      case "interrupted":
        return "Interrupted";
      case "uncertain":
        return "Result uncertain";
      case "queued":
        return "Queued";
      case "inputUnavailable":
        return "Input unavailable";
      case "idle":
      case "inactive":
        return "Idle";
      default:
        return "Unknown";
    }
  }

  function target(value: Row, state?: string, fallback?: string): Target {
    const id = string(value.threadId);
    const workspace = string(value.cwd);
    const reference =
      value.archived === true ||
      value.error === "chat_archived_restore_required"
        ? undefined
        : (parseNativeChatReference({
            workspace,
            session: id,
            owner: value.ownerId,
          }) ?? undefined);
    return {
      id,
      workspace,
      name: string(value.title) ?? fallback ?? id ?? "Chat",
      reference,
      status: state,
      shortened: value.truncated === true,
    };
  }

  function waitTarget(item: Row, unavailable?: "Unavailable" | "Not observed") {
    const { threadId, cwd, targetIndex } = item;
    const result = unavailable
      ? target({ threadId, cwd }, unavailable)
      : target(item, status(item));
    // The host can omit even the owner's path to fit the response. The
    // request ordinal still distinguishes equal IDs across workspaces.
    if (
      !result.workspace &&
      typeof targetIndex === "number" &&
      Number.isSafeInteger(targetIndex) &&
      targetIndex >= 0
    )
      result.name = `Target ${targetIndex + 1} · ${result.name}`;
    return result;
  }

  function wait(display: Display, input: Row, result: Row, running: boolean) {
    const targets = rows(input.targets);
    if (targets.length) display.summary = count(targets.length);
    if (running) {
      // Requested IDs are labels only. They do not establish a target's state.
      display.rows = targets.map(({ threadId, cwd }) =>
        target({ threadId, cwd })
      );
      return;
    }
    const wake = row(result.wake);
    // Large waits can share a verified directory by owner. A requested
    // path or an unobserved target never establishes a link.
    const workspaces = row(result.workspaces);
    const observations = rows(result.observations).map((item): Row => {
      const owner = string(item.ownerId);
      return item.cwd === undefined && owner && Object.hasOwn(workspaces, owner)
        ? { ...item, cwd: workspaces[owner] }
        : item;
    });
    const unavailable = rows(result.errors);
    const winner = observations.find(
      (item) =>
        item.threadId === wake.threadId &&
        item.ownerId === wake.ownerId &&
        !!wake.threadId
    );
    display.rows = [
      ...observations.map((item) => ({
        ...waitTarget(item),
        answer:
          !item.stale &&
          !item.cursorReset &&
          item.inputMatched !== false &&
          item.changed !== false
            ? string(item.lastAssistantMessage)
            : undefined,
      })),
      ...unavailable.map((item) => waitTarget(item, "Unavailable")),
      ...rows(result.unobserved).map((item) =>
        waitTarget(item, "Not observed")
      ),
    ];
    if (result.status === "input") {
      display.title = "Wait interrupted by new input";
      display.summary = undefined;
    } else if (winner) display.summary = status(winner);
    else if (observations.length === 1)
      display.summary = status(observations[0]);
    else if (
      display.rows.length &&
      display.rows.every((item) => item.status === "No new activity")
    )
      display.summary = "No new activity";
    else if (result.timedOut)
      display.summary = observations.some((item) => item.status === "running")
        ? "Still working"
        : observations.length
          ? "No new activity"
          : "Timed out";
    if (unavailable.length) {
      const errors = unavailable.length + " unavailable";
      display.summary = winner ? display.summary + " · " + errors : errors;
    }
  }

  const lifecycleStatuses = {
    set_thread_title: "renamed",
    archive_thread: "archived",
    unarchive_thread: "restored",
    fork_thread: "forked",
    delete_thread: "deleted",
  } as const;

  function lifecycle(
    display: Display,
    tool: keyof typeof lifecycleStatuses,
    result: Row,
    succeeded: boolean
  ) {
    if (!succeeded || !string(result.threadId)) return;
    const status = lifecycleStatuses[tool];
    const partial =
      result.status === "partial" && result.targetStatus === status;
    if (result.status !== status && !partial) return;
    display.target =
      tool === "delete_thread"
        ? target({ threadId: result.threadId, title: result.title })
        : target(
            result,
            undefined,
            tool === "fork_thread" ? "New fork" : undefined
          );
    if (partial) {
      display.title += " with exceptions";
      const failed = rows(result.failures);
      const { failedCount } = result;
      const total =
        typeof failedCount === "number" &&
        Number.isSafeInteger(failedCount) &&
        failedCount >= failed.length
          ? failedCount
          : failed.length;
      display.summary = `${count(total)} unavailable`;
      display.rows = failed.map((child) =>
        target(
          { threadId: child.threadId },
          lifecycleError(child.error) ?? "Unavailable"
        )
      );
    } else if (
      tool === "delete_thread" &&
      typeof result.ownedChildren === "number" &&
      Number.isSafeInteger(result.ownedChildren) &&
      result.ownedChildren > 0
    ) {
      display.details.push(
        `${count(result.ownedChildren)} spawned from this chat also deleted`
      );
    }
  }

  function lifecycleError(value: unknown): string | undefined {
    switch (value) {
      case "permission_declined":
        return "Declined";
      case "session_catalog_revision_changed":
      case "stale_session_revision":
      case "session_deletion_dependencies_changed":
        return "The chat changed. Review its current state before trying again.";
      case "session_deletion_requires_idle":
      case "session_archive_requires_idle":
        return "The chat or its spawned work is busy.";
      case "chat_archive_self":
      case "chat_delete_self":
        return "Choose another saved chat.";
      case "session_catalog_scope_mismatch":
      case "chat_scope_unavailable":
        return "The chat is unavailable in this workspace.";
      default:
        return undefined;
    }
  }

  export function describe(call: Call): Display {
    const input = row(call.input);
    const output = row(call.output?.structured);
    const running = call.outcome === "running";
    const success = call.outcome === "succeeded";
    const archive = call.title === "list_threads" && input.archived === true;
    const checking = call.title === "wait_threads" && input.timeoutMs === 0;
    const [active, done, failed] = archive
      ? [
          "Listing archived chats",
          "Listed archived chats",
          "Couldn’t list archived chats",
        ]
      : checking
        ? [
            "Checking chat status",
            "Checked chat status",
            "Couldn’t wait for chats",
          ]
        : verbs[call.title];
    const display: Display = {
      icon:
        archive ||
        call.title === "archive_thread" ||
        call.title === "unarchive_thread"
          ? "archive"
          : call.title === "wait_threads"
            ? "clock"
            : call.title === "create_thread" ||
                call.title === "fork_thread" ||
                call.title === "set_thread_title"
              ? "create"
              : call.title === "delete_thread"
                ? "delete"
                : "message",
      title: running ? active : success ? done : failed,
      rows: [],
      details: [],
    };
    if (call.outcome === "cancelled")
      display.title =
        call.title === "wait_threads"
          ? "Stopped waiting"
          : "Cancelled chat operation";
    if (call.outcome === "uncertain") display.title = "Chat outcome unknown";
    const cwd = string(output.cwd) ?? string(input.cwd);
    switch (call.title) {
      case "wait_threads":
        wait(display, input, output, running);
        break;
      case "set_thread_title":
      case "archive_thread":
      case "unarchive_thread":
      case "fork_thread":
      case "delete_thread":
        lifecycle(display, call.title, output, success);
        if (running && call.title === "archive_thread" && input.ifIdle === true)
          display.details.push("Only if idle");
        if (running && call.title === "set_thread_title" && string(input.title))
          display.details.push(`New title: ${input.title}`);
        break;
      case "list_threads":
        if (success && Array.isArray(output.threads)) {
          display.rows = rows(output.threads).map((item) =>
            target(
              { ...item, cwd: output.cwd, ownerId: output.ownerId },
              status(item)
            )
          );
          display.summary = count(display.rows.length);
        }
        if (output.nextCursor) display.details.push("More chats available");
        if (cwd) display.details.push(cwd);
        break;
      case "read_thread": {
        if (output.threadId) display.target = target(output);
        if (input.metadataOnly) display.details.push("Chat details only");
        if (input.itemCursor || input.turnCursor)
          display.details.push("Earlier history");
        if (Array.isArray(output.items)) {
          const n = output.items.length;
          display.details.push(n + (n === 1 ? " record" : " records"));
        }
        if (output.itemCursor || output.turnCursor)
          display.details.push("More history available");
        if (input.includeOutputs)
          display.details.push("Tool results requested");
        break;
      }
      default: {
        const created =
          call.title === "create_thread" && output.created === true;
        const unconfirmed =
          output.status === "unconfirmed" || call.outcome === "uncertain";
        if (created) display.title = "Created chat";
        if (output.threadId && output.status !== "missing")
          display.target = target(
            output,
            undefined,
            created ? string(input.title) : undefined
          );
        if (unconfirmed) {
          if (created || call.outcome !== "uncertain")
            display.summary = "Delivery unconfirmed";
          else display.title = "Delivery unconfirmed";
          display.details.push("Check status before retrying.");
        } else if (created && !success)
          display.summary = "First message rejected";
        else if (output.status === "accepted") {
          if (output.disposition === "steered")
            display.summary = "Joined current turn";
          if (string(output.inputId))
            display.details.push("Accepted input " + output.inputId);
        } else if (success) {
          display.title = "Delivery unconfirmed";
          display.details.push("Check status before retrying.");
        }
        if (output.settings === "applied")
          display.details.push("Settings applied");
        if (output.settings === "unchanged")
          display.details.push("Settings unchanged");
        const choices = [input.model, input.reasoningEffort, input.speed]
          .map(string)
          .filter(Boolean);
        if (choices.length) display.details.push(choices.join(" · "));
        display.message = string(input.message);
        break;
      }
    }
    if (
      call.title !== "wait_threads" &&
      call.title !== "list_threads" &&
      !display.target
    ) {
      const name =
        input.threadId === "parent"
          ? "Main chat"
          : (string(input.threadId) ?? string(input.title));
      if (name) display.target = { name, workspace: cwd };
      else if (cwd) display.details.push(cwd);
    }
    if (!success) {
      const detail = string(output.error) ?? string(call.output?.text);
      if (detail === "chat_archived_restore_required")
        display.details.push("Restore the archived chat before sending.");
      else if (detail === "chat_not_ready")
        display.details.push(
          "Open the chat to check what’s blocking delivery."
        );
      else if (detail)
        display.details.push(
          Object.hasOwn(lifecycleStatuses, call.title)
            ? (lifecycleError(detail) ?? detail)
            : detail
        );
    }
    if (output.truncated || call.output?.truncated)
      display.details.push("Some details shortened");
    return display;
  }
}
