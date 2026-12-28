import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ComposerReferenceDrop } from "@/kits/composer/composer-reference-drop";
import type { AcpBridge, AcpView } from "@/lib/agent-chat/acp-contract";
import { demoVoiceHost } from "@/app/(dev)/ui/components/composer/demo-voice";
import { TranscriptGallery } from "@/app/(dev)/ui/components/transcript/gallery";
import { ComposerVoice } from "../shared/composer-voice";
import { AcpChatPane } from "./acp-chat-pane";
import "@/app/ui.css";

let root: Root;
afterEach(() => {
  root.unmount();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const input = page.getByRole("textbox", { name: "Message", exact: true });
async function expectPrompt(text: string) {
  await expect
    .poll(() =>
      Array.from(input.element().children, (node) => node.textContent).join(
        "\n"
      )
    )
    .toBe(text);
}
const mod = /Mac/.test(navigator.platform) ? "Meta" : "Control";
const commands = page.getByRole("listbox", { name: "Commands" });
const stop = page.getByRole("button", { name: "Stop", exact: true });
const confirmStop = page.getByText("Press Escape again to stop.");
const messages: AcpView["messages"] = [
  { id: "first", role: "user", text: "First", tools: [] },
  { id: "last", role: "user", text: "Edit me", tools: [] },
  { id: "answer", role: "assistant", text: "Done", tools: [] },
];

async function setup(
  initial: Partial<AcpView> = {},
  extras: Pick<AcpBridge, "window" | "searchPaths" | "pickFiles"> = {}
) {
  let view: AcpView = {
    workspace: "/project",
    agents: [{ agent: "codex", available: true }],
    draft: "",
    messages: [],
    agent: "codex",
    chats: [],
    chatId: "current",
    status: "idle",
    permissions: [],
    ...initial,
  };
  let publish!: (view: AcpView) => void;
  const dispatch = vi.fn<AcpBridge["dispatch"]>(async () => {});
  const container = document.createElement("div");
  container.style.cssText = "width:300px;height:560px;";
  document.body.append(container);
  root = createRoot(container);
  root.render(
    <AcpChatPane
      bridge={{
        ...extras,
        read: async () => view,
        subscribe(listener) {
          publish = listener;
          return () => {};
        },
        // A window focus event can trigger passive installation discovery.
        // Record the composer actions independently of browser focus.
        dispatch: (action) =>
          action.type === "refresh" ? Promise.resolve() : dispatch(action),
      }}
    />
  );
  await expect.element(input).toBeVisible();
  await input.click();
  return {
    dispatch,
    container,
    update(change: Partial<AcpView>) {
      view = { ...view, ...change };
      publish(view);
    },
  };
}

function chatWindow(role: "workspace" | "chat"): AcpBridge["window"] {
  return role === "workspace"
    ? {
        role,
        popOut: async () => {},
        getWindowState: async () => ({
          poppedOut: false,
          canReturn: false,
        }),
        onWindowStateChange: () => () => {},
      }
    : { role, returnToMainWindow: async () => {} };
}

const dictate = page.getByRole("button", { name: "Dictate", exact: true });
const finish = page.getByRole("button", { name: "Stop dictation" });
const send = page.getByRole("button", { name: "Send", exact: true });
const transcript = "Make the gallery handout easy to read at a glance.";

function installVoice() {
  // Exercise the default Desktop host binding as well as the controls. Provide
  // sample audio in place of a microphone or an external recognition service.
  const host = ComposerVoice.desktopHost;
  vi.spyOn(host, "isSupported").mockImplementation(demoVoiceHost.isSupported);
  vi.spyOn(host, "getSettings").mockImplementation(demoVoiceHost.getSettings);
  vi.spyOn(host, "subscribe").mockImplementation(demoVoiceHost.subscribe);
  vi.spyOn(host, "openMicrophone").mockImplementation(
    demoVoiceHost.openMicrophone
  );
  return vi
    .spyOn(host, "recognize")
    .mockImplementation(demoVoiceHost.recognize);
}

it.each([
  ["claude", "workspace"],
  ["codex", "chat"],
] as const)(
  "dictates into the editable %s draft in the %s window and sends only on request",
  async (agent, role) => {
    installVoice();
    const { dispatch } = await setup(
      { agent, agents: [{ agent, available: true }], draft: "Please review." },
      { window: chatWindow(role) }
    );
    await dictate.click();
    await page.getByRole("button", { name: "Cancel dictation" }).click();
    await expectPrompt("Please review.");
    expect(dispatch).not.toHaveBeenCalled();
    await dictate.click();
    await finish.click();
    const text = "Please review. " + transcript;
    await expectPrompt(text);
    expect(dispatch.mock.calls).toEqual([
      [{ type: "draft", chatId: "current", text }],
    ]);
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard(" Thanks!{Enter}");
    expect(dispatch).toHaveBeenLastCalledWith({
      type: "send",
      chatId: "current",
      text: text + " Thanks!",
    });
    await expectPrompt("");
  }
);

it.each([
  ["codex", "workspace", "", "reviewed"],
  ["codex", "workspace", "", "transcribing"],
  ["claude", "chat", "", "recording"],
  ["codex", "workspace", "Review. ", "recording"],
] as const)(
  "sends once and clears the %s %s draft %j (dictation state: %s)",
  async (agent, role, draft, phase) => {
    const result = Promise.withResolvers<string>();
    installVoice().mockImplementation(() => ({
      result: result.promise,
      stop() {},
    }));
    const { dispatch, update } = await setup(
      { agent, agents: [{ agent, available: true }], draft },
      { window: chatWindow(role) }
    );
    await dictate.click();
    if (phase !== "recording") {
      await finish.click();
      await expect
        .element(page.getByRole("button", { name: "Transcribing…" }))
        .toBeVisible();
    }
    if (phase === "reviewed") {
      result.resolve(transcript);
      await expectPrompt(transcript);
    }
    await expect.element(send).toBeEnabled();
    await send.click();
    if (phase !== "reviewed") result.resolve(transcript);
    await expect
      .poll(() =>
        dispatch.mock.calls.filter(([action]) => action.type === "send")
      )
      .toEqual([
        [{ type: "send", chatId: "current", text: draft + transcript }],
      ]);
    await expectPrompt("");
    update({
      status: "running",
      turnId: "voice",
      draft: "",
      messages: [
        { id: "voice", role: "user", text: draft + transcript, tools: [] },
      ],
    });
    await expectPrompt("");
    await userEvent.keyboard("Next");
    await expectPrompt("Next");
  }
);

it("restores the transcript if the send fails before confirmation", async () => {
  installVoice();
  const { dispatch } = await setup();
  const receipt = Promise.withResolvers<void>();
  dispatch.mockImplementation(async (action) => {
    if (action.type === "send") await receipt.promise;
  });
  await dictate.click();
  await send.click();
  await expect.poll(() => dispatch.mock.lastCall?.[0].type).toBe("send");
  await expectPrompt("");
  receipt.reject(new Error("Bridge unavailable"));
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expectPrompt(transcript);
});

it.each(["chat", "agent"])(
  "discards late dictation when switching %s, including a pending send",
  async (target) => {
    const result = Promise.withResolvers<string>();
    const recognize = installVoice().mockImplementation(() => ({
      result: result.promise,
      stop() {},
    }));
    const { dispatch, update } = await setup({ draft: "First" });
    await dictate.click();
    await send.click();
    await expect
      .element(page.getByRole("button", { name: "Sending…" }))
      .toBeVisible();
    update(
      target === "chat"
        ? { chatId: "other", draft: "Second" }
        : {
            agent: "claude",
            agents: [{ agent: "claude", available: true }],
            draft: "Second",
          }
    );
    await expectPrompt("Second");
    expect(recognize.mock.calls[0][1].aborted).toBe(true);
    result.resolve("Do not insert.");
    await result.promise;
    await expectPrompt("Second");
    expect(dispatch).not.toHaveBeenCalled();
  }
);

it("runs the gallery dictation sample without opening a microphone or sending a message", async () => {
  const supported = vi
    .spyOn(ComposerVoice.desktopHost, "isSupported")
    .mockReturnValue(false);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const previous = location.href;
  try {
    root.render(<TranscriptGallery />);
    await page.getByRole("link", { name: /Voice dictation/ }).click();
    await expect
      .element(page.getByRole("heading", { name: "Voice dictation" }))
      .toBeVisible();
    await dictate.click();
    await finish.click();
    await expectPrompt(transcript);
    expect(supported).not.toHaveBeenCalled();
    await send.click();
    await expect
      .element(
        page.getByText("This preview uses sample data. No message was sent.")
      )
      .toBeVisible();
    await expectPrompt("");
  } finally {
    history.replaceState(history.state, "", previous);
  }
});

async function chooseFiles() {
  await page.getByRole("button", { name: "Add to message" }).click();
  await page.getByRole("option", { name: "Files", exact: true }).click();
}

it("drops a project path on the transcript into the active draft once", async () => {
  const { dispatch } = await setup({ messages });
  const drag = new ComposerReferenceDrop();
  expect(drag.update(page.getByText("Done", { exact: true }).element())).toBe(
    true
  );
  expect(drag.drop([{ kind: "file", path: "src/main.ts" }])).toBe(true);
  await expect
    .poll(() => dispatch.mock.calls)
    .toEqual([
      [
        {
          type: "draft",
          chatId: "current",
          text: '[main.ts](<./src/main.ts> "Workspace file")',
        },
      ],
    ]);
});

it.each(["workspace", "chat"] as const)(
  "adds files to a Claude draft via + in the %s window, with undo and no send",
  async (role) => {
    const pickFiles = vi.fn<NonNullable<AcpBridge["pickFiles"]>>(async () => [
      "assets/first shot.png",
      "README.md",
    ]);
    const { dispatch } = await setup(
      {
        agent: "claude",
        agents: [{ agent: "claude", available: true }],
        draft: "Review these",
      },
      {
        pickFiles,
        window: chatWindow(role),
      }
    );
    await userEvent.keyboard(`{${mod}>}a{/${mod}}`);
    await chooseFiles();
    await expect.element(input).toHaveFocus();
    expect(pickFiles).toHaveBeenCalledExactlyOnceWith("current");
    await expect
      .poll(() =>
        Array.from(
          input.element().querySelectorAll("[data-workspace-mention]"),
          (el) => el.getAttribute("title")
        )
      )
      .toEqual(["assets/first shot.png", "README.md"]);
    const text =
      'Review these\n\n[first shot.png](<./assets/first shot.png> "Workspace file") [README.md](<./README.md> "Workspace file")';
    expect(dispatch).toHaveBeenLastCalledWith({
      type: "draft",
      chatId: "current",
      text,
    });
    expect(
      dispatch.mock.calls.every(([action]) => action.type === "draft")
    ).toBe(true);
    await userEvent.keyboard(`{${mod}>}z{/${mod}}`);
    await expectPrompt("Review these");
    await userEvent.keyboard(`{${mod}>}{Shift>}z{/Shift}{/${mod}}`);
    await userEvent.keyboard("{Enter}");
    expect(dispatch).toHaveBeenLastCalledWith({
      type: "send",
      chatId: "current",
      text,
    });
  }
);

it("keeps Codex Files available for the next draft and ignores cancellation and late file choices", async () => {
  const result = Promise.withResolvers<string[]>();
  const pickFiles = vi.fn<NonNullable<AcpBridge["pickFiles"]>>(
    () => result.promise
  );
  pickFiles.mockResolvedValueOnce([]);
  const { dispatch, update } = await setup(
    { messages, status: "running", draft: "Next" },
    { pickFiles }
  );
  await chooseFiles();
  await expect.element(input).toHaveFocus();
  await expectPrompt("Next");
  expect(dispatch).not.toHaveBeenCalled();
  await chooseFiles();
  expect(pickFiles).toHaveBeenCalledTimes(2);
  update({ chatId: "new", status: "idle", messages: [], draft: "Different" });
  await expectPrompt("Different");
  result.resolve(["do not add.md"]);
  await result.promise;
  await expectPrompt("Different");
  expect(dispatch).not.toHaveBeenCalled();
});

it("browses prompt history from an empty draft and retains editor undo and redo", async () => {
  const { dispatch, update } = await setup({ messages });
  await userEvent.keyboard("{ArrowUp}");
  await expectPrompt("Edit me");
  await userEvent.keyboard(`{${mod}>}z{/${mod}}`);
  await expectPrompt("");
  await userEvent.keyboard(`{${mod}>}{Shift>}z{/Shift}{/${mod}}`);
  await expectPrompt("Edit me");
  await userEvent.keyboard("{ArrowUp}");
  await expectPrompt("First");
  await userEvent.keyboard("{ArrowDown}");
  await expectPrompt("Edit me");
  await userEvent.keyboard("{ArrowDown}");
  await expectPrompt("");
  await input.fill("New draft");
  await userEvent.keyboard("{ArrowUp}");
  await expectPrompt("New draft");
  expect(dispatch.mock.calls.every(([a]) => a.type === "draft")).toBe(true);
  update({ chatId: "another", messages: [], draft: "" });
  await expectPrompt("");
  await userEvent.keyboard("{ArrowUp}");
  await expectPrompt("");
});

it("ignores IME confirmation and key repeats and keeps Shift+Enter as a newline", async () => {
  const { dispatch } = await setup({ draft: "Review" });
  await userEvent.keyboard("{End}{Shift>}{Enter}{/Shift}this");
  for (const init of [
    { isComposing: true },
    { keyCode: 229 },
    { repeat: true },
  ]) {
    input.element().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        ...init,
      })
    );
  }
  expect(dispatch.mock.calls.every(([a]) => a.type === "draft")).toBe(true);
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "send",
    chatId: "current",
    text: "Review\nthis",
  });
});

it("ties the second Escape to the same turn and cancels confirmation on other input", async () => {
  const { dispatch, update } = await setup({
    status: "running",
    messages,
    draft: "Next",
  });
  await expect.element(stop).toBeEnabled();
  await userEvent.keyboard("{Escape}");
  await expect.element(confirmStop).toBeInTheDocument();
  update({
    messages: [
      ...messages,
      { id: "next", role: "user", text: "New turn", tools: [] },
    ],
  });
  await expect.element(confirmStop).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}{ArrowLeft}");
  await expect.element(confirmStop).not.toBeInTheDocument();
  expect(dispatch).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}{Escape}");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "stop",
    chatId: "current",
  });
  await expectPrompt("Next");
});

it("loads commands on explicit slash only and waits for a distinct submit", async () => {
  const { dispatch, update } = await setup({ draft: "/" });
  expect(dispatch).not.toHaveBeenCalled();
  await input.fill("/Users/me/project");
  await input.fill("");
  expect(dispatch.mock.calls.every(([a]) => a.type === "draft")).toBe(true);
  await userEvent.keyboard("/");
  expect(dispatch).toHaveBeenCalledWith({
    type: "prepare",
    chatId: "current",
  });
  update({
    commands: [
      { name: "login", description: "Change account" },
      { name: "logout", description: "Sign out" },
      { name: "permissions", description: "Change permissions" },
      { name: "plan", description: "Set mode" },
      { name: "fork", description: "Agent fork" },
      { name: "status", description: "Check context" },
      { name: "review", description: "Review a change", hint: "instructions" },
    ],
  });
  await expect.element(commands).toBeVisible();
  expect(commands.getByRole("option").elements()).toHaveLength(2);
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expectPrompt("/review ");
  await expect.element(commands).not.toBeInTheDocument();
  await expect.element(input).toHaveFocus();
  expect(dispatch.mock.calls.some(([a]) => a.type === "send")).toBe(false);
  await userEvent.keyboard("patch{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "send",
    chatId: "current",
    text: "/review patch",
  });
});

it("lets Escape dismiss suggestions before stopping and Tab completes without sending", async () => {
  const { dispatch } = await setup({
    status: "running",
    messages,
    commands: [{ name: "compact", description: "Summarize" }],
  });
  await userEvent.keyboard("/");
  await expect.element(commands).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(commands).not.toBeInTheDocument();
  await expect.element(confirmStop).not.toBeInTheDocument();
  await userEvent.keyboard("com{Tab}");
  await expectPrompt("/compact ");
  expect(dispatch.mock.calls.every(([a]) => a.type === "draft")).toBe(true);
});

it("uses /fork only for a local branch and never sends it as an agent prompt", async () => {
  const { dispatch, update } = await setup({ messages, commands: [] });
  await input.fill("/fork");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("button", { name: "Send", exact: true }))
    .toBeDisabled();
  await input.fill("/fork later");
  await userEvent.keyboard("{Enter}");
  expect(dispatch.mock.calls.every(([a]) => a.type === "draft")).toBe(true);
  update({ canFork: true });
  await input.fill("/");
  await commands.getByRole("option", { name: /\/\s*fork/ }).click();
  await expectPrompt("/fork ");
  expect(dispatch.mock.calls.every(([a]) => a.type === "draft")).toBe(true);
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "fork",
    chatId: "current",
    command: true,
  });
});

it("can cancel a pending fork while the agent connects", async () => {
  const { dispatch, update } = await setup({
    messages,
    canFork: true,
    draft: "/fork",
  });
  let finish!: () => void;
  dispatch.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      })
  );
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "fork",
    chatId: "current",
    command: true,
  });
  update({ status: "connecting" });
  await expect.element(stop).toBeEnabled();
  await stop.click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "stop",
    chatId: "current",
  });
  finish();
});

it("shows reported context use beside the model and clears the meter after compaction", async () => {
  const { update, container } = await setup({
    messages,
    usage: { used: 2500, size: 10000 },
  });
  const meter = page.getByRole("button", { name: "Context: 25% used" });
  await meter.click();
  await expect
    .element(page.getByText("Reported by provider", { exact: false }))
    .toBeVisible();
  await expect.element(page.getByText("Estimated breakdown")).toBeVisible();
  expect(container.scrollWidth).toBe(container.clientWidth);
  await userEvent.keyboard("{Escape}");
  update({ usage: { used: 0, size: 10000 } });
  await expect
    .element(page.getByRole("button", { name: /Context:/ }))
    .not.toBeInTheDocument();
});
it("shows changing account limits before context is known and keeps one popover when context arrives", async () => {
  const resetsAt = new Date(2030, 6, 16, 14, 35).getTime();
  const meter = page.getByRole("button", { name: "Account usage" });
  const panel = page.getByRole("dialog", { name: "Account usage" });
  const quota = {
    pools: [
      {
        poolId: "opaque-plan",
        meters: [
          {
            meterId: "opaque-window",
            label: "5h limit",
            window: "PT5H",
            usedPercent: 42,
            resetsAt,
          },
          {
            meterId: "opaque-week",
            label: "Weekly limit",
            window: "P7D",
            usedPercent: 100,
          },
        ],
      },
      {
        poolId: "opaque-credits",
        label: "Credits",
        meters: [
          { meterId: "opaque-balance", unit: "credits", remaining: 19452.6745 },
          {
            meterId: "opaque-cap",
            label: "Monthly spend limit",
            window: "P1M",
            unit: "USD",
            used: 12.4,
            limit: 50,
          },
        ],
      },
    ],
  };
  const { dispatch, update, container } = await setup({
    quota,
    draft: "Do not send",
  });
  await expect.element(meter).toBeVisible();
  expect(meter.element().textContent).toBe("");
  const ring = meter.element().querySelector("svg");
  const filledShare = () => {
    const arc = ring!.querySelector<SVGCircleElement>(
      "circle[stroke-dasharray]"
    )!;
    return (
      1 - Number(arc.getAttribute("stroke-dashoffset")) / arc.getTotalLength()
    );
  };
  expect(meter.element().getAttribute("aria-description")).toBe(
    "5h limit · 58% left"
  );
  expect(filledShare()).toBeCloseTo(0.58);
  await meter.hover();
  await expect
    .element(page.getByRole("tooltip", { name: "5h limit · 58% left" }))
    .toBeVisible();
  await meter.click();
  await expect.element(panel).toBeVisible();
  expect(panel.element().textContent).not.toMatch(/opaque-|Context|Estimated/);
  for (const text of [
    "5h limit",
    "58% left",
    "Weekly limit",
    "0% left",
    "Credits",
    "Balance",
    "19,453 credits",
    "Monthly spend limit",
    "75.2% left",
    "$37.60 of $50.00",
  ]) {
    await expect.element(panel.getByText(text, { exact: true })).toBeVisible();
  }
  const date = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(resetsAt);
  await expect.element(panel.getByText("Resets " + date)).toBeVisible();
  update({
    usage: { used: 2500, size: 10000 },
    quota: {
      pools: [
        {
          poolId: "opaque-plan",
          meters: [
            { meterId: "opaque-window", label: "5h limit", usedPercent: 44.5 },
          ],
        },
      ],
    },
  });
  await expect.element(panel.getByText("55.5% left")).toBeVisible();
  await expect.element(panel.getByText("Estimated breakdown")).toBeVisible();
  expect(meter.element().querySelector("svg")).toBe(ring);
  expect(meter.element().getAttribute("aria-description")).toBe(
    "Context: 25% used"
  );
  expect(filledShare()).toBeCloseTo(0.25);
  expect(panel.element().textContent).not.toMatch(/Credits|Resets|58% left/);
  expect(meter.all()).toHaveLength(1);
  expect(container.scrollWidth).toBe(container.clientWidth);
  update({ quota: undefined });
  await expect
    .element(page.getByRole("button", { name: "Context: 25% used" }))
    .toBeVisible();
  await expect.element(page.getByText("Estimated breakdown")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expectPrompt("Do not send");
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps model-specific weekly limits, plan and extra spending separate in a narrow window", async () => {
  const { container } = await setup(
    {
      agent: "claude",
      agents: [{ agent: "claude", available: true }],
      quota: {
        pools: [
          {
            poolId: "p1",
            label: "Plan usage",
            meters: [
              {
                meterId: "m1",
                label: "5-hour limit",
                window: "PT5H",
                usedPercent: 16.5,
              },
              {
                meterId: "m2",
                label: "Weekly limit",
                window: "P7D",
                usedPercent: 33,
              },
            ],
          },
          {
            poolId: "p2",
            label: "Opus weekly",
            meters: [
              {
                meterId: "m3",
                label: "Weekly limit",
                window: "P7D",
                usedPercent: 96,
              },
            ],
          },
          {
            poolId: "p3",
            label: "Extra usage",
            meters: [
              {
                meterId: "m4",
                label: "Monthly spend limit",
                unit: "credits",
                used: 1.5,
                limit: 5,
              },
            ],
          },
        ],
      },
      usage: { used: 100, size: 1000 },
    },
    { window: { role: "chat", returnToMainWindow: async () => {} } }
  );
  const width = window.innerWidth,
    height = window.innerHeight;
  try {
    await page.viewport(280, 340);
    container.style.cssText = "width:280px;height:340px;";
    await page.getByRole("button", { name: "Account usage" }).click();
    const panel = page.getByRole("dialog", { name: "Account usage" });
    await expect.element(panel).toBeVisible();
    for (const text of [
      "Plan usage",
      "83.5% left",
      "Weekly limit",
      "67% left",
      "Opus weekly",
      "4% left",
      "Extra usage",
      "70% left",
      "4 of 5 credits",
    ]) {
      await expect
        .element(panel.getByText(text, { exact: true }))
        .toBeVisible();
    }
    const body = panel.element();
    expect(body.scrollWidth).toBe(body.clientWidth);
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    expect(body.clientHeight).toBeLessThan(window.innerHeight);
    await userEvent.keyboard("{Escape}");
  } finally {
    await page.viewport(width, height);
  }
});

it("omits empty pools and shows reset times without inventing an allowance", async () => {
  const { update } = await setup({ quota: { pools: [] } });
  const meter = page.getByRole("button", { name: "Account usage" });
  await expect.element(meter).not.toBeInTheDocument();
  update({
    quota: {
      pools: [
        {
          poolId: "x",
          meters: [
            { meterId: "y", window: "P7D", resetsAt: Date.now() + 50000 },
          ],
        },
      ],
    },
  });
  await meter.click();
  const panel = page.getByRole("dialog", { name: "Account usage" });
  await expect.element(panel.getByText("Weekly limit")).toBeVisible();
  await expect.element(panel.getByText(/^Resets /)).toBeVisible();
  expect(panel.element().textContent).not.toMatch(/%|left|Estimated|Context/);
  expect(meter.element().querySelector("circle")).not.toBeNull();
  expect(meter.element().hasAttribute("aria-description")).toBe(false);
  update({ quota: undefined });
  await expect.element(meter).not.toBeInTheDocument();
  await expect.element(panel).not.toBeInTheDocument();
});

const plan = {
  selected: "default",
  options: [
    { id: "default", name: "Default" },
    { id: "plan", name: "Plan" },
  ],
};
const removePlan = page.getByRole("button", {
  name: "Remove plan",
  exact: true,
});

it("offers Claude Plan alongside Files with a held queue and restores the prior access on removal", async () => {
  const mode = {
    selected: "auto",
    options: [...plan.options, { id: "auto", name: "Auto" }],
  };
  const { dispatch, update } = await setup(
    {
      agent: "claude",
      agents: [{ agent: "claude", available: true }],
      mode,
      draft: "Review",
      queue: { ...waiting, held: true },
    },
    { pickFiles: async () => [] }
  );
  await page.getByRole("button", { name: "Add to message" }).click();
  await expect
    .element(page.getByRole("option", { name: "Files", exact: true }))
    .toBeVisible();
  await page.getByRole("option", { name: /Plan mode/ }).click();
  const action = { type: "mode", agent: "claude", chatId: "current" };
  expect(dispatch).toHaveBeenLastCalledWith({ ...action, id: "plan" });
  await expect.element(removePlan).not.toBeInTheDocument();
  update({ mode: { ...mode, selected: "plan" }, beforePlan: "auto" });
  await expect
    .element(page.getByRole("button", { name: "Access: Plan" }))
    .toHaveTextContent(/^$/);
  await removePlan.click();
  expect(dispatch).toHaveBeenLastCalledWith({ ...action, id: "auto" });
  update({ mode: { ...mode, selected: "plan" }, beforePlan: undefined });
  await removePlan.click();
  expect(dispatch).toHaveBeenLastCalledWith({ ...action, id: "default" });
  expect(dispatch.mock.calls.some(([a]) => a.type === "send")).toBe(false);
  await expectPrompt("Review");
});

it("offers one negotiated Plan action, retains the draft, and restores default on removal", async () => {
  const { dispatch, update, container } = await setup({
    commands: [
      { name: "plan", description: "Agent mode" },
      { name: "status", description: "Status" },
    ],
    messages,
    canFork: true,
    plan,
    usage: { used: 500, size: 1000 },
    models: {
      selected: "model",
      options: [{ id: "model", name: "A very long local model name" }],
    },
  });
  await userEvent.keyboard("/");
  await expect.element(commands).toBeVisible();
  const items = commands.getByRole("option").elements();
  expect(items).toHaveLength(3);
  expect(items[0].textContent).toMatch(/^\/plan/);
  await input.fill("Keep this draft /plan");
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "plan",
    chatId: "current",
    id: "plan",
  });
  await expectPrompt("Keep this draft /plan");
  await expect.element(removePlan).not.toBeInTheDocument();
  update({ plan: { ...plan, selected: "plan" } });
  await expect.element(removePlan).toBeVisible();
  await expectPrompt("Keep this draft");
  expect(container.scrollWidth).toBe(container.clientWidth);
  await removePlan.click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "plan",
    chatId: "current",
    id: "default",
  });
  update({ plan });
  await expect.element(removePlan).not.toBeInTheDocument();
  await expectPrompt("Keep this draft");
  expect(dispatch.mock.calls.some(([a]) => a.type === "send")).toBe(false);
});

it("keeps /plan text after failure and removes only the confirmed prefix on retry", async () => {
  const { dispatch, update } = await setup({ plan });
  const draft = "/plan Inspect this\nand preserve whitespace  ";
  await input.fill(draft);
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "plan",
    chatId: "current",
    id: "plan",
  });
  update({ error: "Plan is unavailable" });
  await expect.element(page.getByText("Plan is unavailable")).toBeVisible();
  await expectPrompt(draft);
  await expect.element(removePlan).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  expect(dispatch.mock.calls.filter(([a]) => a.type === "plan")).toHaveLength(
    2
  );
  update({ plan: { ...plan, selected: "plan" }, error: undefined });
  await expectPrompt("Inspect this\nand preserve whitespace  ");
  await expect.element(removePlan).toBeVisible();
  expect(dispatch.mock.calls.some(([a]) => a.type === "send")).toBe(false);
});

it("ignores unnegotiated Claude Plan and keeps text typed while Codex confirms Plan", async () => {
  const { dispatch, update } = await setup({
    agent: "claude",
    agents: [
      { agent: "claude", available: true },
      { agent: "codex", available: true },
    ],
    commands: [
      { name: "plan", description: "Claude permission mode" },
      { name: "status", description: "Status" },
    ],
    plan: { ...plan, selected: "plan" },
  });
  await userEvent.keyboard("/");
  await expect.element(commands).toBeVisible();
  await expect
    .element(commands.getByRole("option", { name: /\/\s*plan/ }))
    .not.toBeInTheDocument();
  await expect.element(removePlan).not.toBeInTheDocument();
  update({ agent: "codex", plan });
  await expect
    .element(commands.getByRole("option", { name: /\/\s*plan/ }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await input.fill("New draft");
  update({ plan: { ...plan, selected: "plan" } });
  await expect.element(removePlan).toBeVisible();
  await expectPrompt("New draft");
  expect(dispatch.mock.calls.filter(([a]) => a.type === "plan")).toHaveLength(
    1
  );
});

const pathOptions = page.getByRole("listbox", { name: "Mentions" });
type PathLookup = NonNullable<AcpBridge["searchPaths"]>;

it.each(["workspace", "chat"] as const)(
  "inserts a rich workspace reference without sending from the %s window",
  async (role) => {
    const searchPaths = vi.fn<PathLookup>(async () => [
      { path: "a/index.ts", kind: "file" },
      { path: "docs old/index.ts", kind: "file" },
    ]);
    const { dispatch, container } = await setup(
      { draft: "Restored @old" },
      {
        searchPaths,
        window:
          role === "workspace"
            ? {
                role,
                popOut: async () => {},
                getWindowState: async () => ({
                  poppedOut: false,
                  canReturn: false,
                }),
                onWindowStateChange: () => () => {},
              }
            : { role, returnToMainWindow: async () => {} },
      }
    );
    container.style.display = "flex";
    container.style.flexDirection = "column";
    await input.fill("Review @ind");
    await expect.element(pathOptions).toBeVisible();
    expect(searchPaths).toHaveBeenCalledExactlyOnceWith("current", "ind");
    expect(pathOptions.getByRole("option").elements()).toHaveLength(2);
    await expect.element(pathOptions.getByText("docs old")).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{Tab}");
    await expectPrompt("Review index.ts ");
    expect(
      input
        .element()
        .querySelector("[data-workspace-mention]")
        ?.getAttribute("title")
    ).toBe("docs old/index.ts");
    await expect.element(pathOptions).not.toBeInTheDocument();
    expect(
      dispatch.mock.calls.every(([action]) => action.type === "draft")
    ).toBe(true);
    await userEvent.keyboard("please{Enter}");
    expect(dispatch).toHaveBeenLastCalledWith({
      type: "send",
      chatId: "current",
      text: 'Review [index.ts](<./docs old/index.ts> "Workspace file") please',
    });
  }
);

it("completes only the workspace path at the caret with one undo step", async () => {
  await setup(
    { draft: "Check  tomorrow" },
    {
      searchPaths: async () => [
        { path: "src", kind: "directory" },
        { path: "../src", kind: "directory" },
      ],
    }
  );
  await userEvent.keyboard(
    "{Home}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}"
  );
  await userEvent.keyboard("@src");
  await pathOptions.getByRole("option").click();
  await expectPrompt("Check src tomorrow");
  expect(
    input
      .element()
      .querySelector("[data-workspace-mention]")
      ?.getAttribute("kind")
  ).toBe("folder");
  await userEvent.keyboard(`{${mod}>}z{/${mod}}`);
  await expectPrompt("Check @src tomorrow");
});

it("discards stale workspace paths and dismisses before sending", async () => {
  const first = Promise.withResolvers<Awaited<ReturnType<PathLookup>>>();
  const searchPaths = vi.fn<PathLookup>(async () => [
    { path: "new.ts", kind: "file" },
  ]);
  searchPaths.mockImplementationOnce(() => first.promise);
  const { dispatch } = await setup({}, { searchPaths });
  await input.fill("Review @old");
  await expect.poll(() => searchPaths.mock.calls.length).toBe(1);
  await userEvent.keyboard("{Enter}");
  await input.fill("Review @new");
  await expect.element(pathOptions.getByText("new.ts")).toBeVisible();
  first.resolve([{ path: "old.ts", kind: "file" }]);
  await userEvent.keyboard("{Escape}");
  await expect.element(pathOptions).not.toBeInTheDocument();
  await expectPrompt("Review @new");
  expect(dispatch.mock.calls.every(([action]) => action.type === "draft")).toBe(
    true
  );
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "send",
    chatId: "current",
    text: "Review @new",
  });
});

it("clears the current editor selection and keeps the saved selection on its message", async () => {
  const { dispatch, update } = await setup({
    draft: "Keep this",
    selectionLabel: "Current layer",
    messages: [
      {
        id: "q",
        role: "user",
        text: "Inspect",
        selectionLabel: "Saved layer",
        tools: [],
      },
    ],
  });
  const clear = page.getByRole("button", { name: "Clear selection" });
  await expect.element(page.getByText("Current layer")).toBeVisible();
  await clear.click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "clearSelection",
    chatId: "current",
  });
  update({ selectionLabel: undefined });
  await expect.element(clear).not.toBeInTheDocument();
  await expect.element(page.getByText("Saved layer")).toBeVisible();
  await expectPrompt("Keep this");
  await expect.element(input).toHaveFocus();
});

it.each(["codex", "claude"] as const)(
  "prepares a typed Plan command on first use with %s without submitting the prompt",
  async (agent) => {
    const { dispatch, update } = await setup({
      draft: "Check the folder /plan",
      agent,
      agents: [{ agent, available: true }],
    });
    expect(dispatch).not.toHaveBeenCalled();
    await userEvent.keyboard("{End}{Enter}");
    expect(dispatch).toHaveBeenCalledWith({
      type: "prepare",
      chatId: "current",
    });
    const field = agent === "claude" ? "mode" : "plan";
    update({ [field]: plan });
    await expect
      .poll(() =>
        dispatch.mock.calls.some(
          ([action]) => action.type === field && action.id === "plan"
        )
      )
      .toBe(true);
    update({ [field]: { ...plan, selected: "plan" } });
    await expectPrompt("Check the folder");
    expect(dispatch.mock.calls.some(([action]) => action.type === "send")).toBe(
      false
    );
  }
);

it("uses the same Plan menu before discovery and keeps the draft on success", async () => {
  const { dispatch, update } = await setup({ draft: "Keep this" });
  await page.getByRole("button", { name: "Add to message" }).click();
  await page.getByRole("option", { name: /Plan mode/ }).click();
  expect(dispatch).toHaveBeenCalledWith({ type: "prepare", chatId: "current" });
  update({ plan });
  await expect
    .poll(() => dispatch.mock.calls.some(([action]) => action.type === "plan"))
    .toBe(true);
  update({ plan: { ...plan, selected: "plan" } });
  await expect.element(removePlan).toBeVisible();
  await expectPrompt("Keep this");
  expect(dispatch.mock.calls.some(([action]) => action.type === "send")).toBe(
    false
  );
});

it("restores the same inline reference in a returned draft without an extra write", async () => {
  const { dispatch } = await setup({
    draft: 'Inspect [index.ts](<./docs old/index.ts> "Workspace file") now',
  });
  await expectPrompt("Inspect index.ts now");
  expect(
    input
      .element()
      .querySelector("[data-workspace-mention]")
      ?.getAttribute("title")
  ).toBe("docs old/index.ts");
  expect(dispatch).not.toHaveBeenCalled();
});

const running = { status: "running", turnId: "last", messages } as const;
const waiting = {
  revision: "r1",
  items: [
    { id: "one", text: "First follow-up" },
    { id: "two", text: "Next follow-up" },
  ],
  held: false,
};

it.each(["Enter", "Send"])(
  "keeps the next draft focused across a delayed %s submission",
  async (method) => {
    const { dispatch, update } = await setup({ draft: "First" });
    const receipt = Promise.withResolvers<void>();
    dispatch.mockImplementationOnce(() => receipt.promise);
    if (method === "Enter") await userEvent.keyboard("{Enter}");
    else await send.click();
    await expectPrompt("");
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveAttribute("aria-readonly", "true");
    update({ ...running, draft: "" });
    receipt.resolve();
    await expect.element(stop).toBeEnabled();
    await expect.element(input).toHaveAttribute("aria-readonly", "false");
    await userEvent.keyboard("Next");
    await expectPrompt("Next");
  }
);

it("leaves focus where the user moved it before a follow-up receipt", async () => {
  const { dispatch, update } = await setup({ ...running, draft: "Later" });
  const receipt = Promise.withResolvers<void>();
  dispatch.mockImplementationOnce(() => receipt.promise);
  await send.click();
  const other = document.createElement("button");
  document.body.append(other);
  other.focus();
  update({ draft: "", queue: waiting });
  receipt.resolve();
  await expectPrompt("");
  await expect.element(stop).toBeEnabled();
  expect(other).toHaveFocus();
});

it.each([
  ["claude", undefined, false, "queue"],
  ["codex", "steer", true, "steer"],
  ["claude", "steer", false, "steer"],
] as const)(
  "sends to the observed %s turn with preference %s and steering capability %s",
  async (agent, followUp, canSteer, delivery) => {
    const { dispatch, update } = await setup({
      ...running,
      agent,
      agents: [{ agent, available: true }],
      followUp,
      canSteer,
    });
    await expect.element(stop).toBeEnabled();
    await userEvent.keyboard("Continue");
    await expect.element(send).toBeEnabled();
    if (delivery === "queue") await userEvent.keyboard("{Enter}");
    else await send.click();
    expect(dispatch).toHaveBeenLastCalledWith({
      type: "enqueue",
      chatId: "current",
      turnId: "last",
      text: "Continue",
      delivery,
    });
    update({ draft: "", queue: waiting });
    await expectPrompt("");
    await expect.element(input).toHaveFocus();
    await expect.element(stop).toBeEnabled();
    await stop.click();
    expect(dispatch).toHaveBeenLastCalledWith({
      type: "stop",
      chatId: "current",
    });
  }
);

it("applies /plan to a new follow-up and queues it even when Steer is preferred", async () => {
  const { dispatch, update } = await setup({
    ...running,
    plan,
    queue: waiting,
    followUp: "steer",
    canSteer: true,
  });
  await input.fill("/plan Check this");
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "plan",
    chatId: "current",
    id: "plan",
  });
  update({
    draft: "/plan Check this",
    plan: { ...plan, selected: "plan" },
    queueOnly: true,
  });
  await expectPrompt("Check this");
  await send.click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "enqueue",
    chatId: "current",
    turnId: "last",
    text: "Check this",
    delivery: "queue",
  });
});

it("renders native queue actions and uses the observed order, turn and item IDs", async () => {
  const { dispatch, update } = await setup({
    ...running,
    queue: {
      ...waiting,
      items: [waiting.items[0], { ...waiting.items[1], plan: true }],
    },
    canSteer: true,
  });
  await expect
    .element(page.getByText("First follow-up", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("Plan · Next follow-up")).toBeVisible();
  await page.getByRole("button", { name: "Steer", exact: true }).click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "queue",
    chatId: "current",
    revision: "r1",
    change: { type: "steer", id: "one", turnId: "last" },
  });
  update({
    canSteer: false,
    queueNotice: "The turn ended. Your follow-up was queued.",
  });
  await expect
    .element(page.getByText("The turn ended. Your follow-up was queued."))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Steer", exact: true }))
    .not.toBeInTheDocument();
  await page
    .getByRole("button", { name: "More queue actions" })
    .first()
    .click();
  await page.getByRole("menuitem", { name: "Move down" }).click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "queue",
    chatId: "current",
    revision: "r1",
    change: { type: "move", id: "one", position: 1 },
  });
  update({
    queue: { ...waiting, revision: "r2", items: [...waiting.items].reverse() },
  });
  await page.getByRole("button", { name: "Remove from queue" }).first().click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "queue",
    chatId: "current",
    revision: "r2",
    change: { type: "remove", id: "two" },
  });
});

it("edits a waiting message without replacing the ordinary draft and Esc restores it", async () => {
  const { dispatch, update } = await setup({
    ...running,
    queue: waiting,
    draft: "My normal draft",
  });
  await page
    .getByRole("button", { name: "More queue actions" })
    .first()
    .click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "queue",
    chatId: "current",
    revision: "r1",
    change: { type: "edit", id: "one" },
  });
  const edit = { ...waiting, revision: "r2", editing: waiting.items[0] };
  update({ queue: edit });
  await expectPrompt("First follow-up");
  await expect.element(input).toHaveFocus();
  await expect.element(page.getByText("Next follow-up")).toBeVisible();
  expect(
    page.getByRole("button", { name: "More queue actions" }).all()
  ).toHaveLength(1);
  await userEvent.keyboard("{End}! ");
  await expectPrompt("First follow-up! ");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "queue",
    chatId: "current",
    revision: "r2",
    change: { type: "write", id: "one", text: "First follow-up! " },
  });
  update({ queue: edit });
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "queue",
    chatId: "current",
    revision: "r2",
    change: { type: "apply", id: "one", text: "First follow-up! " },
  });
  update({ queue: waiting });
  await expectPrompt("My normal draft");
  update({ queue: edit });
  await expectPrompt("First follow-up");
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "queue",
    chatId: "current",
    revision: "r2",
    change: { type: "cancel", id: "one" },
  });
  update({ queue: waiting });
  await expectPrompt("My normal draft");
  expect(dispatch.mock.calls.every(([a]) => a.type === "queue")).toBe(true);
});

it.each(["Enter", "Escape"])(
  "checks out a queued row with ArrowUp and accepts typing and %s before the receipt",
  async (key) => {
    const item = waiting.items[0];
    const queue = { ...waiting, items: [item] };
    const { dispatch, update } = await setup({ ...running, queue });
    const receipt = Promise.withResolvers<void>();
    const checkout = { id: item.id, checkoutId: "checkout" };
    dispatch.mockImplementationOnce(async () => {
      update({
        queue: {
          ...queue,
          revision: "r2",
          editing: { ...checkout, text: item.text },
        },
      });
      await receipt.promise;
    });
    await userEvent.keyboard(`{ArrowUp}!{${key}}`);
    await expect
      .element(page.getByTestId("workspace-composer-tray"))
      .not.toBeInTheDocument();
    expect(dispatch).toHaveBeenLastCalledWith({
      type: "queue",
      chatId: "current",
      revision: "r2",
      change:
        key === "Escape"
          ? { type: "cancel", ...checkout }
          : { type: "apply", ...checkout, text: "First follow-up!" },
    });
    update({ queue });
    receipt.resolve();
    await expectPrompt("");
    await expect.element(input).toHaveFocus();
  }
);

it.each(["Cancel edit", "Escape", "Undo"])(
  "keeps an emptied queue edit on Enter and restores the draft with %s",
  async (method) => {
    const { dispatch, update } = await setup({
      ...running,
      draft: "Ordinary",
      queue: { ...waiting, editing: waiting.items[0] },
    });
    await userEvent.keyboard(`{${mod}>}a{/${mod}}{Backspace}{Enter}`);
    const cancel = page.getByRole("button", { name: "Cancel edit" });
    await expect.element(cancel).toHaveAttribute("aria-keyshortcuts", "Escape");
    await expectPrompt("");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "queue",
      chatId: "current",
      revision: "r1",
      change: { type: "write", id: "one", text: "" },
    });
    if (method === "Undo") {
      const undo = `{${mod}>}z{/${mod}}`;
      await userEvent.keyboard(undo);
      await expectPrompt("First follow-up");
      await userEvent.keyboard(undo);
    } else if (method === "Escape") await userEvent.keyboard("{Escape}");
    else await cancel.click();
    expect(dispatch).toHaveBeenLastCalledWith({
      type: "queue",
      chatId: "current",
      revision: "r1",
      change: { type: "cancel", id: "one" },
    });
    update({ queue: waiting });
    await expectPrompt("Ordinary");
    await expect.element(input).toHaveFocus();
    await expect.element(page.getByText("First follow-up")).toBeVisible();
  }
);

it("keeps the frame context attached when saving a queued comment without extra text", async () => {
  const item = { id: "frame", commentLabel: "Frame 42", text: "" };
  const queue = { ...waiting, items: [item] };
  const { dispatch, update } = await setup({ ...running, queue });
  await expect.element(page.getByText("Frame 42")).toBeVisible();
  update({ queue: { ...queue, editing: { id: item.id, text: "" } } });
  await expect
    .element(page.getByTestId("workspace-composer-tray"))
    .not.toBeInTheDocument();
  await expect.element(page.getByText("Frame 42")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Clear selection" }))
    .not.toBeInTheDocument();
  await expect.element(send).toBeEnabled();
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "queue",
    chatId: "current",
    revision: "r1",
    change: { type: "apply", id: "frame", text: "" },
  });
});

it("keeps held rows visible until resumed and recalls the last queued message before history", async () => {
  const { dispatch } = await setup({
    messages,
    queue: { ...waiting, held: true },
  });
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "queue",
    chatId: "current",
    revision: "r1",
    change: { type: "resume" },
  });
  await input.click();
  await userEvent.keyboard("{ArrowUp}");
  await expect
    .poll(() => dispatch.mock.calls.at(-1)?.[0])
    .toEqual({
      type: "queue",
      chatId: "current",
      revision: "r1",
      change: { type: "edit", id: "two" },
    });
});

it("keeps Stop available when a selection or local command prevents queueing", async () => {
  const { dispatch, update } = await setup({
    ...running,
    draft: "Later",
    selectionLabel: "Selection",
  });
  await expect
    .element(page.getByText("Clear the editor selection to send a follow-up."))
    .toBeVisible();
  await expect.element(stop).toBeEnabled();
  await userEvent.keyboard("{Enter}");
  expect(dispatch).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Clear selection" }).click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "clearSelection",
    chatId: "current",
  });
  dispatch.mockClear();
  for (const draft of ["/plan draft", "/fork"]) {
    update({ draft, selectionLabel: undefined });
    await expectPrompt(draft);
    await expect
      .element(
        page.getByText(
          "Use /plan or /fork in a new message after the turn ends."
        )
      )
      .toBeVisible();
    await expect.element(stop).toBeEnabled();
    await userEvent.keyboard("{Enter}");
    expect(dispatch).not.toHaveBeenCalled();
  }
});

it("clears only the accepted follow-up and preserves new typing over a stream update", async () => {
  const { dispatch, update } = await setup({
    ...running,
    draft: "  Follow up  ",
  });
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "enqueue",
    chatId: "current",
    turnId: "last",
    text: "  Follow up  ",
    delivery: "queue",
  });
  update({ queue: waiting, draft: "" });
  await expectPrompt("");
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("Newer");
  update({ queue: waiting, draft: "" });
  await expectPrompt("Newer");
  await expect.element(send).toBeEnabled();
});

it("undoing beyond a queue edit restores the original row without sending it", async () => {
  const { dispatch } = await setup({
    ...running,
    draft: "Unrelated",
    queue: { ...waiting, editing: waiting.items[0] },
  });
  await expectPrompt("First follow-up");
  await userEvent.keyboard("{End}x");
  await expectPrompt("First follow-upx");
  const undo = "{" + mod + ">}z{/" + mod + "}";
  await userEvent.keyboard(undo);
  await expectPrompt("First follow-up");
  await userEvent.keyboard(undo);
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "queue",
    chatId: "current",
    revision: "r1",
    change: { type: "cancel", id: "one" },
  });
});

it("retains a refused follow-up and keeps the original queue untouched", async () => {
  const { dispatch } = await setup({
    ...running,
    queue: waiting,
    draft: "My follow-up",
  });
  dispatch.mockRejectedValueOnce(new Error("Queue changed"));
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expectPrompt("My follow-up");
  await expect
    .element(page.getByText("First follow-up", { exact: true }))
    .toBeVisible();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "enqueue",
    chatId: "current",
    turnId: "last",
    text: "My follow-up",
    delivery: "queue",
  });
});
