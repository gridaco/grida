import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { TooltipProvider } from "@app/ui/components/tooltip";
import type {
  DesktopNativeChat,
  NativeChatMessage,
  NativeChatRevisionReceipt,
  NativeChatTurn,
} from "@grida/desktop-bridge";
import { NativeAgentPane } from "./native-agent-pane";
import "@/app/ui.css";

// Next server actions and the unused Library picker are outside this fixture.
vi.mock("@/app/(library)/library/attachment", () => ({
  readLibraryAttachment: async () => null,
}));
vi.mock("../shared/agent-library-attachment-picker", () => ({
  AgentLibraryAttachmentPicker: () => null,
}));

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

async function setup({
  paused = false,
  withDraft = true,
  withSteer = false,
} = {}) {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  await page.viewport(860, 800);
  const chat = crypto.randomUUID();
  let revision = 1;
  let historyView = 1;
  let admissionPaused = false;
  const pausedTurn: NativeChatTurn = {
    turnId: "paused-turn",
    epoch: 1,
    historyPosition: 4,
    journalPosition: 4,
    controlRevision: 1,
    paused: true,
    cancelled: false,
    disposition: "suspended",
    status: null,
  };
  let current = paused ? pausedTurn : null;
  let latest: NativeChatTurn | null = null;
  const retained: NativeChatMessage[] = [
    {
      messageId: "earlier-user",
      turnId: "earlier-turn",
      role: "user",
      text: "Read the context note",
    },
    {
      messageId: "earlier-tool",
      turnId: "earlier-turn",
      role: "assistant",
      text: "",
      activity: [
        {
          callId: "earlier-read",
          title: "read_file",
          kind: "read",
          outcome: "succeeded",
          input: { path: "context-note.txt" },
          output: { text: "Retained note contents", truncated: false },
        },
      ],
    },
  ];
  let messages: NativeChatMessage[] = [
    ...retained,
    {
      messageId: "original-user",
      turnId: "original-turn",
      role: "user",
      text: "Original request",
    },
    {
      messageId: "original-answer",
      turnId: "original-turn",
      role: "assistant",
      text: "Original answer",
      phase: "answer",
    },
    ...(withSteer
      ? [
          {
            messageId: "steer/input/correction",
            // A transcript page can start this turn after its first request.
            turnId: pausedTurn.turnId,
            role: "user" as const,
            text: "Steered request",
          },
        ]
      : []),
  ];
  const receipt: NativeChatRevisionReceipt = {
    sessionId: chat,
    view: paused ? 3 : 2,
    inputId: "revised-user",
    inputPosition: 3,
  };
  const events: string[] = [];
  let heldReplacement: string | null = null;
  const queue = () => ({
    items:
      heldReplacement === null
        ? []
        : [{ inputId: receipt.inputId, preview: heldReplacement }],
    offset: 0,
    previousOffset: null,
    nextOffset: null,
  });
  const revise = vi.fn<NonNullable<DesktopNativeChat["revise"]>>(
    async (_attachment, input) => {
      if (paused) {
        events.push("revise");
        revision = receipt.view;
        historyView = receipt.view;
        heldReplacement = input.text;
        messages = retained;
      }
      return receipt;
    }
  );
  const bridge: DesktopNativeChat = {
    status: async () => "native-ready",
    takeNotificationFocus: async () => null,
    inputReceipt: async () => {
      throw new Error("input_unavailable");
    },
    list: async () => ({ sessionIds: [chat], nextCursor: null }),
    create: async () => ({ sessionId: chat, attachmentId: chat }),
    load: async (id) => ({ sessionId: id, attachmentId: id }),
    detach: async () => {},
    submit: vi.fn<DesktopNativeChat["submit"]>(),
    observe: async (id) => ({
      observationId: `revision-observation-${revision}`,
      snapshot: {
        sessionId: id,
        sessionRevision: revision,
        queuedInputs: queue().items.length,
        queuePreview: queue(),
        admissionPaused,
        current,
        latest,
        historyRevisionAvailable: true,
      },
    }),
    transcript: async () => messages,
    transcriptPage: async () => ({
      view: historyView,
      older: null,
      messages,
      turns: [
        { turnId: "earlier-turn", status: "succeeded", startedAtMs: 1 },
        ...(historyView === 1
          ? [
              {
                turnId: "original-turn",
                status: "succeeded" as const,
                startedAtMs: 2,
              },
              ...(withSteer && !paused
                ? [
                    {
                      turnId: pausedTurn.turnId,
                      status: "succeeded" as const,
                      startedAtMs: 3,
                    },
                  ]
                : []),
            ]
          : []),
      ],
    }),
    control: vi.fn<DesktopNativeChat["control"]>(async (_attachment, input) => {
      events.push(input.action);
      revision++;
      if (input.action === "resume") {
        current = { ...pausedTurn, paused: false, disposition: "running" };
        return { action: "resume", turn: current };
      }
      if (input.action !== "stop") throw new Error("Unexpected fixture action");
      current = null;
      latest = {
        ...pausedTurn,
        cancelled: true,
        disposition: "settled",
        status: "cancelled",
      };
      admissionPaused = true;
      return {
        action: "stop",
        receipt: {
          sessionId: chat,
          turnId: pausedTurn.turnId,
          requestId: input.requestId,
          sessionRevision: revision,
          journalPosition: pausedTurn.journalPosition,
        },
      };
    }),
    queue: async () => queue(),
    goal: async () => ({ observationId: null, goal: null }),
    editQueue: vi.fn<NonNullable<DesktopNativeChat["editQueue"]>>(
      async (_attachment, change) => {
        events.push("resume queue");
        if (change.action !== "resume" || heldReplacement === null)
          throw new Error("Expected to resume the queued replacement");
        admissionPaused = false;
        revision++;
        current = {
          ...pausedTurn,
          turnId: "accepted-revision-turn",
          paused: false,
          disposition: "running",
        };
        messages = [
          ...retained,
          {
            messageId: receipt.inputId,
            turnId: current.turnId,
            role: "user",
            text: heldReplacement,
          },
        ];
        heldReplacement = null;
        return {
          sessionId: chat,
          requestId: change.requestId,
          sessionRevision: revision,
        };
      }
    ),
    subscribe: async () => "subscription",
    unsubscribe: async () => {},
    prepareRevision: vi.fn<NonNullable<DesktopNativeChat["prepareRevision"]>>(
      async (_attachment, _observation, messageId) => {
        events.push("prepare");
        return {
          reviewId: `exact-review-${revision}`,
          messageId,
          text: "Original request",
          subsequentMessages: latest?.turnId === pausedTurn.turnId ? 2 : 1,
          historyView,
        };
      }
    ),
    revise,
  };
  const container = document.createElement("section");
  container.className = "flex h-[760px] w-[820px] flex-col bg-background";
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <TooltipProvider>
        <NativeAgentPane
          bridge={bridge}
          initialSession={chat}
          sideChatPlacement={{ present() {}, withdraw() {} }}
        />
      </TooltipProvider>
    )
  );
  await expect
    .element(page.getByText("Original request", { exact: true }))
    .toBeVisible();
  await expect
    .poll(() => container.querySelector('[contenteditable="true"]'))
    .not.toBeNull();
  const composer = container.querySelector<HTMLElement>(
    '[contenteditable="true"]'
  )!;
  if (withDraft)
    await act(async () => userEvent.fill(composer, "Unsent composer draft"));
  return {
    bridge,
    revise,
    container,
    composer,
    receipt,
    events,
    replaceTranscript(text: string) {
      revision++;
      historyView = revision;
      latest = {
        ...pausedTurn,
        turnId: "accepted-revision-turn",
        paused: false,
        disposition: "settled",
        status: "succeeded",
      };
      messages = [
        ...retained,
        { messageId: "revised-user", role: "user", text },
      ];
    },
  };
}

async function click(name: string) {
  await act(async () =>
    page.getByRole("button", { name, exact: true }).click()
  );
}

async function openEdit() {
  const request = page.getByText("Original request", { exact: true });
  await request.hover();
  const turn = page
    .getByTestId("native-turn-activity")
    .filter({ has: request });
  await act(async () =>
    turn.getByRole("button", { name: "Edit and resubmit", exact: true }).click()
  );
  await expect
    .element(page.getByRole("textbox", { name: "Replacement message" }))
    .toBeVisible();
}

describe("Native message inline revision", () => {
  it.each([false, true])(
    "offers Edit on earlier requests only (paused: %s)",
    async (paused) => {
      const f = await setup({ paused, withSteer: true });
      const steering = page.getByText("Steered request", { exact: true });
      await expect.element(steering).toBeVisible();
      await act(async () => steering.hover());
      const bubble = page.elementLocator(
        steering.element().closest(".is-user")!
      );
      await expect
        .element(bubble.getByRole("button", { name: "Edit and resubmit" }))
        .not.toBeInTheDocument();
      expect(f.events).toEqual([]);
      await openEdit();
      expect(f.events).toEqual(["prepare"]);
    }
  );

  it("edits the original bubble and Cancel leaves the composer draft intact", async () => {
    const f = await setup();
    await openEdit();
    const form = f.container.querySelector(
      '[data-testid="chat-message-editor"]'
    )!;
    expect(form.closest('[role="log"]')).not.toBeNull();
    expect(f.container.textContent).toContain("Original answer");
    await act(async () =>
      page
        .getByRole("textbox", { name: "Replacement message" })
        .fill("Changed request\nSecond line")
    );
    expect(f.composer.textContent).toBe("Unsent composer draft");
    await click("Cancel");
    await expect
      .element(page.getByText("Original request", { exact: true }))
      .toBeVisible();
    expect(
      f.container.querySelector('[data-testid="chat-message-editor"]')
    ).toBeNull();
    expect(f.composer.textContent).toBe("Unsent composer draft");
    expect(f.revise).not.toHaveBeenCalled();
  });

  it("leaves the paused turn resumable when the keyboard confirmation and edit are cancelled", async () => {
    const f = await setup({ paused: true, withDraft: false });
    await openEdit();
    const replacement = page.getByRole("textbox", {
      name: "Replacement message",
    });
    await act(async () => {
      await replacement.fill("Try another layout");
      await userEvent.keyboard("{Enter}");
    });
    const dialog = page.getByRole("alertdialog", {
      name: "Stop the paused turn?",
    });
    await expect.element(dialog).toBeVisible();
    expect(f.events).toEqual(["prepare"]);
    await click("Keep editing");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(replacement).toHaveValue("Try another layout");
    await expect.element(replacement).toHaveFocus();
    await click("Cancel");
    await expect
      .element(page.getByText("Original request", { exact: true }))
      .toBeVisible();
    expect(f.events).toEqual(["prepare"]);
    await click("Resume");
    expect(f.events).toEqual(["prepare", "resume"]);
  });

  it("stops the paused turn and starts exactly one replacement after Send is confirmed", async () => {
    const f = await setup({ paused: true });
    await openEdit();
    await act(async () =>
      page
        .getByRole("textbox", { name: "Replacement message" })
        .fill("Try another layout")
    );
    await act(async () =>
      page
        .getByTestId("chat-message-editor")
        .getByRole("button", { name: "Send", exact: true })
        .click()
    );
    await expect
      .element(page.getByRole("alertdialog", { name: "Stop the paused turn?" }))
      .toBeVisible();
    expect(f.events).toEqual(["prepare"]);
    await click("Stop and send");
    await expect
      .element(page.getByText("Try another layout", { exact: true }))
      .toBeVisible();
    expect(f.events).toEqual([
      "prepare",
      "stop",
      "prepare",
      "revise",
      "resume queue",
    ]);
    expect(f.revise).toHaveBeenCalledExactlyOnceWith(f.receipt.sessionId, {
      reviewId: "exact-review-2",
      text: "Try another layout",
      operatingRegime: "act",
    });
    await expect
      .element(page.getByText("Read the context note", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("Original request", { exact: true }))
      .not.toBeInTheDocument();
    expect(f.composer.textContent).toBe("Unsent composer draft");
    expect(f.bridge.submit).not.toHaveBeenCalled();
  });

  it("keeps receipt recovery inline after the accepted edit replaces its original message", async () => {
    const f = await setup();
    const earlier = page.getByTestId("native-turn-activity").filter({
      hasText: "Read the context note",
    });
    const tool = earlier.getByRole("button", {
      name: /Read file.*context-note\.txt/,
    });
    await act(async () =>
      earlier.getByRole("button", { name: "Worked" }).click()
    );
    await expect.element(tool).toBeVisible();
    const pending = Promise.withResolvers<NativeChatRevisionReceipt>();
    f.revise.mockImplementationOnce(() => pending.promise);
    await openEdit();
    await act(async () =>
      page
        .getByRole("textbox", { name: "Replacement message" })
        .fill("Changed request\nSecond line")
    );
    await act(async () =>
      page
        .getByTestId("chat-message-editor")
        .getByRole("button", { name: "Send", exact: true })
        .click()
    );
    await expect
      .element(page.getByRole("button", { name: "Sending…", exact: true }))
      .toBeDisabled();
    await expect
      .element(page.getByRole("button", { name: "Cancel", exact: true }))
      .toBeDisabled();
    expect(
      f.container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Replacement message"]'
      )!.readOnly
    ).toBe(true);
    f.replaceTranscript("Accepted changed request");
    await act(async () =>
      pending.reject(new Error("native_chat_revision_unverified"))
    );
    await expect
      .element(page.getByText("Accepted changed request", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Retry edit", exact: true }))
      .toBeEnabled();
    const form = f.container.querySelector(
      '[data-testid="chat-message-editor"]'
    )!;
    expect(form.closest('[role="log"]')).not.toBeNull();
    expect(
      f.container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Replacement message"]'
      )!.value
    ).toBe("Changed request\nSecond line");
    expect(
      f.container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Replacement message"]'
      )!.readOnly
    ).toBe(true);
    await expect
      .element(page.getByRole("button", { name: "Cancel", exact: true }))
      .toBeDisabled();
    expect(f.composer.textContent).toBe("Unsent composer draft");
    await click("Retry edit");
    await expect
      .poll(() =>
        f.container.querySelector('[data-testid="chat-message-editor"]')
      )
      .toBeNull();
    expect(f.revise).toHaveBeenCalledTimes(2);
    expect(f.revise.mock.calls[1]).toEqual(f.revise.mock.calls[0]);
    await expect.element(tool).toBeVisible();
    await expect
      .element(page.getByText("Original answer", { exact: true }))
      .not.toBeInTheDocument();
    expect(f.composer.textContent).toBe("Unsent composer draft");
    expect(f.bridge.submit).not.toHaveBeenCalled();
  });
});
