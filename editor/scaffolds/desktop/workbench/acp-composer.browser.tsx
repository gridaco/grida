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
const commands = page.getByRole("listbox", { name: "Commands" });
const stop = page.getByRole("button", { name: "Stop", exact: true });
const confirmStop = page.getByText("Press Escape again to stop.");
const messages: AcpView["messages"] = [
  { id: "first", role: "user", text: "First", tools: [] },
  { id: "last", role: "user", text: "Edit me", tools: [] },
  { id: "answer", role: "assistant", text: "Done", tools: [] },
];

async function setup(initial: Partial<AcpView> = {}) {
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
        read: async () => view,
        subscribe(listener) {
          publish = listener;
          return () => {};
        },
        dispatch,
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

it("recalls the latest prompt only on an empty draft, with native undo and redo", async () => {
  const { dispatch, update } = await setup({ messages });
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(input).toHaveValue("Edit me");
  document.execCommand("undo");
  await expect.element(input).toHaveValue("");
  document.execCommand("redo");
  await expect.element(input).toHaveValue("Edit me");
  await input.fill("New draft");
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(input).toHaveValue("New draft");
  expect(dispatch.mock.calls.every(([a]) => a.type === "draft")).toBe(true);
  update({ chatId: "another", messages: [], draft: "" });
  await expect.element(input).toHaveValue("");
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(input).toHaveValue("");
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
  await expect.element(input).toHaveValue("Next");
});

it("loads commands on explicit slash only and waits for a distinct submit", async () => {
  const { dispatch, update } = await setup({ draft: "/" });
  expect(dispatch).not.toHaveBeenCalled();
  await input.fill("/Users/me/project");
  await input.fill("");
  expect(dispatch.mock.calls.every(([a]) => a.type === "draft")).toBe(true);
  await userEvent.keyboard("/");
  expect(dispatch).toHaveBeenLastCalledWith({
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
  await expect.element(input).toHaveValue("/review ");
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
  await expect.element(input).toHaveValue("/compact");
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
  await commands.getByRole("option", { name: /\/fork/ }).click();
  await expect.element(input).toHaveValue("/fork");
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
  await expect.element(input).toHaveValue("Keep this draft /plan");
  await expect.element(removePlan).not.toBeInTheDocument();
  update({ plan: { ...plan, selected: "plan" } });
  await expect.element(removePlan).toBeVisible();
  await expect.element(input).toHaveValue("Keep this draft");
  expect(container.scrollWidth).toBe(container.clientWidth);
  await removePlan.click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "plan",
    chatId: "current",
    id: "default",
  });
  update({ plan });
  await expect.element(removePlan).not.toBeInTheDocument();
  await expect.element(input).toHaveValue("Keep this draft");
  expect(dispatch.mock.calls.some(([a]) => a.type === "send")).toBe(false);
});

it("keeps /plan text after failure and removes only the confirmed prefix on retry", async () => {
  const { dispatch, update } = await setup({ plan });
  const draft = "/plan Inspect this\nand preserve whitespace  ";
  await input.fill(draft);
  await commands.getByRole("option", { name: /\/plan/ }).click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "plan",
    chatId: "current",
    id: "plan",
  });
  update({ error: "Plan is unavailable" });
  await expect.element(page.getByText("Plan is unavailable")).toBeVisible();
  await expect.element(input).toHaveValue(draft);
  await expect.element(removePlan).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  expect(dispatch.mock.calls.filter(([a]) => a.type === "plan")).toHaveLength(
    2
  );
  update({ plan: { ...plan, selected: "plan" }, error: undefined });
  await expect
    .element(input)
    .toHaveValue("Inspect this\nand preserve whitespace  ");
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
    .element(commands.getByRole("option", { name: /\/plan/ }))
    .not.toBeInTheDocument();
  await expect.element(removePlan).not.toBeInTheDocument();
  update({ agent: "codex", plan });
  await expect
    .element(commands.getByRole("option", { name: /\/plan/ }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await input.fill("New draft");
  update({ plan: { ...plan, selected: "plan" } });
  await expect.element(removePlan).toBeVisible();
  await expect.element(input).toHaveValue("New draft");
  expect(dispatch.mock.calls.filter(([a]) => a.type === "plan")).toHaveLength(
    1
  );
});
