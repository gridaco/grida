import { expect, it } from "vitest";
import { ChatOperations } from "./chat-operations";
import { turn_activity } from "./turn-activity";

const target = { cwd: "/film", ownerId: "local", threadId: "lighting" };
const other = { ...target, threadId: "colour" };
const call = (
  title: ChatOperations.Call["title"],
  input: unknown = {},
  structured?: unknown,
  outcome: ChatOperations.Call["outcome"] = "succeeded"
): ChatOperations.Call => ({
  kind: "other",
  title,
  input,
  callId: title,
  outcome,
  ...(structured !== undefined && {
    output: { text: "", truncated: false, structured },
  }),
});

it("retains separate native activities ordered across live calls, answers and other tools", () => {
  const calls = (
    [
      "list_threads",
      "read_thread",
      "create_thread",
      "send_message_to_thread",
      "wait_threads",
    ] as const
  ).map((title) => call(title));
  expect(ChatOperations.is({ ...calls[0], source: "external" })).toBe(false);
  expect(ChatOperations.is({ ...calls[0], title: "constructor" })).toBe(false);
  const file = { ...calls[0], title: "read_file", callId: "file" };
  const timeline = turn_activity.merge(
    [
      {
        kind: "activity",
        key: "file",
        calls: [file, ...calls, { ...file, callId: "last" }],
      },
    ],
    [],
    "root"
  );
  expect(
    timeline.work.map((item) =>
      item.kind === "activity" ? item.calls.length : null
    )
  ).toEqual([1, 1, 1, 1, 1, 1, 1]);
  expect(
    calls.map(
      (x) => ChatOperations.describe({ ...x, outcome: "running" }).title
    )
  ).toEqual([
    "Listing chats",
    "Reading chat",
    "Creating chat",
    "Sending message to chat",
    "Waiting for chats",
  ]);
  expect(
    calls.map((x) => ChatOperations.describe({ ...x, outcome: "failed" }).title)
  ).toEqual([
    "Couldn’t list chats",
    "Couldn’t read chat",
    "Couldn’t create chat",
    "Couldn’t send message to chat",
    "Couldn’t wait for chats",
  ]);
});

it("distinguishes an empty archive, an earlier history page and a clipped continuation without echoing history", () => {
  const archive = ChatOperations.describe(
    call("list_threads", { archived: true }, { threads: [] })
  );
  expect(archive).toMatchObject({
    icon: "archive",
    title: "Listed archived chats",
    summary: "0 chats",
  });
  const list = ChatOperations.describe(
    call(
      "list_threads",
      {},
      {
        ...target,
        threads: [
          {
            threadId: target.threadId,
            title: "Lighting",
            status: "needsApproval",
          },
          { ...other, title: "Lighting", status: "idle" },
        ],
        nextCursor: "next",
      }
    )
  );
  expect(list.rows.map((t) => t.reference?.session)).toEqual([
    "lighting",
    "colour",
  ]);
  expect(list.rows[0].status).toBe("Needs approval");
  expect(list.details).toContain("More chats available");
  const read = ChatOperations.describe(
    call(
      "read_thread",
      { itemCursor: "at" },
      {
        ...target,
        items: [{ text: "private decision" }],
        itemCursor: "next",
        truncated: true,
      }
    )
  );
  expect(read.details).toEqual([
    "Earlier history",
    "1 record",
    "More history available",
    "Some details shortened",
  ]);
  expect(JSON.stringify(read)).not.toContain("private decision");
});

it("links saved lifecycle outcomes from their verified result and explains partial changes", () => {
  for (const [tool, status] of [
    ["set_thread_title", "renamed"],
    ["archive_thread", "archived"],
    ["unarchive_thread", "restored"],
    ["fork_thread", "forked"],
  ] as const) {
    const display = ChatOperations.describe(
      call(tool, other, { ...target, status, title: "Lighting" })
    );
    expect(display.target?.reference).toEqual({
      workspace: "/film",
      owner: "local",
      session: "lighting",
    });
  }
  const partial = ChatOperations.describe(
    call(
      "unarchive_thread",
      {},
      {
        ...target,
        status: "partial",
        targetStatus: "restored",
        failures: [{ threadId: "lighting-preview", error: "session_missing" }],
      }
    )
  );
  expect(partial.title).toBe("Restored chat with exceptions");
  expect(partial.summary).toBe("1 chat unavailable");
  expect(partial.target?.reference?.session).toBe("lighting");
  expect(
    partial.rows.map((item) => [item.name, item.status, item.reference])
  ).toEqual([["lighting-preview", "Unavailable", undefined]]);
  const requested = ChatOperations.describe(
    call("archive_thread", target, undefined, "running")
  );
  expect(requested.target?.reference).toBeUndefined();
});

it("reports the full number of failed archive changes when details are shortened", () => {
  const result = {
    ...target,
    status: "partial",
    targetStatus: "archived",
    truncated: true,
    failures: [{ threadId: "lighting-preview", error: "session_missing" }],
  };
  const describe = (failedCount: number) =>
    ChatOperations.describe(
      call("archive_thread", {}, { ...result, failedCount })
    );
  expect(describe(129)).toMatchObject({
    summary: "129 chats unavailable",
    rows: [{ name: "lighting-preview", status: "Unavailable" }],
  });
  expect(describe(0).summary).toBe("1 chat unavailable");
});

it("describes permanent deletion without linking the retired chat", () => {
  const deleted = ChatOperations.describe(
    call("delete_thread", target, {
      ...target,
      status: "deleted",
      title: "Lighting",
      ownedChildren: 1,
    })
  );
  expect(deleted.title).toBe("Permanently deleted chat");
  expect(deleted.target?.name).toBe("Lighting");
  expect(deleted.target?.reference).toBeUndefined();
  expect(deleted.details).toContain(
    "1 chat spawned from this chat also deleted"
  );
});

it("separates the creation, first acceptance and settings receipts", () => {
  const input = {
    title: "Colour pass",
    message: "Keep the sky blue.\n\nActually, midnight blue.",
  };
  const receipt = { ...other, created: true, settings: "applied" };
  const rejected = ChatOperations.describe(
    call("create_thread", input, { ...receipt, status: "failed" }, "failed")
  );
  expect(rejected).toMatchObject({
    title: "Created chat",
    summary: "First message rejected",
    message: input.message,
    target: { reference: { session: "colour" } },
  });
  expect(rejected.details).toContain("Settings applied");
  const unknown = ChatOperations.describe(
    call(
      "send_message_to_thread",
      input,
      { ...other, status: "unconfirmed" },
      "failed"
    )
  );
  expect(unknown.summary).toBe("Delivery unconfirmed");
  expect(unknown.details).toContain("Check status before retrying.");
  const delivered = ChatOperations.describe(
    call("send_message_to_thread", input, {
      ...other,
      status: "accepted",
      disposition: "steered",
      inputId: "correction",
    })
  );
  expect(delivered).toMatchObject({
    title: "Sent message to chat",
    summary: "Joined current turn",
  });
  expect(delivered.details).toContain("Accepted input correction");
  const unverified = ChatOperations.describe(
    call("read_thread", target, undefined, "failed")
  );
  expect(unverified.target?.reference).toBeUndefined();
});

it("explains that an archived destination must be restored without offering a link or retry", () => {
  const rejected = ChatOperations.describe(
    call(
      "send_message_to_thread",
      other,
      {
        ...other,
        error: "chat_archived_restore_required",
        status: "failed",
        settings: "applied",
      },
      "failed"
    )
  );
  expect(rejected.title).toBe("Couldn’t send message to chat");
  expect(rejected.target?.reference).toBeUndefined();
  expect(rejected.details).toEqual([
    "Settings applied",
    "Restore the archived chat before sending.",
  ]);
});

it("resolves a compact wait only through the observed owner’s workspace", () => {
  const input = { targets: [target, other] };
  const result = {
    truncated: true,
    workspaces: { local: "/film" },
    wake: target,
    observations: [
      {
        targetIndex: 0,
        threadId: "lighting",
        ownerId: "local",
        status: "needsApproval",
      },
      {
        targetIndex: 1,
        threadId: "colour",
        ownerId: "different",
        status: "running",
      },
    ],
    unobserved: [{ targetIndex: 2, threadId: "another", ownerId: "local" }],
  };
  const display = ChatOperations.describe(call("wait_threads", input, result));
  expect(display.summary).toBe("Needs approval");
  expect(display.rows[0].reference).toEqual({
    workspace: "/film",
    session: "lighting",
    owner: "local",
  });
  expect(display.rows[1].reference).toBeUndefined();
  expect(display.rows[2].reference).toBeUndefined();
});

it("keeps compact same-ID wait targets distinct without trusting requested paths", () => {
  const targets = ["film", "draft", "archive", "studio"].map((name) => ({
    threadId: "same",
    cwd: "/" + name,
  }));
  const verified = { targetIndex: 0, threadId: "same", ownerId: "verified" };
  const uncertain = { targetIndex: 2, threadId: "same", ownerId: "unknown" };
  const display = ChatOperations.describe(
    call(
      "wait_threads",
      { targets },
      {
        truncated: true,
        workspaces: { verified: "/film" },
        wake: uncertain,
        observations: [
          { ...verified, status: "completed" },
          { ...uncertain, status: "uncertain" },
        ],
        errors: [{ targetIndex: 1, threadId: "same", ownerId: "verified" }],
        unobserved: [{ targetIndex: 3, threadId: "same", ownerId: "verified" }],
      }
    )
  );
  expect(display.summary).toBe("Result uncertain · 1 unavailable");
  expect(display.rows[0].reference).toEqual({
    session: "same",
    workspace: "/film",
    owner: "verified",
  });
  expect(
    display.rows.slice(1).map(({ name, status }) => [name, status])
  ).toEqual([
    ["Target 3 · same", "Result uncertain"],
    ["Target 2 · same", "Unavailable"],
    ["Target 4 · same", "Not observed"],
  ]);
  for (const item of display.rows.slice(1)) {
    expect(item.reference).toBeUndefined();
    expect(item.workspace).toBeUndefined();
  }
});

it("distinguishes a first wake, unobserved siblings, unavailable, unchanged and timed-out targets", () => {
  const input = { targets: [target, other] };
  const describe = (result: unknown) =>
    ChatOperations.describe(call("wait_threads", input, result));
  const winner = describe({
    wake: target,
    observations: [{ ...target, status: "needsAnswer" }],
    unobserved: [other],
  });
  expect(winner.summary).toBe("Needs an answer");
  expect(winner.rows.map((item) => item.status)).toEqual([
    "Needs an answer",
    "Not observed",
  ]);
  const partial = describe({
    observations: [{ ...target, status: "running" }],
    errors: [other],
  });
  expect(partial.summary).toBe("1 unavailable");
  expect(partial.rows[1].reference).toBeUndefined();
  expect(
    describe({
      timedOut: true,
      observations: [{ ...target, status: "running" }],
    }).summary
  ).toBe("Still working");
  const same = describe({
    timedOut: true,
    observations: [
      {
        ...target,
        changed: false,
        status: "completed",
        lastAssistantMessage: "old",
      },
    ],
  });
  expect(same.summary).toBe("No new activity");
  expect(same.rows[0].answer).toBeUndefined();
  const settled = describe({
    status: "observed",
    timedOut: false,
    wake: null,
    observations: [
      { ...target, changed: false, status: "completed" },
      { ...other, changed: false, status: "failed" },
    ],
  });
  expect(settled.summary).toBe("No new activity");
  expect(settled.rows.map(({ status }) => status)).toEqual([
    "No new activity",
    "No new activity",
  ]);
  expect(describe({ status: "input" }).title).toBe(
    "Wait interrupted by new input"
  );
  expect(
    ChatOperations.describe(call("wait_threads", { timeoutMs: 0 }, {})).title
  ).toBe("Checked chat status");
  expect(
    ChatOperations.describe(call("wait_threads", input, {}, "cancelled")).title
  ).toBe("Stopped waiting");
});
