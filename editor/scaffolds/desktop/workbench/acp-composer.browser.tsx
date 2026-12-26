import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { AcpBridge, AcpView } from "@/lib/agent-chat/acp-contract";
import { AcpChatPane } from "./acp-chat-pane";
import "@/app/ui.css";

let root: Root;
afterEach(() => {
  root.unmount();
  document.body.replaceChildren();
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
  extras: Pick<AcpBridge, "window" | "searchPaths"> = {}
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
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "stop" });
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
  expect(dispatch).toHaveBeenLastCalledWith({ type: "stop" });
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

it("never changes Claude permissions or overwrites text typed while Plan is being confirmed", async () => {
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
                poppedOut: async () => false,
                onPoppedOut: () => () => {},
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

it("prepares a typed Plan command on first use without submitting the prompt", async () => {
  const { dispatch, update } = await setup({ draft: "Check the folder /plan" });
  expect(dispatch).not.toHaveBeenCalled();
  await userEvent.keyboard("{End}{Enter}");
  expect(dispatch).toHaveBeenCalledWith({ type: "prepare", chatId: "current" });
  update({ plan });
  await expect
    .poll(() => dispatch.mock.calls.some(([action]) => action.type === "plan"))
    .toBe(true);
  update({ plan: { ...plan, selected: "plan" } });
  await expectPrompt("Check the folder");
  expect(dispatch.mock.calls.some(([action]) => action.type === "send")).toBe(
    false
  );
});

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
