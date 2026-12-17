import { act, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {
  DesktopNativeChat,
  NativeChatActivity,
  NativeChatMessage,
  NativeSubagentLifecycleEvent,
} from "@grida/desktop-bridge";
import { ChatMessageView } from "@/kits/agent-chat";
import { turn_activity } from "@/lib/agent-chat/turn-activity";
import { NativeChatReferences } from "@/lib/agent-chat/native-chat-references";
import { native_message_parts } from "@/lib/agent-chat/native-message-parts";
import { NativeTurnActivity } from "./native-turn-activity";
import { NativeChatOperation } from "./native-chat-operation";
import { NativeActivityFixtures } from "./native-agent-activity.fixtures";
import "@/app/ui.css";

type Fixture = Awaited<ReturnType<typeof NativeActivityFixtures.create>>;
let fixture: Fixture | undefined;
let root: Root | undefined;
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  act(() => root?.unmount());
  fixture?.dispose();
  document.body.replaceChildren();
});

// Entirely synthetic parent facts; the child observation/navigation is the
// production controller with the existing provider-free activity fixture.
function messages(ordered: boolean): NativeChatMessage[] {
  return [
    {
      messageId: "question",
      turnId: "parent-turn",
      role: "user",
      text: "Compare the approaches.",
    },
    {
      messageId: "before",
      turnId: "parent-turn",
      role: "assistant",
      text: "Before delegation.",
      phase: "progress",
      ...(ordered && { activityOrder: 1 }),
    },
    {
      messageId: "tools",
      turnId: "parent-turn",
      role: "assistant",
      text: "",
      activity: [
        {
          callId: "first-read",
          title: "read_file",
          kind: "read",
          outcome: "succeeded",
          input: { path: "first.ts" },
          ...(ordered && { activityOrder: 3 }),
        },
        {
          callId: "second-read",
          title: "read_file",
          kind: "read",
          outcome: "succeeded",
          input: { path: "second.ts" },
          ...(ordered && { activityOrder: 5 }),
        },
        {
          callId: "third-read",
          title: "read_file",
          kind: "read",
          outcome: "succeeded",
          input: { path: "third.ts" },
          ...(ordered && { activityOrder: 6 }),
        },
      ],
    },
    {
      messageId: "after",
      turnId: "parent-turn",
      role: "assistant",
      text: "Both children finished; I am still checking.",
      phase: "progress",
      ...(ordered && { activityOrder: 9 }),
    },
    {
      messageId: "answer",
      turnId: "parent-turn",
      role: "assistant",
      text: "Final parent answer.",
      phase: "answer",
      ...(ordered && { activityOrder: 10 }),
    },
  ];
}

function events(): NativeSubagentLifecycleEvent[] {
  const fact = (
    childId: string,
    name: string,
    activityOrder: number,
    kind: "started" | "finished"
  ): NativeSubagentLifecycleEvent => ({
    eventId:
      childId === "done-child"
        ? kind === "started"
          ? "review-start"
          : "review-finish"
        : `${childId}-${kind}`,
    childId,
    name,
    kind,
    childTurnId: `${childId}-turn`,
    inputId: `${childId}-input`,
    parentTurnId: "parent-turn",
    activityOrder,
    atMs: NativeActivityFixtures.now + activityOrder,
    ...(kind === "finished" && { status: "succeeded" }),
  });
  return [
    fact("working-child", "Researcher", 2, "started"),
    fact("done-child", "Reviewer", 4, "started"),
    fact("working-child", "Researcher", 7, "finished"),
    fact("done-child", "Reviewer", 8, "finished"),
  ];
}

function Transcript({
  fixture,
  ordered,
  finished,
  parentMessages = messages(ordered),
}: {
  fixture: Fixture;
  ordered: boolean;
  finished: boolean;
  parentMessages?: NativeChatMessage[];
}) {
  const view = useSyncExternalStore(
    fixture.controller.subscribe,
    fixture.controller.read,
    fixture.controller.read
  );
  const block = turn_activity.group(
    parentMessages,
    [
      {
        turnId: "parent-turn",
        status: finished ? "succeeded" : null,
        startedAtMs: 0,
      },
    ],
    finished ? null : { turnId: "parent-turn" }
  )[0];
  if (block.kind !== "turn") throw new Error("fixture_turn_missing");
  return (
    <NativeTurnActivity
      block={block}
      renderMessage={(message) => <p key={message.messageId}>{message.text}</p>}
      subagentEvents={view.events}
      onOpenSubagent={(childId, inputId) =>
        void fixture.controller.openChild(childId, inputId)
      }
    />
  );
}

it("interleaves live child facts, opens their exact child, and replays/reopens without duplicates in Chromium", async () => {
  await page.viewport(420, 900);
  fixture = await NativeActivityFixtures.create();
  fixture.data.activity = {
    ...fixture.data.activity,
    events: events().slice(0, 2),
    orderComplete: true,
  };
  fixture.controller.show();
  await vi.waitFor(() =>
    expect(fixture!.controller.read().listing).toBe(false)
  );
  await fixture.controller.list();
  const container = document.createElement("main");
  container.style.cssText =
    "width:388px;padding:16px;background:white;color:#171717";
  document.body.append(container);
  root = createRoot(container);
  const render = (ordered = true, finished = false) =>
    act(async () =>
      root!.render(
        <Transcript fixture={fixture!} ordered={ordered} finished={finished} />
      )
    );
  await render();
  const rows = () =>
    [
      ...container.querySelector('[data-testid="native-turn-activity"]')!
        .children,
    ].map((node) => node.textContent ?? "");
  const check = () => {
    const text = rows();
    expect(text[1]).toContain("Before delegation");
    expect(text[2]).toContain("Researcher started working");
    expect(text[3]).toContain("first.ts");
    expect(text[4]).toContain("Reviewer started working");
    // The two adjacent calls remain grouped; the earlier call is separate.
    expect(text[5]).not.toContain("first.ts");
    expect(text[6]).toContain("Researcher and Reviewer finished");
    expect(text[7]).toContain("Both children finished");
    expect(text[8]).toBe("Final parent answer.");
    expect(container.querySelectorAll("[data-child-identity]")).toHaveLength(4);
    expect(container.textContent).not.toContain("relative order unavailable");
  };
  await act(async () => {
    fixture!.data.activity = {
      ...fixture!.data.activity,
      events: [...events().reverse(), events()[0]],
    };
    await fixture!.controller.list();
  });
  check();
  const finishes = page.getByRole("button", {
    name: "Researcher and Reviewer finished",
  });
  await act(async () => finishes.click());
  await act(async () =>
    page.getByRole("button", { name: "Reviewer finished", exact: true }).click()
  );
  await vi.waitFor(() =>
    expect(fixture!.controller.read().selected).toBe("done-child")
  );
  expect(fixture.controller.read().input).toBe("done-child-input");
  expect(fixture.calls.conversations.at(-1)).toEqual({
    childId: "done-child",
    before: undefined,
  });
  await act(async () => fixture!.controller.back());
  await act(async () => fixture!.controller.list());
  await act(async () => finishes.click());
  await expect
    .element(
      page.getByRole("button", { name: "Reviewer finished", exact: true })
    )
    .not.toBeInTheDocument();
  check();
  await render(true, true);
  expect(container.textContent).not.toContain("Before delegation");
  expect(container.lastElementChild?.lastElementChild?.textContent).toBe(
    "Final parent answer."
  );
  await act(async () =>
    page.getByRole("button", { name: "Worked", exact: true }).click()
  );
  expect(rows()[2]).toContain("Before delegation");
  // A newly mounted/reopened transcript uses retained order, not arrival order.
  act(() => root!.unmount());
  root = createRoot(container);
  await render();
  check();
  await render(false);
  await expect
    .element(
      page.getByRole("region", {
        name: "Subagent events — relative order unavailable",
      })
    )
    .toBeVisible();
  expect(rows().at(-1)).toContain(
    "Subagent events — relative order unavailable"
  );
  expect(container.querySelectorAll("[data-child-identity]")).toHaveLength(4);
});

it("discloses a live group by keyboard and opens the exact child after replay", async () => {
  fixture = await NativeActivityFixtures.create();
  const [first, second, ...finishes] = events();
  const starts = [
    { ...first, activityOrder: 3 },
    { ...second, activityOrder: 5 },
  ];
  const parentMessages = messages(true).map(
    (message): NativeChatMessage =>
      message.messageId !== "tools"
        ? message
        : {
            ...message,
            activity: starts.map((start) => ({
              callId: `spawn-${start.childId}`,
              title: "spawn_agent",
              kind: "delegate",
              outcome: "succeeded",
              activityOrder: start.activityOrder - 1,
              output: {
                text: "Worker started",
                truncated: false,
                structured: {
                  assignment: {
                    child: start.childId,
                    input: start.inputId,
                    turn: start.childTurnId,
                  },
                },
              },
            })),
          }
  );
  const refresh = async (events: NativeSubagentLifecycleEvent[]) => {
    await act(async () => {
      fixture!.data.activity = {
        ...fixture!.data.activity,
        events,
        orderComplete: true,
      };
      await fixture!.controller.list();
    });
  };
  const container = document.createElement("main");
  document.body.append(container);
  root = createRoot(container);
  const render = (finished = false) =>
    act(async () =>
      root!.render(
        <Transcript
          fixture={fixture!}
          ordered
          finished={finished}
          parentMessages={parentMessages}
        />
      )
    );
  await refresh(starts.slice(0, 1));
  await render();
  const researcher = page.getByRole("button", {
    name: "Researcher started working",
    exact: true,
  });
  const reviewer = page.getByRole("button", {
    name: "Reviewer started working",
    exact: true,
  });
  const group = page.getByRole("button", {
    name: "Researcher and Reviewer started working",
  });
  await expect.element(researcher).toBeVisible();

  await refresh([...starts].reverse());
  await expect.element(group).toHaveAttribute("aria-expanded", "false");
  await expect.element(researcher).not.toBeInTheDocument();
  await page.getByText("Before delegation.", { exact: true }).hover();
  const caretOpacity = () =>
    getComputedStyle(group.element().querySelector(".lucide-chevron-right")!)
      .opacity;
  await expect.poll(caretOpacity).toBe("0");
  await group.hover();
  await expect.poll(caretOpacity).toBe("0.5");
  act(() => (group.element() as HTMLButtonElement).focus());
  await act(async () => userEvent.keyboard("{Enter}"));
  await expect.element(group).toHaveAttribute("aria-expanded", "true");
  await expect.element(researcher).toBeVisible();
  await expect.element(reviewer).toBeVisible();

  await refresh([
    finishes[0],
    { ...finishes[1], activityOrder: 6 },
    ...starts,
    starts[0],
  ]);
  const mixedGroup = page.getByRole("button", {
    name: "Researcher and Reviewer worked",
  });
  const reviewed = page.getByRole("button", {
    name: "Reviewer #5 started working · #6 finished",
    exact: true,
  });
  await expect
    .element(
      page.getByRole("button", {
        name: "Researcher #3 started working · #7 finished",
      })
    )
    .toBeVisible();
  await expect.element(mixedGroup).toHaveAttribute("aria-expanded", "true");
  await expect.element(reviewed).toBeVisible();
  await expect.element(reviewer).not.toBeInTheDocument();
  act(() => root!.unmount());
  root = createRoot(container);
  await render(true);
  await expect.element(mixedGroup).not.toBeInTheDocument();
  await act(async () =>
    page.getByRole("button", { name: "Worked", exact: true }).click()
  );
  await expect.element(mixedGroup).toHaveAttribute("aria-expanded", "false");
  await act(async () => mixedGroup.click());
  await act(async () => reviewed.click());
  await vi.waitFor(() =>
    expect(fixture!.controller.read().input).toBe(second.inputId)
  );
  expect(fixture.calls.conversations.at(-1)?.childId).toBe(second.childId);
});

it("keeps distinct chat operations through live settlement and replay and only opens the chosen target", async () => {
  await page.viewport(420, 900);
  const container = document.createElement("main");
  container.style.cssText =
    "width:320px;padding:12px;background:white;color:#171717";
  document.body.append(container);
  root = createRoot(container);
  const open = vi.fn<NonNullable<DesktopNativeChat["openChatReference"]>>(
    async () => true
  );
  const references = new NativeChatReferences({
    resolveChatReference: async ({ session }) => ({
      workspaceId: "film",
      sessionId: session,
      title: session === "lights" ? "Lighting" : "Colour pass",
    }),
    openChatReference: open,
  });
  const lighting = { ownerId: "local", cwd: "/film", threadId: "lights" };
  const colour = { ...lighting, threadId: "colour" };
  const action = (title: string, input: unknown, structured?: unknown) => ({
    title,
    input,
    kind: "other" as const,
    callId: title,
    outcome:
      structured === undefined ? ("running" as const) : ("succeeded" as const),
    ...(structured !== undefined && {
      output: { text: "", truncated: false, structured },
    }),
  });
  const render = (waiting: boolean, finished = false) =>
    act(async () => {
      const block = turn_activity.group(
        [
          {
            messageId: "request",
            turnId: "main",
            role: "user",
            text: "Find the palette, then send the correction.",
          },
          {
            messageId: "activity",
            turnId: "main",
            role: "assistant",
            text: "",
            phase: "progress",
            activity: [
              action(
                "list_threads",
                {},
                { ...lighting, threads: [{ ...lighting, title: "Lighting" }] }
              ),
              action("read_thread", lighting, {
                ...lighting,
                title: "Lighting",
                items: [{ id: "blue" }],
              }),
              action(
                "create_thread",
                { title: "Colour pass", message: "Use blue." },
                {
                  ...colour,
                  created: true,
                  status: "accepted",
                  inputId: "first",
                }
              ),
              action(
                "send_message_to_thread",
                { message: "Use cobalt blue." },
                {
                  ...colour,
                  status: "accepted",
                  disposition: "steered",
                  inputId: "next",
                }
              ),
              action(
                "wait_threads",
                { targets: [lighting, colour] },
                waiting
                  ? undefined
                  : {
                      wake: { ...lighting, reason: "actionableStatus" },
                      observations: [
                        { ...lighting, status: "needsApproval", changed: true },
                      ],
                      unobserved: [colour],
                    }
              ),
            ],
          },
        ],
        [
          {
            turnId: "main",
            status: finished ? "succeeded" : null,
            startedAtMs: 0,
          },
        ],
        finished ? null : { turnId: "main" }
      )[0];
      if (block.kind !== "turn") throw new Error("fixture_turn_missing");
      root!.render(
        <NativeTurnActivity
          block={block}
          references={references}
          renderMessage={(m) => <p key={m.messageId}>{m.text}</p>}
        />
      );
    });
  await render(true);
  const waiting = page.getByRole("button", { name: /Waiting for chats/ });
  await expect.element(waiting).toBeVisible();
  const initial = waiting.element();
  const operations = () => container.querySelectorAll("[data-chat-operation]");
  expect(operations()).toHaveLength(5);
  const send = page.getByRole("button", { name: /Sent message to chat/ });
  await act(async () => send.click());
  await expect
    .element(page.getByText("Use cobalt blue.", { exact: true }))
    .toBeVisible();
  await render(false);
  const settled = page.getByRole("button", {
    name: /Waited for chats.*Needs approval/,
  });
  await expect.element(settled).toBeVisible();
  expect(settled.element()).toBe(initial);
  await act(async () => {
    (settled.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
  });
  await expect
    .element(page.getByText("Not observed", { exact: true }))
    .toBeVisible();
  await expect
    .poll(() => operations()[4].querySelectorAll("button").length)
    .toBe(2);
  const label =
    operations()[3].querySelector<HTMLButtonElement>("button[title]")!;
  expect(label.textContent).toBe("Colour pass");
  expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  await page.screenshot({
    path: "../../../../output/playwright/chat-coordination/operations.png",
    element: container,
  });
  expect(open).not.toHaveBeenCalled();
  await act(async () => {
    await userEvent.keyboard("{Tab}{Enter}");
  });
  expect(open).toHaveBeenCalledExactlyOnceWith({
    session: "lights",
    workspace: "/film",
    owner: "local",
  });
  act(() => root!.unmount());
  root = createRoot(container);
  await render(false, true);
  expect(operations()).toHaveLength(5);
  await expect.element(settled).toBeVisible();
  expect(open).toHaveBeenCalledTimes(1);
});

it("links the verified saved outcome without opening a chat or moving the composer", async () => {
  const container = document.createElement("main");
  document.body.append(container);
  root = createRoot(container);
  const open = vi.fn<NonNullable<DesktopNativeChat["openChatReference"]>>(
    async () => true
  );
  const references = new NativeChatReferences({
    resolveChatReference: async ({ session }) => ({
      workspaceId: "film",
      sessionId: session,
      title: "Lighting study",
    }),
    openChatReference: open,
  });
  await act(async () => {
    root!.render(
      <>
        <textarea aria-label="Draft" defaultValue="Keep this draft" />
        <NativeChatOperation
          references={references}
          call={{
            callId: "archive",
            title: "archive_thread",
            kind: "other",
            outcome: "succeeded",
            input: { threadId: "different-request-id" },
            output: {
              text: "",
              truncated: false,
              structured: {
                status: "partial",
                targetStatus: "archived",
                cwd: "/film",
                ownerId: "local",
                threadId: "lighting",
                title: "Lighting study",
                failures: [
                  { threadId: "private-child", error: "session_missing" },
                ],
              },
            },
          }}
        />
      </>
    );
  });
  const draft = page.getByRole("textbox", { name: "Draft" });
  await act(async () => (draft.element() as HTMLTextAreaElement).focus());
  expect(document.activeElement).toBe(draft.element());
  expect(open).not.toHaveBeenCalled();
  const result = page.getByRole("button", {
    name: /Archived chat with exceptions/,
  });
  await act(async () => result.click());
  await expect.element(page.getByText("private-child")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "private-child" }))
    .not.toBeInTheDocument();
  expect(open).not.toHaveBeenCalled();
  await act(async () =>
    page.getByRole("button", { name: "Lighting study" }).click()
  );
  expect(open).toHaveBeenCalledExactlyOnceWith({
    session: "lighting",
    workspace: "/film",
    owner: "local",
  });
  await expect.element(draft).toHaveValue("Keep this draft");
});

it("opens an inline thread reference only from an unambiguous tool result", async () => {
  const target = "739492d6-3584-8efb-8ac9-fc00d0caee61";
  const ambiguous = "f0610329-1605-4582-8137-2255f702ce34";
  const unknown = "24bab91c-ee82-41e6-abea-1e6635ccc8f9";
  const href = (id: string) => `grida://threads/${id}`;
  const restore = (
    threadId: string,
    ownerId: string,
    title: string
  ): NativeChatActivity => ({
    callId: `${threadId}-${ownerId}`,
    title: "unarchive_thread",
    kind: "other",
    outcome: "succeeded",
    output: {
      text: "",
      truncated: false,
      structured: {
        status: "restored",
        cwd: "/film",
        ownerId,
        threadId,
        title,
        url: href(threadId),
      },
    },
  });
  const block = turn_activity.group(
    [
      {
        messageId: "restores",
        turnId: "restore-turn",
        role: "assistant",
        text: "",
        activity: [
          restore(target, "local", "Cobalt Sky"),
          restore(ambiguous, "first-owner", "First lighting study"),
          restore(ambiguous, "second-owner", "Second lighting study"),
        ],
      },
      {
        messageId: "restore-answer",
        turnId: "restore-turn",
        role: "assistant",
        phase: "answer",
        text: [
          `Restored [Cobalt Sky](${href(target)}).`,
          `[Ambiguous chat](${href(ambiguous)}) and [Unknown chat](${href(unknown)}).`,
          ["```text", href(target), "```"].join("\n"),
        ].join("\n\n"),
      },
    ],
    [{ turnId: "restore-turn", status: "succeeded", startedAtMs: 0 }],
    null
  )[0];
  if (block.kind !== "turn") throw new Error("fixture_turn_missing");

  const open = vi.fn<NonNullable<DesktopNativeChat["openChatReference"]>>(
    async () => true
  );
  const resolve = vi.fn<NonNullable<DesktopNativeChat["resolveChatReference"]>>(
    async ({ session }) => ({
      workspaceId: "film",
      sessionId: session,
      title: session === target ? "Cobalt Sky" : "Lighting study",
    })
  );
  const references = new NativeChatReferences({
    resolveChatReference: resolve,
    openChatReference: open,
  });
  const container = document.createElement("main");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <NativeTurnActivity
        block={block}
        references={references}
        renderMessage={(message) => (
          <ChatMessageView
            key={message.messageId}
            message={{
              id: message.messageId,
              role: message.role,
              parts: native_message_parts.of(message),
            }}
          />
        )}
      />
    );
  });

  const reply = page.elementLocator(
    container.querySelector('[data-transcript-text="restore-answer"]')!
  );
  const link = reply.getByRole("button", { name: "Cobalt Sky" });
  await expect.element(link).toBeVisible();
  const button = link.element();
  const icon = button.querySelector("svg[aria-hidden]")!;
  const textRange = document.createRange();
  textRange.selectNodeContents(button.querySelector("bdi")!);
  const labelBounds = textRange.getBoundingClientRect();
  textRange.selectNodeContents(button.previousSibling!);
  const sentenceBounds = textRange.getBoundingClientRect();
  expect(Math.abs(labelBounds.bottom - sentenceBounds.bottom)).toBeLessThan(1);
  const iconBounds = icon.getBoundingClientRect();
  expect(
    Math.abs(
      iconBounds.top +
        iconBounds.height / 2 -
        (sentenceBounds.top + sentenceBounds.height / 2)
    )
  ).toBeLessThan(3);
  await expect.element(reply.getByText("Ambiguous chat")).toBeVisible();
  await expect.element(reply.getByText("Unknown chat")).toBeVisible();
  await expect
    .element(reply.getByText(href(target), { exact: true }))
    .toBeVisible();
  expect(reply.element().querySelectorAll("a")).toHaveLength(0);
  expect(reply.element()).not.toHaveTextContent("[blocked]");
  expect(resolve).not.toHaveBeenCalledWith(
    expect.objectContaining({ session: unknown })
  );
  expect(open).not.toHaveBeenCalled();
  await act(async () => link.click());
  expect(open).toHaveBeenCalledExactlyOnceWith({
    session: target,
    workspace: "/film",
    owner: "local",
  });
});

it("keeps one agent wait row through live settlement and replay while hiding clock sleeps", async () => {
  fixture = await NativeActivityFixtures.create();
  const container = document.createElement("main");
  document.body.append(container);
  root = createRoot(container);
  const render = (wait: "running" | "succeeded", finished = false) =>
    act(async () => {
      root!.render(
        <Transcript
          fixture={fixture!}
          ordered
          finished={finished}
          parentMessages={[
            ...messages(true).filter(({ messageId }) => messageId !== "tools"),
            {
              messageId: "waits",
              turnId: "parent-turn",
              role: "assistant",
              text: "",
              activity: [
                {
                  callId: "sleep",
                  title: "clock_sleep",
                  kind: "other",
                  outcome: wait,
                  activityOrder: 2,
                },
                {
                  callId: "wait",
                  title: "wait_agent",
                  kind: "delegate",
                  outcome: wait,
                  activityOrder: 3,
                },
              ],
            },
          ]}
        />
      );
    });
  const waiting = page.getByRole("button", {
    name: "Waiting for agents",
    exact: true,
  });
  const settled = page.getByRole("button", {
    name: "Finished waiting",
    exact: true,
  });
  await render("running");
  await expect.element(waiting).toBeVisible();
  const row = waiting.element();
  expect(container.textContent).not.toContain("clock_sleep");
  await render("succeeded");
  await expect.element(settled).toBeVisible();
  expect(settled.element()).toBe(row);
  await expect.element(waiting).not.toBeInTheDocument();

  act(() => root!.unmount());
  root = createRoot(container);
  await render("succeeded", true);
  await act(async () =>
    page.getByRole("button", { name: "Worked", exact: true }).click()
  );
  await expect.element(settled).toBeVisible();
  expect(container.textContent).not.toContain("clock_sleep");
});
