import type { ContextType } from "react";
import { ChatAgents } from "./chat-agents";
import { useDetachedAgents } from "./use-workspace-agents";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { toast } from "sonner";
import { Toaster } from "@app/ui/components/sonner";
import { AcpModelCache } from "@/lib/agent-chat/acp-model-cache";
import type { AcpBridge, AcpView } from "@/lib/agent-chat/acp-contract";
import { BrowserOpen } from "@/lib/desktop/browser-open-context";
import type { Browser } from "@/lib/desktop/browser";
import { FilmChatContext } from "@/lib/desktop/film-chat-context";
import { AcpChatPane } from "./acp-chat-pane";
import "@/app/ui.css";

let root: Root;
afterEach(() => {
  localStorage.removeItem(AcpModelCache.key("codex"));
  localStorage.removeItem(AcpModelCache.key("claude"));
  toast.dismiss();
  root.unmount();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function setup(
  initial: Partial<AcpView> = {},
  placement?: AcpBridge["window"],
  copyWorkingDirectory?: AcpBridge["copyWorkingDirectory"],
  openWeb?: Browser.OpenHandler,
  host?: ContextType<typeof ChatAgents>
) {
  const view: AcpView = {
    workspace: "/project",
    agents: [
      { agent: "claude", available: true },
      { agent: "codex", available: true },
    ],
    draft: "",
    messages: [],
    agent: "codex",
    chats: [{ id: "old", title: "Earlier project", agent: "claude" }],
    chatId: "current",
    status: "idle",
    permissions: [],
    ...initial,
  };
  const dispatch = vi.fn<AcpBridge["dispatch"]>(async () => {});
  const refresh = vi.fn<AcpBridge["dispatch"]>(async () => {});
  let update!: (view: AcpView) => void;
  const bridge: AcpBridge = {
    window: placement,
    copyWorkingDirectory,
    read: async () => view,
    subscribe(listener) {
      update = listener;
      return () => {};
    },
    dispatch: (action) =>
      action.type === "refresh" ? refresh(action) : dispatch(action),
  };
  const container = document.createElement("div");
  container.style.cssText = "width: 300px; height: 560px;";
  document.body.append(container);
  root = createRoot(container);
  function TestPane() {
    const detached = useDetachedAgents(
      placement?.role === "chat" ? placement.navigation : undefined
    );
    return (
      <ChatAgents value={host ?? detached}>
        <AcpChatPane bridge={bridge} />
      </ChatAgents>
    );
  }
  root.render(
    <>
      <BrowserOpen.Provider value={openWeb ?? null}>
        <TestPane />
      </BrowserOpen.Provider>
      <Toaster />
    </>
  );
  return {
    view,
    dispatch,
    refresh,
    container,
    update: (change: Partial<AcpView>) => update({ ...view, ...change }),
  };
}

const button = (name: string) =>
  page.getByRole("button", { name, exact: true });
const modelPicker = page.getByRole("combobox", {
  name: /^(Model connection|Select effort)$/,
});
const menu = (name: string) => page.getByRole("menuitem", { name });
const input = page.getByRole("textbox", { name: "Message", exact: true });
const sidebar = page.getByRole("dialog", { name: "Chat list" });
const chatList = sidebar.getByRole("listbox", { name: "Chats" });

it("waits for an unread reply to be visible and focused, then preserves Mark unread until revisited", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  try {
    const reply = {
      role: "assistant" as const,
      id: "r",
      text: "Done",
      tools: [],
    };
    const initial = { replyId: "r", unread: true, revision: 1 };
    const { dispatch, update } = setup({
      messages: [reply],
      chats: [{ id: "current", title: "Test chat", agent: "codex" }],
      readState: initial,
    });
    await expect.element(page.getByText("Done")).toBeVisible();
    await input.click();
    await new Promise(requestAnimationFrame);
    expect(dispatch).not.toHaveBeenCalled();
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    const receipt = {
      type: "acknowledge",
      chatId: "current",
      replyId: "r",
      revision: 1,
    };
    await expect.poll(() => dispatch.mock.calls).toEqual([[receipt]]);
    update({ readState: { ...initial, unread: false, revision: 2 } });
    await button("Chat options").click();
    await menu("Mark as unread").click();
    await expect
      .poll(() => dispatch.mock.lastCall)
      .toEqual([{ type: "unread", id: "current" }]);
    const manual = { ...initial, revision: 3 };
    update({ readState: manual });
    await input.click();
    await new Promise(requestAnimationFrame);
    expect(dispatch).toHaveBeenCalledTimes(2);
    update({ chatId: "other", messages: [], readState: undefined });
    await expect.element(page.getByText("Done")).not.toBeInTheDocument();
    update({ readState: manual });
    await expect.element(page.getByText("Done")).toBeVisible();
    await input.click();
    await expect
      .poll(() => dispatch.mock.lastCall)
      .toEqual([{ ...receipt, revision: 3 }]);
  } finally {
    focus.mockRestore();
  }
});

it("acknowledges consecutive unread turns without a text bubble in a focused pop-out", async () => {
  const { dispatch, update } = setup(
    { readState: { unread: false, replyId: null, revision: 0 } },
    { role: "chat", returnToMainWindow: async () => {} }
  );
  await input.click();
  for (const [revision, id] of [
    [1, "a"],
    [2, "b"],
  ] as const) {
    update({
      messages: [{ id, role: "assistant", text: "", tools: [] }],
      readState: { replyId: id, revision, unread: true },
    });
    await expect
      .poll(() => dispatch.mock.lastCall)
      .toEqual([
        { type: "acknowledge", chatId: "current", replyId: id, revision },
      ]);
  }
});

it("accepts a suggested follow-up as editable text without submitting it", async () => {
  const { dispatch } = setup({
    messages: [{ role: "assistant", id: "r", text: "Done", tools: [] }],
    suggestions: ["Preview it"],
  });
  await button("Preview it").click();
  await expect.element(input).toHaveTextContent("Preview it");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "draft",
    text: "Preview it",
    chatId: "current",
  });
  await expect.element(button("Preview it")).not.toBeInTheDocument();
});

it("shows file names in the header and sidebar even if a mention was clipped", async () => {
  const { container } = setup({
    chats: [
      {
        id: "current",
        agent: "codex",
        title: 'Read [welcome.md](<./welcome.md> "Workspace file") please',
      },
      {
        id: "other",
        agent: "claude",
        title: "Edit [index.ts](<./long-folder/…",
      },
    ],
  });
  await expect.element(page.getByText("Read welcome.md please")).toBeVisible();
  await button("Open chat list").click();
  await expect.element(chatList.getByText("Edit index.ts…")).toBeVisible();
  expect(container.innerText).not.toContain("Workspace file");
});

it("uses the shared composer prompt without duplicating the workspace or status", async () => {
  const { container, update } = setup();
  await expect.element(input).toBeVisible();
  update({ agent: "claude" });
  await expect
    .element(page.getByRole("heading", { name: "Claude", exact: true }))
    .toBeVisible();
  await expect
    .poll(() =>
      container
        .querySelector("[data-placeholder]")
        ?.getAttribute("data-placeholder")
    )
    .toBe("Ask anything…");
  expect(container.innerText).not.toMatch(
    /Claude Code|Runs with your local sign-in|Local CLI|\bACP\b/
  );
  expect(container.innerText).not.toContain("project");
  update({
    agent: "claude",
    status: "running",
    messages: [{ id: "1", role: "user", text: "Hello", tools: [] }],
  });
  await expect.element(button("Stop")).toBeVisible();
  expect(container.innerText).not.toMatch(
    /project|\bWorking\b|\bACP\b|Claude Code/
  );
});

it("identifies the agent without repeating a selector in the heading or composer", async () => {
  const { dispatch } = setup();
  const heading = page.getByRole("heading", { name: "Codex" });
  await expect.element(heading).toBeVisible();
  await expect.element(heading.getByRole("button")).not.toBeInTheDocument();
  await expect.element(button("Choose agent")).not.toBeInTheDocument();
  await expect.element(input).toHaveFocus();
  expect(dispatch).not.toHaveBeenCalled();
});

it("sends with Enter and accepts only the active agent's permission choices", async () => {
  const { dispatch, update, container } = setup({ agent: "claude" });
  await expect.element(input).toBeVisible();
  await input.fill("Review");
  await expect.element(input).toHaveTextContent("Review");
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("{End}{Shift>}{Enter}{/Shift}README{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "send",
    text: "Review\nREADME",
    chatId: "current",
  });
  await expect.element(input).toHaveTextContent(/^$/);
  await expect.element(page.getByText("Sending message")).toBeInTheDocument();
  expect(container.innerText).toContain("Review");
  update({
    agent: "claude",
    status: "connecting",
    outgoing: [{ id: "1", text: "Review\nREADME", status: "sending" }],
  });
  await input.fill("Next draft");
  update({
    agent: "claude",
    status: "running",
    messages: [
      { id: "1", role: "user", text: "Review\nREADME", tools: [] },
      {
        id: "2",
        role: "assistant",
        text: "I’ll check the file.",
        tools: [{ id: "read", title: "Open README", status: "in_progress" }],
      },
    ],
    permissions: [
      {
        id: "check",
        title: "Read README?",
        description: "Check the setup instructions before editing.",
        options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
      },
    ],
    models: {
      selected: "long",
      options: [
        { id: "long", name: "Very long model name for a narrow panel" },
      ],
    },
  });
  await expect.element(page.getByText("Open README")).toBeVisible();
  await expect.element(button("Choose agent")).not.toBeInTheDocument();
  await expect.element(button("Change agent")).not.toBeInTheDocument();
  await expect.element(modelPicker).toBeDisabled();
  await expect.element(button("Open chat list")).toBeEnabled();
  await expect.element(page.getByText("Input needed")).toBeVisible();
  const reason = page.getByText("Check the setup instructions before editing.");
  await expect.element(reason).toBeVisible();
  expect(container.innerText).not.toContain("Needs approval");
  await expect
    .element(page.getByText("Sending message"))
    .not.toBeInTheDocument();
  await expect.element(input).toHaveTextContent("Next draft");
  await input.fill("Next");
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "draft",
    text: "Next",
    chatId: "current",
  });
  await button("Allow once").click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "answer",
    chatId: "current",
    id: "check",
    option: "allow",
  });
  update({
    agent: "claude",
    status: "running",
    permissions: [
      {
        id: "write",
        title: "Edit README?",
        options: [{ id: "allow", label: "Allow once", kind: "allow_once" }],
      },
    ],
  });
  await expect.element(page.getByText("Edit README?")).toBeVisible();
  await expect.element(reason).not.toBeInTheDocument();
  await expect.element(button("Allow once")).not.toHaveFocus();
  expect(container.scrollWidth).toBe(container.clientWidth);
  await button("Stop").click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "stop",
    chatId: "current",
  });
});

it("keeps the existing agent on New chat when preferences are unavailable", async () => {
  const { dispatch, update } = setup();
  await button("Open chat list").click();
  await chatList.getByRole("option", { name: "Earlier project" }).click();
  await expect.element(sidebar).not.toBeInTheDocument();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "open", id: "old" });
  update({
    agent: "claude",
    chatId: "old",
    messages: [{ id: "1", role: "user", text: "Past prompt", tools: [] }],
    status: "uncertain",
    draft: "Do not resend",
  });
  await expect.element(button("Send")).toBeDisabled();
  await expect.element(input).toHaveTextContent("Do not resend");
  await expect.element(button("Choose agent")).not.toBeInTheDocument();
  await expect.element(button("Change agent")).not.toBeInTheDocument();
  update({
    agent: "claude",
    chatId: "old",
    messages: [{ id: "1", role: "user", text: "Past prompt", tools: [] }],
    status: "idle",
    draft: "Follow up",
  });
  await expect.element(button("Send")).toBeEnabled();
  await expect.element(button("Choose agent")).not.toBeInTheDocument();
  await expect.element(button("Change agent")).not.toBeInTheDocument();
  await button("Open chat list").click();
  await sidebar.getByRole("button", { name: "New chat" }).click();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "new", agent: "claude" });
  update({ chatId: "fresh", agent: "claude" });
  await expect
    .element(page.getByRole("heading", { name: "Claude" }))
    .toBeVisible();
});

it("automatically discovers an installation while chat stays open, without sending the draft", async () => {
  const { dispatch, update, refresh } = setup({
    agents: [{ agent: "codex", available: false, reason: "Codex not found." }],
    draft: "Keep me",
  });
  await expect.element(input).toHaveTextContent("Keep me");
  await expect.element(button("Send")).toBeDisabled();
  await expect
    .poll(() => refresh.mock.calls.at(-1)?.[0], { timeout: 7500 })
    .toEqual({ type: "refresh", installationsOnly: true });
  update({ agents: [{ agent: "codex", available: true }], draft: "Keep me" });
  await expect.element(button("Send")).toBeEnabled();
  await expect.element(input).toHaveTextContent("Keep me");
  expect(dispatch).not.toHaveBeenCalled();
}, 10000);

it("refreshes an unavailable CLI and sends model changes only when offered", async () => {
  const { dispatch, update, refresh } = setup();
  await expect.element(input).toBeVisible();
  update({
    agents: [{ agent: "codex", available: false, reason: "Install Codex" }],
    draft: "Keep me",
  });
  await expect.element(button("Send")).toBeDisabled();
  await expect.element(modelPicker).not.toBeInTheDocument();
  await expect.element(button("Check again")).not.toBeInTheDocument();
  window.dispatchEvent(new Event("focus"));
  expect(refresh).toHaveBeenLastCalledWith({ type: "refresh" });
  update({
    draft: "Keep me",
    models: {
      selected: "small",
      options: [
        { id: "small", name: "Small" },
        { id: "large", name: "Large" },
      ],
    },
  });
  await modelPicker.click();
  await page.getByRole("option", { name: "Large" }).click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "model",
    id: "large",
    chatId: "current",
  });
  await expect.element(input).toHaveTextContent("Keep me");
  await expect.element(button("Send")).toBeEnabled();
});

it("shows the concrete default before a click, lists it once and preserves an explicit choice", async () => {
  const { dispatch, update } = setup({
    agent: "claude",
    loadingModels: true,
    draft: "Keep writing",
  });
  const trigger = modelPicker;
  await expect.element(trigger).toHaveAttribute("aria-busy", "true");
  await expect.element(button("Choose agent")).not.toBeInTheDocument();
  await expect.element(button("Send")).toBeEnabled();
  await expect.element(button("Stop")).not.toBeInTheDocument();
  const models = {
    selected: "default",
    resolvedDefaultId: "g",
    options: [
      { id: "default", name: "Default" },
      { id: "g", name: "Gamma 9" },
      { id: "b", name: "Beta 1" },
    ],
  };
  update({ loadingModels: false, models });
  await expect.element(trigger).toHaveTextContent("Gamma 9");
  await expect.element(trigger).toHaveAttribute("aria-busy", "false");
  expect(dispatch).not.toHaveBeenCalled();
  await trigger.click();
  const resolved = page.getByRole("option", { name: "Gamma 9" });
  await expect.element(resolved).toBeVisible();
  expect(page.getByRole("option").all()).toHaveLength(2);
  await expect
    .element(page.getByText("Default", { exact: true }))
    .not.toBeInTheDocument();
  await resolved.click();
  expect(dispatch).not.toHaveBeenCalled();
  update({ loadingModels: false, models: { ...models, selected: "b" } });
  await expect.element(trigger).toHaveTextContent("Beta 1");
  await trigger.click();
  await resolved.click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "model",
    id: "g",
    chatId: "current",
  });
  await expect.element(input).toHaveTextContent("Keep writing");
});

it("keeps the current model visible and lets search reach beyond the first five", async () => {
  const options = ["One", "Two", "Three", "Four", "Five", "Six", "Seven"].map(
    (name) => ({ id: name, name })
  );
  const { dispatch } = setup({ models: { selected: "Seven", options } });
  await modelPicker.click();
  await expect
    .element(page.getByRole("option", { name: "Seven" }))
    .toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "Six" }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("option", { name: "Show all models" }))
    .toBeVisible();
  await expect
    .element(page.getByPlaceholder("Search all models…"))
    .toHaveFocus();
  await userEvent.keyboard("Six{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "model",
    id: "Six",
    chatId: "current",
  });
});

it("shows the last model while rechecking and replaces stale options without closing search", async () => {
  const models = {
    selected: "a",
    options: [
      { id: "a", name: "Old model" },
      { id: "b", name: "Other model" },
    ],
  };
  const { dispatch, update } = setup({
    models,
    effort: {
      selected: "high",
      options: [
        { id: "low", name: "Low" },
        { id: "high", name: "High" },
      ],
    },
  });
  await expect.element(modelPicker).toHaveTextContent("Old model");
  const running = { status: "running" as const, turnId: "active" };
  update({ ...running, models: { ...models, selected: "b" } });
  await expect.element(modelPicker).toHaveTextContent("Other model");
  const editing = { id: "queued", text: "Later" };
  update({
    ...running,
    models,
    queue: { revision: "r1", items: [editing], editing, held: false },
  });
  await expect.element(modelPicker).toHaveTextContent("Old model");
  await expect.element(modelPicker).toBeDisabled();
  const loading = { loadingModels: true, models: undefined, effort: undefined };
  update({ ...loading, agent: "claude" });
  await expect.element(modelPicker).not.toHaveTextContent("Other model");
  update({ ...loading, draft: "Keep typing" });
  await expect.element(modelPicker).toHaveTextContent(/Other model\s*High/);
  await expect.element(modelPicker).toHaveAttribute("aria-busy", "true");
  await expect.element(button("Send")).toBeEnabled();
  await modelPicker.click();
  const row = page.getByRole("option", { name: "Other model" });
  await expect.element(row).toHaveAttribute("aria-disabled", "true");
  const search = page.getByPlaceholder("Search all models…");
  await search.fill("model");
  update({
    models: {
      selected: "default",
      resolvedDefaultId: "c",
      options: [
        { id: "default", name: "Default" },
        { id: "c", name: "New model" },
        models.options[1],
      ],
    },
  });
  await expect.element(search).toHaveValue("model");
  await expect
    .element(page.getByRole("option", { name: "Old model" }))
    .not.toBeInTheDocument();
  await expect.element(modelPicker).toHaveTextContent("New model");
  expect(dispatch).not.toHaveBeenCalled();
  await row.click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "model",
    chatId: "current",
    id: "b",
  });
});

it("can open during discovery and display the incoming choices without a second request", async () => {
  const { dispatch, update } = setup({ loadingModels: true });
  await modelPicker.click();
  await expect.element(page.getByText("Loading models…")).toBeVisible();
  update({
    loadingModels: false,
    models: { selected: "one", options: [{ id: "one", name: "One" }] },
  });
  await expect.element(page.getByRole("option", { name: "One" })).toBeVisible();
  expect(dispatch).not.toHaveBeenCalled();
});

it("can explicitly recover when the background preview is unavailable", async () => {
  const { dispatch, update, refresh } = setup({ draft: "Still writing" });
  await expect.element(modelPicker).toBeEnabled();
  expect(dispatch).not.toHaveBeenCalled();
  await modelPicker.click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "prepare",
    chatId: "current",
  });
  update({ preparing: true });
  await expect.element(page.getByText("Loading models…")).toBeVisible();
  await expect.element(button("Stop")).toBeEnabled();
  await expect.element(input).toHaveTextContent("Still writing");
  update({ error: "Agent could not connect" });
  await expect
    .poll(() => refresh.mock.calls.at(-1)?.[0])
    .toEqual({ type: "refresh", installationsOnly: true });
  await button("Retry").click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "prepare",
    chatId: "current",
  });
  update({ models: { selected: "", options: [] } });
  await expect
    .element(page.getByText("This agent doesn’t offer model choices."))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await modelPicker.click();
  await expect
    .element(page.getByText("This agent doesn’t offer model choices."))
    .toBeVisible();
  expect(
    dispatch.mock.calls.filter(([action]) => action.type === "prepare")
  ).toHaveLength(2);
});

it("shows Ultracode only on supported Claude models and waits for confirmation", async () => {
  const models = { selected: "a", options: [{ id: "a", name: "Model A" }] };
  const ultracode = {
    selected: "off",
    options: [
      { id: "on", name: "On" },
      { id: "off", name: "Off" },
    ],
  };
  const { dispatch, update } = setup({ agent: "claude", models, ultracode });
  await modelPicker.click();
  const toggle = page.getByRole("switch", { name: "Ultracode" });
  await toggle.click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "ultracode",
    chatId: "current",
    id: "on",
  });
  await expect.element(toggle).not.toBeChecked();
  update({
    agent: "claude",
    models,
    ultracode: { ...ultracode, selected: "on" },
  });
  await expect.element(toggle).toBeChecked();
  update({ agent: "claude", models, ultracode: undefined });
  await expect.element(toggle).not.toBeInTheDocument();
});

const agentModes = {
  codex: {
    selected: "agent",
    options: [
      { id: "read-only", name: "Read-only" },
      { id: "workspace-write", name: "Workspace access" },
      { id: "agent", name: "Auto review" },
      { id: "agent-full-access", name: "Full access" },
    ],
  },
  claude: {
    selected: "auto",
    options: [
      { id: "default", name: "Manual" },
      { id: "acceptEdits", name: "Accept edits" },
      { id: "plan", name: "Plan" },
      { id: "auto", name: "Auto" },
      { id: "bypassPermissions", name: "Bypass permissions" },
    ],
  },
};

it.each(["codex", "claude"] as const)(
  "uses the confirmed %s permissions and leaves the draft untouched",
  async (agent) => {
    const mode = agentModes[agent];
    const { dispatch, update } = setup({ agent, mode, draft: "Keep typing" });
    const trigger = button("Access: Auto");
    await trigger.click();
    const ask = page.getByRole("button", { name: /^Ask for approval/ });
    await expect.element(ask).toHaveAttribute("aria-pressed", "false");
    await expect
      .element(page.getByRole("button", { name: /^Auto\b/ }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(button(agent === "claude" ? "Accept edits" : "Read-only"))
      .toBeVisible();
    if (agent === "claude") await expect.element(button("Plan")).toBeVisible();
    await ask.click();
    const id = agent === "claude" ? "default" : "workspace-write";
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "mode",
      chatId: "current",
      agent,
      id,
    });
    await expect.element(trigger).toBeVisible();
    update({ mode: { ...mode, selected: id } });
    const confirmed = button("Access: Ask for approval");
    await expect.element(confirmed).toBeEnabled();
    await expect.element(input).toHaveTextContent("Keep typing");
    update({
      status: "running",
      turnId: "1",
      mode: { ...mode, selected: id },
      messages: [{ id: "1", role: "user", text: "Hi", tools: [] }],
    });
    await confirmed.click();
    await page.getByRole("button", { name: /^Auto\b/ }).click();
    expect(dispatch).toHaveBeenLastCalledWith({
      type: "mode",
      chatId: "current",
      agent,
      id: mode.selected,
    });
    await expect.element(button("Choose agent")).not.toBeInTheDocument();
    await expect.element(button("Change agent")).not.toBeInTheDocument();
    update({ mode: undefined });
    await expect.element(confirmed).not.toBeInTheDocument();
  }
);

it.each(["codex", "claude"] as const)(
  "requires a separate decision for %s Full access in this exact chat",
  async (agent) => {
    const mode = agentModes[agent];
    const { dispatch, update } = setup({ agent, mode, draft: "Keep me" });
    const chooseFull = async () => {
      await button("Access: Auto").click();
      const full = page.getByRole("button", { name: /^Full access/ });
      await expect.element(full).toHaveTextContent("outside this project");
      await full.click();
      await expect
        .element(page.getByRole("alertdialog", { name: "Enable Full access?" }))
        .toBeVisible();
    };
    await chooseFull();
    const dialog = page.getByRole("alertdialog");
    await expect
      .element(dialog)
      .toHaveTextContent(
        agent === "claude"
          ? "Claude can read and edit files outside this project"
          : "Codex can read and edit files outside this project"
      );
    await expect
      .element(dialog)
      .toHaveTextContent("Approval rules for Grida tools stay the same.");
    await button("Cancel").click();
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(dispatch).not.toHaveBeenCalled();
    await chooseFull();
    update({ chatId: "replacement" });
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(dispatch).not.toHaveBeenCalled();
    await chooseFull();
    await button("Enable").click();
    const id = agent === "claude" ? "bypassPermissions" : "agent-full-access";
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "mode",
      agent,
      chatId: "replacement",
      id,
      confirmed: true,
    });
    update({ chatId: "replacement", mode: { ...mode, selected: id } });
    await expect.element(button("Access: Full access")).toBeVisible();
    await expect.element(input).toHaveTextContent("Keep me");
  }
);

it("withdraws confirmation when a custom permission profile changes", async () => {
  const profile = {
    id: "permission-profile:peer",
    name: "Test profile",
    description: "Original scope",
  };
  const mode = {
    ...agentModes.codex,
    options: [...agentModes.codex.options, profile],
  };
  const { dispatch, update } = setup({ mode });
  await button("Access: Auto").click();
  await page.getByRole("button", { name: /^Test profile/ }).click();
  await expect.element(page.getByRole("alertdialog")).toBeVisible();
  update({
    mode: {
      ...mode,
      options: [
        ...agentModes.codex.options,
        { ...profile, description: "Changed scope" },
      ],
    },
  });
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(dispatch).not.toHaveBeenCalled();
});

it("opens and closes the model list without cycling the popover size", async () => {
  const problems: string[] = [];
  const watch = (event: ErrorEvent) => {
    if (event.message?.includes("ResizeObserver loop"))
      problems.push(event.message);
  };
  window.addEventListener("error", watch);
  try {
    const { dispatch } = setup({
      models: {
        selected: "a",
        options: [
          { id: "a", name: "Alpha" },
          { id: "b", name: "Beta" },
        ],
      },
    });
    await modelPicker.click();
    const choice = page.getByRole("option", { name: "Beta" });
    await expect.element(choice).toBeVisible();
    await choice.click();
    await expect.element(choice).not.toBeInTheDocument();
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "model", id: "b" })
    );
    expect(problems).toEqual([]);
  } finally {
    window.removeEventListener("error", watch);
  }
});

it("keeps the agent's model, effort, speed and Ultracode available while replies are queued", async () => {
  const { dispatch, update } = setup({ agent: "claude", draft: "Review" });
  await modelPicker.click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "prepare",
    chatId: "current",
  });
  const choices = {
    status: "running" as const,
    turnId: "active",
    queue: {
      revision: "r1",
      items: [{ id: "queued", text: "Later" }],
      held: false,
    },
    ultracode: {
      selected: "off",
      options: [
        { id: "off", name: "Off" },
        { id: "on", name: "On" },
      ],
    },
    models: {
      selected: "sonnet",
      options: [
        { id: "opus", name: "Opus" },
        { id: "sonnet", name: "Sonnet" },
      ],
    },
    effort: {
      selected: "high",
      options: ["default", "high", "xhigh", "max"].map((id) => ({
        id,
        name: id,
      })),
    },
    speed: {
      selected: "off",
      options: [
        { id: "off", name: "Off" },
        { id: "on", name: "On" },
      ],
    },
  };
  update(choices);
  const slider = page.getByRole("slider", { name: "Effort" });
  await expect.element(slider).toHaveAttribute("aria-valuemax", "3");
  await slider.click();
  await userEvent.keyboard("{ArrowRight}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "effort",
    chatId: "current",
    id: "xhigh",
  });
  update({ ...choices, effort: { ...choices.effort, selected: "xhigh" } });
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Extra high");
  await button("Reset effort").click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "effort",
    chatId: "current",
    id: "default",
  });
  await button("Response speed").click();
  const fast = page.getByRole("menuitemradio", { name: /^Fast .*more usage/ });
  await expect.element(fast).toHaveAttribute("aria-checked", "false");
  expect(dispatch).toHaveBeenCalledTimes(3);
  await fast.click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "speed",
    chatId: "current",
    id: "on",
  });
  update({ ...choices, speed: { ...choices.speed, selected: "on" } });
  await page.getByRole("switch", { name: "Ultracode" }).click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "ultracode",
    chatId: "current",
    id: "on",
  });
  await button("Sonnet").click();
  await button("Back to effort").click();
  await expect.element(slider).toBeVisible();
  await button("Sonnet").click();
  await expect
    .element(page.getByPlaceholder("Search all models…"))
    .toHaveFocus();
  await userEvent.keyboard("opus");
  await expect
    .element(page.getByRole("option", { name: "Sonnet" }))
    .not.toBeInTheDocument();
  await page.getByRole("option", { name: "Opus" }).click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "model",
    chatId: "current",
    id: "opus",
  });
  await expect.element(slider).toBeVisible();
  await expect.element(input).toHaveTextContent("Review");
});

it("keeps the last effort when returning to the original stop before confirmation", async () => {
  const effort = {
    selected: "medium",
    options: ["low", "medium", "high", "ultra"].map((id) => ({ id, name: id })),
  };
  const { dispatch, update } = setup({
    status: "running",
    turnId: "active",
    models: { selected: "one", options: [{ id: "one", name: "One" }] },
    effort,
  });
  let confirm!: () => void;
  dispatch.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        confirm = resolve;
      })
  );
  await modelPicker.click();
  const slider = page.getByRole("slider", { name: "Effort" });
  await slider.click();
  await userEvent.keyboard("{End}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Ultra");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
  await expect.element(slider).toHaveAttribute("aria-valuetext", "Medium");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "effort",
    chatId: "current",
    id: "ultra",
  });
  update({ effort: { ...effort, selected: "ultra" } });
  confirm();
  await expect.poll(() => dispatch.mock.calls.length).toBe(2);
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "effort",
    chatId: "current",
    id: "medium",
  });
});

it.each(["", "Still writing"])(
  "leaves saved chats unselected on New chat with draft %j until keyboard navigation",
  async (draft) => {
    const { dispatch } = setup({
      draft,
      chats: [
        { id: "current", agent: "codex", title: draft, draftOnly: true },
        { id: "old", agent: "claude", title: "hi" },
      ],
    });
    await expect
      .element(page.getByText("New chat", { exact: true }))
      .toBeVisible();
    await button("Open chat list").click();
    const previous = chatList.getByRole("option", { name: "hi", exact: true });
    await expect.element(previous).toBeVisible();
    await expect
      .element(previous)
      .toHaveAttribute("aria-description", "Claude");
    await userEvent.hover(sidebar.getByRole("button", { name: "New chat" }));
    for (const row of chatList.getByRole("option").all()) {
      await expect.element(row).toHaveAttribute("aria-selected", "false");
      await expect.element(row).not.toHaveAttribute("aria-current");
      expect(getComputedStyle(row.element()).backgroundColor).toBe(
        "rgba(0, 0, 0, 0)"
      );
    }
    (chatList.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(sidebar).toBeVisible();
    expect(dispatch.mock.calls.some(([a]) => a.type === "open")).toBe(false);
    await userEvent.keyboard(draft ? "{ArrowDown}{ArrowDown}" : "{ArrowDown}");
    await expect.element(previous).toHaveAttribute("aria-selected", "true");
    await expect.element(previous).not.toHaveAttribute("aria-current");
    await userEvent.keyboard("{Enter}");
    expect(dispatch).toHaveBeenLastCalledWith({ type: "open", id: "old" });
  }
);

it("keeps New chat in the list and leaves the draft untouched on dismissal", async () => {
  const { dispatch } = setup({ draft: "Still writing", agent: "claude" });
  await expect.element(input).toHaveTextContent("Still writing");
  await expect.element(button("New chat")).not.toBeInTheDocument();
  await button("Open chat list").click();
  const newChat = sidebar.getByRole("button", { name: "New chat" });
  await expect.element(newChat).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(sidebar).not.toBeInTheDocument();
  await expect.element(input).toHaveTextContent("Still writing");
  expect(dispatch).not.toHaveBeenCalled();

  await button("Open chat list").click();
  await newChat.click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "new",
    agent: "claude",
  });
});

it("groups local chats by day and opens the filtered result with Enter", async () => {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  yesterday.setHours(12, 0, 0, 0);
  const { dispatch } = setup({
    chats: [
      {
        id: "current",
        agent: "codex",
        title: "Report",
        updatedAtMs: today.getTime(),
      },
      {
        id: "recent",
        agent: "claude",
        title: "Spring launch",
        updatedAtMs: yesterday.getTime(),
      },
      { id: "old", agent: "codex", title: "Sketches", updatedAtMs: 1 },
      { id: "legacy", agent: "claude", title: "Old notebook" },
    ],
  });
  await button("Open chat list").click();
  for (const heading of ["Today", "Yesterday", "Earlier", "Undated"]) {
    await expect
      .element(chatList.getByText(heading, { exact: true }))
      .toBeVisible();
  }
  await sidebar.getByRole("button", { name: "Search chats" }).click();
  const palette = page.getByRole("dialog", { name: "Search chats" });
  const search = palette.getByPlaceholder("Search chats…");
  await search.fill("Spring");
  await expect
    .element(palette.getByRole("option", { name: "Spring launch" }))
    .toBeVisible();
  await expect
    .element(palette.getByRole("option", { name: "Report" }))
    .not.toBeInTheDocument();
  expect(dispatch).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  await expect.element(palette).not.toBeInTheDocument();
  await expect.element(sidebar).not.toBeInTheDocument();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "open",
    id: "recent",
  });
});

async function openEarlierProjectOptions() {
  await button("Open chat list").click();
  await userEvent.hover(
    chatList.getByRole("option", { name: "Earlier project" })
  );
  await button("Options for Earlier project").click();
}

it("switches from a running chat through search and shows later activity in the drawer", async () => {
  const copyDirectory = vi
    .fn<NonNullable<AcpBridge["copyWorkingDirectory"]>>()
    .mockResolvedValue();
  const { dispatch, update } = setup(
    {
      chats: [
        { id: "current", title: "Current", agent: "codex" },
        { id: "old", title: "Earlier project", agent: "claude" },
      ],
      parentChatId: "old",
      messages: [
        { id: "question", role: "user", text: "Inspect the file", tools: [] },
      ],
      status: "running",
    },
    undefined,
    copyDirectory
  );
  await button("Chat options").click();
  for (const name of ["Archive", "Delete local chat"]) {
    await expect.element(menu(name)).toHaveAttribute("aria-disabled", "true");
  }
  for (const name of ["Rename", "Mark as unread", "Open original chat"]) {
    await expect
      .element(menu(name))
      .not.toHaveAttribute("aria-disabled", "true");
  }
  await menu("Find in chat").click();
  const find = page.getByRole("textbox", { name: "Find in chat" });
  await expect.element(find).toHaveFocus();
  await find.fill("Inspect");
  await expect.element(page.getByText("1 / 1 result")).toBeVisible();
  await button("Close find").click();
  await button("Chat options").click();
  await menu("Copy").click();
  await menu("Copy working directory").click();
  expect(copyDirectory).toHaveBeenCalledExactlyOnceWith("current");
  await expect
    .element(page.getByText("Working directory copied"))
    .toBeVisible();

  await button("Open chat list").click();
  await expect.element(button("New chat")).toBeEnabled();
  const previous = chatList.getByRole("option", { name: "Earlier project" });
  await expect.element(previous).not.toHaveAttribute("aria-disabled", "true");
  await expect.element(button("Options for Earlier project")).toBeEnabled();
  await button("Search chats").click();
  const palette = page.getByRole("dialog", { name: "Search chats" });
  await palette.getByPlaceholder("Search chats…").fill("Earlier");
  const match = palette.getByRole("option", { name: "Earlier project" });
  await expect.element(match).not.toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Enter}");
  await expect.element(palette).not.toBeInTheDocument();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "open", id: "old" });
  const first = { id: "current", title: "Current", agent: "codex" } as const;
  const old = { id: "old", title: "Earlier project", agent: "claude" } as const;
  const other = {
    chatId: old.id,
    agent: old.agent,
    draft: "Earlier draft",
    messages: [
      {
        id: "other-turn",
        role: "user" as const,
        text: "Earlier prompt",
        tools: [],
      },
    ],
  };
  update({
    ...other,
    chats: [{ ...first, running: true, inputNeeded: true }, old],
  });
  await expect.element(input).toHaveTextContent("Earlier draft");
  // The search dialog hands focus to the new composer as its drawer exits.
  await expect.element(input).toHaveFocus();
  await button("Open chat list").click();
  const background = chatList.getByRole("option", { name: "Current" });
  await expect
    .element(background.getByRole("status", { name: "Running" }))
    .toBeVisible();
  await expect.element(background.getByText("Input needed")).toBeVisible();
  const spinner = background
    .getByRole("status", { name: "Running" })
    .element()
    .getBoundingClientRect();
  const badge = background
    .getByText("Input needed")
    .element()
    .getBoundingClientRect();
  expect(spinner.right).toBeLessThanOrEqual(badge.left);
  expect(badge.right).toBeLessThanOrEqual(
    background.element().getBoundingClientRect().right
  );
  await button("Options for Current").click();
  for (const name of ["Archive", "Delete local chat"]) {
    await expect.element(menu(name)).toHaveAttribute("aria-disabled", "true");
  }
  await userEvent.keyboard("{Escape}");
  update({ ...other, chats: [{ ...first, unread: true }, old] });
  await expect
    .element(background.getByRole("img", { name: "Unread" }))
    .toBeVisible();
  await expect
    .element(background.getByRole("status", { name: "Running" }))
    .not.toBeInTheDocument();
  await expect
    .element(background.getByText("Input needed"))
    .not.toBeInTheDocument();
  await background.click();
  expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
    { type: "open", id: "old" },
    { type: "open", id: "current" },
  ]);
});

it("offers chat ID only when the host does not support copying the directory", async () => {
  setup();
  await openEarlierProjectOptions();
  await menu("Copy").click();
  await expect.element(menu("Copy chat ID")).toBeVisible();
  await expect.element(menu("Copy working directory")).not.toBeInTheDocument();
});

it("shows a clipboard error when the host refuses to copy the working directory", async () => {
  const copyDirectory = vi
    .fn<NonNullable<AcpBridge["copyWorkingDirectory"]>>()
    .mockRejectedValue(new Error("Inactive workspace"));
  setup({}, undefined, copyDirectory);
  await openEarlierProjectOptions();
  await menu("Copy").click();
  await menu("Copy working directory").click();
  await expect
    .element(page.getByText("Couldn't copy to the clipboard."))
    .toBeVisible();
});

it("renames an inactive chat without opening it or replacing the current draft", async () => {
  const { dispatch } = setup({ draft: "Current draft" });
  await openEarlierProjectOptions();
  await menu("Rename").click();
  const dialog = page.getByRole("dialog", { name: /rename/i });
  const title = dialog.getByRole("textbox");
  await expect.element(title).toHaveValue("Earlier project");
  await title.fill("Storyboard");
  await dialog.getByRole("button", { name: "Rename", exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "rename",
    id: "old",
    title: "Storyboard",
  });
  await expect.element(input).toHaveTextContent("Current draft");
});

it.each([
  ["Mark as unread", "unread"],
  ["Archive", "archive"],
])("applies %s only to the selected list row", async (label, type) => {
  const { dispatch } = setup();
  await openEarlierProjectOptions();
  await menu(label).click();
  await expect.poll(() => dispatch.mock.calls).toEqual([[{ type, id: "old" }]]);
});

it("renames the active chat inline and keeps focus on the title until Enter", async () => {
  const { dispatch } = setup({
    chats: [{ id: "current", title: "Old heading", agent: "codex" }],
  });
  await button("Chat options").click();
  await menu("Rename").click();
  const title = page.getByRole("textbox", { name: "Chat title" });
  await expect.element(title).toHaveFocus();
  await title.fill("New heading");
  await userEvent.keyboard("{Enter}");
  await expect.element(title).not.toBeInTheDocument();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "rename",
    id: "current",
    title: "New heading",
  });
});

function sharedAgentChat(
  initial: Partial<AcpView> = {},
  preferred?: NonNullable<ContextType<typeof ChatAgents>>["preferred"]
) {
  const host: NonNullable<ContextType<typeof ChatAgents>> = {
    index: {
      grida: false,
      agent: "codex",
      agents: [
        { agent: "claude", available: true },
        { agent: "codex", available: true },
      ],
      chats: [],
      chatId: "current",
    },
    changing: false,
    preferred,
    refresh: vi.fn<() => void>(),
    open: vi.fn<NonNullable<ContextType<typeof ChatAgents>>["open"]>(),
    archives: async () => ({
      rows: [
        { agent: "claude", id: "local-archive", title: "Local archive" },
        { agent: "grida", id: "native-archive", title: "Native archive" },
      ],
    }),
    others: [{ agent: "grida", id: "current", title: "Native notes" }],
  };
  const pane = setup(
    {
      chats: [{ id: "current", agent: "codex", title: "Local notes" }],
      ...initial,
    },
    undefined,
    undefined,
    undefined,
    host
  );
  return { ...pane, host };
}
it("keeps a local draft with its owner and opens the preferred agent on New chat", async () => {
  const { host, dispatch } = sharedAgentChat(
    { chats: [], draft: "Keep this text" },
    "grida"
  );
  await expect.element(input).toHaveTextContent("Keep this text");
  expect(host.open).not.toHaveBeenCalled();
  await button("Open chat list").click();
  await sidebar.getByRole("button", { name: "New chat" }).click();
  expect(host.open).toHaveBeenCalledExactlyOnceWith("grida", null, "current");
  expect(dispatch).not.toHaveBeenCalled();
});
it.each(["idle", "running"] as const)(
  "routes a new local chat to the preference while the current chat is %s",
  async (status) => {
    const { host, dispatch } = sharedAgentChat(
      {
        status,
        messages: [{ role: "user", id: "m", text: "Earlier", tools: [] }],
      },
      "claude"
    );
    await expect
      .element(page.getByText("Earlier", { exact: true }))
      .toBeVisible();
    expect(dispatch).not.toHaveBeenCalled();
    await button("Open chat list").click();
    await sidebar.getByRole("button", { name: "New chat" }).click();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "new",
      agent: "claude",
    });
    expect(host.open).not.toHaveBeenCalled();
  }
);
it("starts a blank local draft with the preferred agent automatically", async () => {
  const { host, dispatch } = sharedAgentChat({ chats: [] }, "claude");
  await expect
    .poll(() => dispatch.mock.calls)
    .toEqual([[{ type: "select", agent: "claude" }]]);
  expect(host.open).not.toHaveBeenCalled();
});
it("keeps matching session IDs distinct when leaving a running chat for Grida through search", async () => {
  const { host, dispatch } = sharedAgentChat({
    status: "running",
    messages: [{ role: "user", id: "m", text: "Earlier", tools: [] }],
  });
  await button("Open chat list").click();
  await expect
    .element(chatList.getByRole("option", { name: "Local notes" }))
    .toHaveAttribute("aria-current", "true");
  const native = chatList.getByRole("option", { name: "Native notes" });
  await expect.element(native).not.toHaveAttribute("aria-current");
  await expect.element(native).toHaveAttribute("aria-description", "Grida");
  await expect
    .element(chatList.getByRole("img", { name: "Codex" }))
    .toBeVisible();
  await expect
    .element(chatList.getByRole("img", { name: "Grida" }))
    .not.toBeInTheDocument();
  await button("Search chats").click();
  const palette = page.getByRole("dialog", { name: "Search chats" });
  await expect
    .element(palette.getByRole("img", { name: "Codex" }))
    .toBeVisible();
  await palette.getByPlaceholder("Search chats…").fill("Grida");
  await expect.element(palette.getByText("Native notes")).toBeVisible();
  await expect
    .element(palette.getByRole("img", { name: "Grida" }))
    .not.toBeInTheDocument();
  await expect
    .element(palette.getByText("Local notes"))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  expect(host.open).toHaveBeenCalledExactlyOnceWith(
    "grida",
    "current",
    "current",
    { archived: false }
  );
  expect(dispatch).not.toHaveBeenCalled();
});
it("keeps all agents' archives separate and sends archive navigation to the owning host", async () => {
  const { host, dispatch } = sharedAgentChat();
  await button("Open chat list").click();
  await button("Archived").click();
  await expect.element(chatList.getByText("Local archive")).toBeVisible();
  await expect.element(chatList.getByText("Native archive")).toBeVisible();
  await expect
    .element(chatList.getByRole("img", { name: "Claude" }))
    .toBeVisible();
  await expect
    .element(chatList.getByRole("img", { name: "Grida" }))
    .not.toBeInTheDocument();
  await expect
    .element(chatList.getByText("Local notes"))
    .not.toBeInTheDocument();
  await button("All chats").click();
  await expect
    .element(chatList.getByText("Native archive"))
    .not.toBeInTheDocument();
  await expect.element(chatList.getByText("Native notes")).toBeVisible();
  await button("Archived").click();
  await chatList.getByText("Native archive").click();
  expect(host.open).toHaveBeenCalledExactlyOnceWith(
    "grida",
    "native-archive",
    "current",
    { archived: true }
  );
  expect(dispatch).not.toHaveBeenCalled();
});

it.each(["initial", "refresh"])(
  "preserves saved chat access on a failed %s preference read",
  async (failure) => {
    let refresh!: () => void;
    let offline = failure === "initial";
    vi.stubGlobal("gridaAgentPreferences", {
      get: async () => {
        if (offline) throw new Error("Settings unavailable");
        return {
          agent: "claude",
          agents: [{ agent: "claude", available: true }],
        };
      },
      onChange: (listener: () => void) => {
        refresh = listener;
        return () => {};
      },
    });
    const { dispatch } = setup(
      { draft: "Keep this draft" },
      {
        role: "chat",
        returnToMainWindow: async () => {},
        navigation: {
          index: async () => ({
            grida: false,
            chatId: "current",
            agents: [],
            agent: "codex",
            chats: [],
          }),
          listGrida: async () => [],
          choose: async () => {},
        },
      }
    );
    await expect.element(input).toHaveTextContent("Keep this draft");
    if (failure === "refresh") {
      offline = true;
      refresh();
    }
    await button("Open chat list").click();
    const start = sidebar.getByRole("button", { name: "New chat" });
    if (failure === "initial") {
      await expect.element(start).toBeDisabled();
      await expect
        .element(sidebar.getByRole("alert"))
        .toHaveTextContent("Couldn’t load agent settings.");
      await chatList.getByRole("option", { name: "Earlier project" }).click();
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({
        type: "open",
        id: "old",
      });
    } else {
      await start.click();
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({
        type: "new",
        agent: "claude",
      });
    }
  }
);

it("keeps the last preference when a detached agent change is still pending", async () => {
  let preference: AcpView["agent"] = "codex";
  let refresh!: () => void;
  vi.stubGlobal("gridaAgentPreferences", {
    get: async () => ({ agent: preference, agents: [] }),
    onChange: (listener: () => void) => {
      refresh = listener;
      return () => {};
    },
  });
  const selected = Promise.withResolvers<void>();
  const { dispatch, update } = setup(
    {},
    {
      role: "chat",
      returnToMainWindow: async () => {},
      navigation: {
        index: async () => ({
          grida: false,
          chatId: "current",
          agents: [],
          agent: "codex",
          chats: [],
        }),
        listGrida: async () => [],
        choose: async () => {},
      },
    }
  );
  dispatch.mockImplementationOnce(() => selected.promise);
  await expect.element(input).toBeVisible();
  preference = "claude";
  refresh();
  await expect
    .poll(() => dispatch.mock.calls)
    .toEqual([[{ type: "select", agent: "claude" }]]);
  preference = "codex";
  refresh();
  await expect.element(button("Open chat list")).toBeVisible();
  update({ agent: "claude" });
  selected.resolve();
  await expect
    .poll(() => dispatch.mock.calls)
    .toEqual([
      [{ type: "select", agent: "claude" }],
      [{ type: "select", agent: "codex" }],
    ]);
});

it("recovers a delayed project history in the open drawer without changing chats", async () => {
  let available = false;
  const choose = vi.fn<() => Promise<void>>();
  const { dispatch } = setup(
    {},
    {
      role: "chat",
      returnToMainWindow: async () => {},
      navigation: {
        index: async () => ({
          grida: false,
          chatId: "current",
          agents: [],
          agent: "codex",
          chats: [],
        }),
        listGrida: async () => {
          if (!available) throw new Error("Catalog starting");
          return [{ id: "remote", title: "Restored project chat" }];
        },
        choose,
      },
    }
  );
  await button("Open chat list").click();
  await expect.element(chatList.getByText("Earlier project")).toBeVisible();
  await expect
    .element(sidebar.getByRole("alert"))
    .toHaveTextContent("Couldn’t load Grida chats.");
  available = true;
  await expect
    .element(chatList.getByText("Restored project chat"))
    .toBeVisible();
  await expect.element(sidebar.getByRole("alert")).not.toBeInTheDocument();
  expect(dispatch).not.toHaveBeenCalled();
  expect(choose).not.toHaveBeenCalled();
});

it("keeps the local drawer and archive usable while Grida history is offline and refreshes automatically on open", async () => {
  const chats: AcpView["chats"] = [
    { id: "local", agent: "codex", title: "Local notes" },
    { id: "old", agent: "claude", title: "Local archive", archived: true },
  ];
  let online = false;
  const choose = vi.fn<() => Promise<void>>();
  const { dispatch } = setup(
    { chats },
    {
      role: "chat",
      returnToMainWindow: async () => {},
      navigation: {
        index: async () => ({
          grida: false,
          chatId: "current",
          agents: [{ agent: "codex", available: true }],
          agent: "codex",
          chats,
        }),
        listGrida: async () => {
          if (!online) throw new Error("private error");
          return [{ id: "remote", title: "Grida notes" }];
        },
        choose,
      },
    }
  );
  await button("Open chat list").click();
  await expect.element(chatList.getByText("Local notes")).toBeVisible();
  await expect
    .element(sidebar.getByRole("alert"))
    .toHaveTextContent("Couldn’t load Grida chats.");
  await button("Archived").click();
  await expect.element(chatList.getByText("Local archive")).toBeVisible();
  await expect
    .element(sidebar.getByRole("alert"))
    .toHaveTextContent("Couldn’t load Grida archives.");
  online = true;
  await userEvent.keyboard("{Escape}");
  await button("Open chat list").click();
  await expect.element(chatList.getByText("Grida notes")).toBeVisible();
  await expect.element(sidebar.getByRole("alert")).not.toBeInTheDocument();
  expect(choose).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps local archive actions on local rows in the combined drawer", async () => {
  const { dispatch, host } = sharedAgentChat({
    chats: [
      { id: "current", agent: "codex", title: "Local notes" },
      {
        id: "local-archive",
        agent: "claude",
        title: "Local archive",
        archived: true,
      },
    ],
  });
  await button("Open chat list").click();
  await button("Archived").click();
  const row = chatList.getByRole("option", { name: "Local archive" });
  await userEvent.hover(row);
  await button("Options for Local archive").click();
  await menu("Unarchive").click();
  await expect.poll(() => dispatch.mock.calls.length).toBe(1);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "restore",
    id: "local-archive",
  });
  expect(host.open).not.toHaveBeenCalled();
});

it("keeps archived chats reachable without mixing them with current chats", async () => {
  const { dispatch } = setup({
    chats: [
      { id: "old", title: "Earlier project", agent: "claude", archived: true },
    ],
  });
  await button("Open chat list").click();
  const row = chatList.getByRole("option", { name: "Earlier project" });
  await expect.element(row).not.toBeInTheDocument();
  await button("Archived").click();
  await userEvent.hover(row);
  await button("Options for Earlier project").click();
  await menu("Unarchive").click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "restore",
    id: "old",
  });
  await expect.element(page.getByText("Chat unarchived")).toBeVisible();
});

it.each(["empty", "edited", "different", "agent changed"] as const)(
  "restores the archive and only reopens it from the untouched draft (%s)",
  async (state) => {
    const source = { id: "current", title: "Source", agent: "codex" } as const;
    const { dispatch, update } = setup({
      chats: [source],
      draft: "Source draft",
    });
    const archived = { ...source, archived: true };
    const blank = {
      id: "new",
      title: "",
      agent: "codex",
      draftOnly: true,
    } as const;
    dispatch.mockImplementationOnce(async () => update({ chats: [archived] }));
    dispatch.mockImplementationOnce(async () =>
      update({ chats: [blank, archived], chatId: "new", draft: "" })
    );
    await button("Chat options").click();
    await menu("Archive").click();
    await expect.element(page.getByText("Chat archived")).toBeVisible();
    expect(dispatch.mock.calls).toEqual([
      [{ type: "archive", id: "current" }],
      [{ type: "new", agent: "codex" }],
    ]);
    const draft: Partial<AcpView> = {
      chats: [blank, source],
      chatId: state === "different" ? "other" : "new",
      draft: state === "edited" ? "Keep this" : "",
      agent: state === "agent changed" ? "claude" : "codex",
    };
    update({ ...draft, chats: [blank, archived] });
    dispatch.mockClear();
    dispatch.mockImplementationOnce(async () => update(draft));
    await button("Undo").click();
    expect(dispatch.mock.calls).toEqual([
      [{ type: "restore", id: "current" }],
      ...(state === "empty" ? [[{ type: "open", id: "current" }]] : []),
    ]);
  }
);

it.each(["grida", "claude"] as const)(
  "replaces the archived local conversation with the %s default",
  async (agent) => {
    const { dispatch, host } = sharedAgentChat({}, agent);
    await button("Chat options").click();
    await menu("Archive").click();
    await expect.element(page.getByText("Chat archived")).toBeVisible();
    expect(dispatch.mock.calls).toEqual([
      [{ type: "archive", id: "current" }],
      ...(agent === "claude" ? [[{ type: "new", agent }]] : []),
    ]);
    if (agent === "grida") {
      expect(host.open).toHaveBeenCalledExactlyOnceWith(
        "grida",
        null,
        "current"
      );
      await button("View").click();
      expect(host.open).toHaveBeenLastCalledWith(
        "codex",
        "current",
        undefined,
        { archived: true }
      );
    } else {
      expect(host.open).not.toHaveBeenCalled();
      await expect.element(button("Undo")).toBeVisible();
    }
  }
);

it.each(["fresh", "saved"])(
  "keeps the correct agent after deleting a local chat (%s replacement)",
  async (replacement) => {
    const saved = { id: "saved", agent: "codex", title: "Earlier" } as const;
    const fresh = {
      id: "fresh",
      agent: "codex",
      title: "",
      draftOnly: true,
    } as const;
    const { dispatch, host, update } = sharedAgentChat(
      {
        chats: [
          { id: "current", agent: "codex", title: "Local notes" },
          ...(replacement === "saved" ? [saved] : []),
        ],
      },
      "grida"
    );
    dispatch.mockImplementationOnce(async () =>
      update({
        chatId: replacement,
        chats: [replacement === "saved" ? saved : fresh],
      })
    );
    await button("Chat options").click();
    await menu("Delete local chat").click();
    const confirmation = page.getByRole("dialog", {
      name: "Delete local chat?",
    });
    await confirmation
      .getByRole("button", { name: "Delete local chat" })
      .click();
    await expect.element(confirmation).not.toBeInTheDocument();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "delete",
      id: "current",
    });
    if (replacement === "fresh")
      expect(host.open).toHaveBeenCalledExactlyOnceWith("grida", null, "fresh");
    else expect(host.open).not.toHaveBeenCalled();
  }
);

it("views the archived chat from its confirmation without changing another row", async () => {
  const { dispatch } = setup();
  await openEarlierProjectOptions();
  await menu("Archive").click();
  await button("View").click();
  expect(dispatch.mock.calls).toEqual([
    [{ type: "archive", id: "old" }],
    [{ type: "open", id: "old" }],
  ]);
});

it("keeps the current chat on a failed archive without offering Undo", async () => {
  const { dispatch } = setup({
    chats: [{ id: "current", title: "Source", agent: "codex" }],
  });
  dispatch.mockRejectedValueOnce(new Error("Save failed"));
  await button("Chat options").click();
  await menu("Archive").click();
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(button("Undo")).not.toBeInTheDocument();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "archive",
    id: "current",
  });
});

it("only deletes the selected local chat after explicit confirmation", async () => {
  const { dispatch } = setup();
  await openEarlierProjectOptions();
  await menu("Delete local chat").click();
  const confirmation = page.getByRole("dialog", { name: "Delete local chat?" });
  await expect.element(confirmation).toBeVisible();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect.element(confirmation).not.toBeInTheDocument();
  expect(dispatch).not.toHaveBeenCalled();
  await openEarlierProjectOptions();
  await menu("Delete local chat").click();
  await confirmation.getByRole("button", { name: "Delete local chat" }).click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "delete",
    id: "old",
  });
});

const sentence = "I’ll check the docs.\n\n";
const started = new Date(2026, 6, 12, 9).getTime();
const request: AcpView["messages"][number] = {
  id: "question",
  role: "user",
  text: "Check the docs",
  tools: [],
  createdAtMs: started,
};
const response: AcpView["messages"][number] = {
  id: "reply",
  role: "assistant",
  text: sentence + "**Found it.**",
  tools: [
    {
      id: "read",
      title: "Read README",
      status: "completed",
      textOffset: sentence.length,
    },
  ],
  createdAtMs: started,
  completedAtMs: started + 12_345,
};

it("orders interleaved work and copies just the settled Markdown answer", async () => {
  const { container, dispatch } = setup({
    messages: [
      request,
      {
        ...response,
        timeline: [
          { at: 0, item: { kind: "thinking", id: "before" } },
          { at: sentence.length, item: { kind: "tool", id: "read" } },
          { at: sentence.length, item: { kind: "thinking", id: "after" } },
        ],
      },
    ],
  });
  const work = button("Worked for 12s");
  await expect.element(work).toHaveAttribute("aria-expanded", "false");
  await expect.element(page.getByText("Read README")).not.toBeInTheDocument();
  await expect
    .element(page.getByText("Found it.", { exact: true }))
    .toBeVisible();
  expect(
    Array.from(container.querySelectorAll("time"), (node) => node.dateTime)
  ).toEqual([
    new Date(started).toISOString(),
    new Date(started + 12_345).toISOString(),
  ]);
  await work.click();
  await expect.element(page.getByText("Read README")).toBeVisible();
  const text = container.innerText;
  expect(text).toContain(sentence.trim());
  expect(text).not.toMatch(/Reasoned|Thinking/);
  expect(text.indexOf(sentence.trim())).toBeLessThan(
    text.indexOf("Read README")
  );
  expect(text.indexOf("Read README")).toBeLessThan(text.indexOf("Found it."));
  const copy = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockResolvedValue(undefined);
  try {
    await userEvent.hover(page.getByText("Found it."));
    await button("Copy").last().click();
    expect(copy).toHaveBeenCalledExactlyOnceWith("**Found it.**");
  } finally {
    copy.mockRestore();
  }
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps a confirmed failure visible after tools recover", async () => {
  const failure = "The agent declined this request.";
  const integrationNotice = "This chat can’t use Grida tools.";
  const { update } = setup({
    messages: [request, { ...response, tools: [], text: "", failure }],
    integrationNotice,
  });
  await expect.element(page.getByText(integrationNotice)).toBeVisible();
  update({ integrationNotice: undefined });
  await expect
    .element(page.getByText(integrationNotice))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(failure)).toBeVisible();
  await expect.element(page.getByText(/Failed after/)).toBeVisible();
  await expect.element(input).toBeEnabled();
});

it("shows partial work on Stop, preserves old messages and separates a later request", async () => {
  const { container } = setup({
    messages: [
      request,
      {
        ...response,
        stopped: true,
        tools: [{ id: "read", status: "in_progress", title: "Partial read" }],
      },
      {
        ...request,
        id: "later",
        text: "New request",
        createdAtMs: started + 15 * 60_000,
      },
      { id: "legacy", role: "assistant", text: "_Stopped._", tools: [] },
    ],
  });
  await expect.element(page.getByText("You stopped")).toBeVisible();
  await expect.element(button("You stopped")).not.toBeInTheDocument();
  await expect.element(page.getByText("Unconfirmed")).toBeVisible();
  await expect.element(page.getByText("Partial read")).toBeVisible();
  await expect.element(page.getByText("Stopped.")).toBeVisible();
  expect(container.querySelectorAll("time")).toHaveLength(4);
  await expect.element(button("Edit and resubmit")).not.toBeInTheDocument();
  await expect.element(button("Fork chat")).not.toBeInTheDocument();
});

it("finds text inside collapsed work, reveals its highlight and restores composer focus", async () => {
  const { dispatch } = setup({
    messages: [request, response],
    draft: "Preserve draft",
  });
  await input.click();
  const modifier = /Mac/.test(navigator.platform) ? "Meta" : "Control";
  await userEvent.keyboard(`{${modifier}>}f{/${modifier}}`);
  const find = page.getByRole("textbox", { name: "Find in chat" });
  await expect.element(find).toHaveFocus();
  await find.fill("I’ll check");
  await expect.element(page.getByText("1 / 1 result")).toBeVisible();
  await expect
    .element(button("Worked for 12s"))
    .toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(() =>
      Array.from(CSS.highlights.get("grida-chat-current") ?? [], String)
    )
    .toEqual(["I’ll check"]);
  await userEvent.keyboard("{Escape}");
  await expect.element(input).toHaveFocus();
  await expect.element(input).toHaveTextContent("Preserve draft");
  await expect
    .element(button("Worked for 12s"))
    .toHaveAttribute("aria-expanded", "false");
  expect(dispatch).not.toHaveBeenCalled();
});

it("cancels an inline edit without branching and forks only from the reply", async () => {
  const { dispatch } = setup({
    messages: [request, response],
    canFork: true,
    reviseBefore: [request.id],
    draft: "Unsent",
  });
  await userEvent.hover(page.getByText(request.text, { exact: true }));
  await expect.element(button("Rewind to here")).not.toBeInTheDocument();
  await button("Edit and resubmit").click();
  await button("Cancel").click();
  expect(dispatch).not.toHaveBeenCalled();
  await userEvent.hover(page.getByText("Found it."));
  await button("Fork chat").click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "fork",
    chatId: "current",
    messageId: "reply",
  });
  await expect.element(input).toHaveTextContent("Unsent");
});

it("keeps a refused edit and the composer draft until the replacement arrives", async () => {
  const { dispatch, update } = setup({
    messages: [request, response],
    reviseBefore: [request.id],
    draft: "Keep this",
  });
  const pending = Promise.withResolvers<void>();
  dispatch.mockImplementationOnce(() => pending.promise);
  await userEvent.hover(page.getByText(request.text, { exact: true }));
  await button("Edit and resubmit").click();
  const replacement = page.getByRole("textbox", {
    name: "Replacement message",
  });
  await expect.element(replacement).toHaveValue(request.text);
  await expect
    .element(
      page.getByText(
        "Replaces this and 1 later message. Completed work isn’t undone."
      )
    )
    .toBeVisible();
  await replacement.fill("Check the tests");
  await userEvent.keyboard("{Enter}{Enter}");
  await expect.element(replacement).toHaveAttribute("readonly");
  await expect.element(input).toHaveTextContent("Keep this");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "revise",
    chatId: "current",
    messageId: "question",
    text: "Check the tests",
  });
  update({ error: "Couldn't replace this message." });
  pending.resolve();
  await expect.element(replacement).not.toHaveAttribute("readonly");
  await expect.element(replacement).toHaveValue("Check the tests");
  update({ error: undefined });
  await userEvent.keyboard("{Enter}");
  expect(dispatch).toHaveBeenCalledTimes(2);
  const revised = { ...request, id: "changed", text: "Check the tests" };
  update({ messages: [revised, response], reviseBefore: [revised.id] });
  await expect.element(replacement).not.toBeInTheDocument();
  await expect.element(input).toHaveTextContent("Keep this");
  await userEvent.hover(page.getByText(revised.text, { exact: true }));
  await expect.element(button("Edit and resubmit")).toBeEnabled();
});

it("shows conversation navigation only with a wide gutter and jumps to a loaded request", async () => {
  const { container, dispatch } = setup({
    messages: Array.from({ length: 12 }, (_, index) => [
      { ...request, id: "q" + index, text: "Prompt " + index },
      { ...response, id: "a" + index, text: "Answer " + index, tools: [] },
    ]).flat(),
  });
  const rail = page.getByRole("slider", { name: "Conversation navigator" });
  await expect
    .element(page.getByText("Prompt 11", { exact: true }))
    .toBeVisible();
  await expect.element(rail).not.toBeInTheDocument();
  container.style.width = "1024px";
  await expect.element(rail).toBeVisible();
  rail.element().focus();
  await userEvent.keyboard("{Home}{Enter}");
  await expect.element(rail).toHaveAttribute("aria-valuenow", "1");
  await expect.element(button("Scroll to latest message")).toBeVisible();
  await button("Scroll to latest message").click();
  await expect.element(rail).toHaveAttribute("aria-valuenow", "12");
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps focus on the next chat when the previous options menu exits", async () => {
  const { update, dispatch } = setup({
    messages: [request, response],
    chats: [
      { id: "current", agent: "codex", title: "Review" },
      { id: "other", agent: "claude", title: "Other chat" },
    ],
  });
  await button("Chat options").click();
  await expect.element(menu("Find in chat")).toBeVisible();
  update({ chatId: "other", agent: "claude", draft: "Continue here" });
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  await expect.element(input).toHaveTextContent("Continue here");
  await expect.element(input).toHaveFocus();
  expect(dispatch).not.toHaveBeenCalled();
});

it("opens Find from chat options and forks the entire current chat without a message cursor", async () => {
  const { dispatch, update } = setup({
    messages: [request, response],
    chats: [
      { id: "current", agent: "codex", title: "Review" },
      { id: "old", agent: "claude", title: "Original" },
    ],
    canFork: true,
    draft: "Unsent",
  });
  await button("Chat options").click();
  await menu("Find in chat").click();
  const field = page.getByRole("textbox", { name: "Find in chat" });
  await expect.element(field).toHaveFocus();
  await field.fill("found");
  await expect.element(page.getByText("1 / 1 result")).toBeVisible();
  await button("Close find").click();
  await button("Chat options").click();
  await menu("Fork chat").click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "fork",
    chatId: "current",
  });
  await expect.element(input).toHaveTextContent("Unsent");
  update({ parentChatId: "old", canFork: false });
  await expect.element(button("Fork chat")).not.toBeInTheDocument();
  await button("Chat options").click();
  await expect.element(menu("Fork chat")).not.toBeInTheDocument();
  await menu("Open original chat").click();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "open", id: "old" });
});

it("only offers edits and reply forks at supported history boundaries", async () => {
  const { dispatch, update, view } = setup({
    messages: [
      request,
      response,
      { ...request, id: "second", text: "Again" },
      { ...response, id: "last", text: "Final", tools: [] },
    ],
    canFork: true,
  });
  await expect.element(button("Edit and resubmit")).not.toBeInTheDocument();
  await expect.element(button("Fork chat")).toBeInTheDocument();
  update({ forkBefore: ["second"], reviseBefore: [request.id] });
  await userEvent.hover(page.getByText(request.text, { exact: true }));
  await button("Edit and resubmit").click();
  const replacement = page.getByRole("textbox", {
    name: "Replacement message",
  });
  await expect.element(replacement).toHaveValue(request.text);
  await expect
    .element(page.getByText(/Replaces this and 3 later messages/))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await userEvent.hover(page.getByText("Found it."));
  await button("Fork chat").first().click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "fork",
    chatId: view.chatId,
    messageId: "reply",
  });
});

it("keeps grouped tool outcomes inspectable and allows a supported fork after a tool-only reply", async () => {
  const { dispatch } = setup({
    messages: [
      request,
      {
        ...response,
        text: "",
        tools: [
          { id: "one", title: "Read index", status: "completed" },
          { id: "two", title: "Open notes", status: "failed" },
        ],
      },
    ],
    canFork: true,
    reviseBefore: [request.id],
  });
  await expect.element(page.getByText("1 failed")).toBeVisible();
  const tools = page.getByRole("button", { name: /2 tool calls/ });
  await tools.click();
  await expect.element(page.getByText("Read index")).toBeVisible();
  await expect.element(page.getByText("Open notes")).toBeVisible();
  expect(dispatch).not.toHaveBeenCalled();
  await userEvent.hover(page.getByText(request.text, { exact: true }));
  await button("Edit and resubmit").click();
  await expect
    .element(
      page.getByText("Replaces this message. Completed work isn’t undone.")
    )
    .toBeVisible();
  await button("Cancel").click();
  await button("Fork chat").click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "fork",
    chatId: "current",
    messageId: "reply",
  });
});

it("keeps the new chat heading stable while typing a command and respects an explicit title", async () => {
  const { update } = setup({
    draft: "/review",
    chats: [
      { id: "current", agent: "codex", title: "/review", draftOnly: true },
    ],
  });
  await expect
    .element(page.getByText("New chat", { exact: true }))
    .toBeVisible();
  update({
    chats: [{ id: "current", agent: "codex", title: "Review this branch" }],
  });
  await expect
    .element(page.getByText("Review this branch", { exact: true }))
    .toBeVisible();
});

it.each(["claude", "codex"] as const)(
  "reattaches a refreshed %s pane to live work without replay or lost stream updates",
  async (agent) => {
    const messages = (text: string): AcpView["messages"] => [
      request,
      { id: "reply", role: "assistant", text, tools: [] },
    ];
    const initial: AcpView = {
      workspace: "Project",
      agents: [{ agent, available: true }],
      chats: [{ id: "chat", agent, title: "Review", running: true }],
      chatId: "chat",
      agent,
      status: "running",
      turnId: request.id,
      draft: "",
      messages: messages("Partial reply"),
      permissions: [],
    };
    const delayed = Promise.withResolvers<AcpView>();
    const listeners = new Set<(view: AcpView) => void>();
    const dispatch = vi.fn<AcpBridge["dispatch"]>(async () => {});
    let refreshed = false;
    const bridge: AcpBridge = {
      read: async () => (refreshed ? delayed.promise : initial),
      dispatch,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const container = document.createElement("div");
    container.style.cssText = "width:320px;height:640px";
    document.body.append(container);
    root = createRoot(container);
    root.render(<AcpChatPane bridge={bridge} />);
    await expect.element(page.getByText("Partial reply")).toBeVisible();
    await expect.element(button("Stop")).toBeEnabled();
    root.render(null);
    await expect.poll(() => listeners.size).toBe(0);
    refreshed = true;
    root.render(<AcpChatPane bridge={bridge} />);
    await expect.poll(() => listeners.size).toBe(1);
    const publish = (view: AcpView) =>
      listeners.forEach((notify) => notify(view));
    const latest = {
      ...initial,
      draft: "Next question",
      messages: messages("More arrived"),
    };
    publish(latest);
    await expect.element(page.getByText("More arrived")).toBeVisible();
    delayed.resolve(initial);
    await delayed.promise;
    await expect.element(input).toHaveTextContent("Next question");
    await expect.element(button("Send")).toBeEnabled();
    await expect
      .element(page.getByText("Partial reply"))
      .not.toBeInTheDocument();
    publish({
      ...latest,
      status: "idle",
      turnId: undefined,
      messages: messages("Complete reply"),
    });
    await expect.element(page.getByText("Complete reply")).toBeVisible();
    await expect.element(button("Stop")).not.toBeInTheDocument();
    await expect.element(input).toHaveTextContent("Next question");
    expect(dispatch.mock.calls.filter(([a]) => a.type !== "refresh")).toEqual(
      []
    );
  }
);

it("pops out an unsent or running local chat without resending or stopping it", async () => {
  const popOut = vi.fn<(chatId: string) => Promise<void>>(async () => {});
  const { dispatch, update } = setup(
    {
      draft: "Unsent",
      chats: [{ id: "current", title: "Current", agent: "codex" }],
    },
    {
      role: "workspace",
      popOut,
      getWindowState: async () => ({ poppedOut: false, canReturn: false }),
      onWindowStateChange: () => () => {},
    }
  );
  await button("Pop out chat").click();
  expect(popOut).toHaveBeenCalledExactlyOnceWith("current");
  await expect.element(input).toHaveTextContent("Unsent");
  await button("Chat options").click();
  await menu("Pop out chat").click();
  expect(popOut).toHaveBeenCalledTimes(2);
  update({
    status: "running",
    messages: [request, { ...response, completedAtMs: undefined }],
    permissions: [
      {
        id: "pending",
        title: "Check access?",
        options: [{ id: "yes", kind: "allow_once", label: "Allow access" }],
      },
    ],
  });
  await expect.element(button("Allow access")).toBeVisible();
  await button("Pop out chat").click();
  expect(popOut).toHaveBeenCalledTimes(3);
  expect(dispatch).not.toHaveBeenCalled();
  update({ draft: "x".repeat(65_537) });
  await expect.element(button("Pop out chat")).toBeDisabled();
});

it("keeps a failed pop-out in the workspace with its existing draft", async () => {
  const popOut = vi.fn<(chatId: string) => Promise<void>>(async () => {
    throw new Error("Failed to load");
  });
  const { dispatch } = setup(
    { draft: "Keep this" },
    {
      role: "workspace",
      popOut,
      getWindowState: async () => ({ poppedOut: false, canReturn: false }),
      onWindowStateChange: () => () => {},
    }
  );
  await button("Pop out chat").click();
  await expect.element(button("Pop out chat")).toBeEnabled();
  await expect.element(input).toHaveTextContent("Keep this");
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps streaming, approvals, history and drafts available in the detached chat until return", async () => {
  const returnToMainWindow = vi.fn<() => Promise<void>>(async () => {});
  const { container, dispatch, update } = setup(
    {
      workspace: "Project",
      draft: "Next",
      status: "running",
      messages: [
        request,
        {
          ...response,
          text: "Working on the docs",
          completedAtMs: undefined,
          tools: [],
        },
      ],
      permissions: [
        {
          id: "review",
          title: "Check access?",
          options: [{ id: "yes", kind: "allow_once", label: "Allow access" }],
        },
      ],
    },
    { role: "chat", returnToMainWindow }
  );
  container.style.display = "flex";
  container.style.flexDirection = "column";
  await expect.element(button("Return to main window")).toBeEnabled();
  await expect
    .element(page.getByRole("heading", { name: "Project" }))
    .toBeVisible();
  expect(container.innerText.match(/\bProject\b/g)).toHaveLength(1);
  await expect.element(button("Pop out chat")).not.toBeInTheDocument();
  await expect.element(input).toHaveTextContent("Next");
  await button("Allow access").click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "answer",
    chatId: "current",
    id: "review",
    option: "yes",
  });
  update({ status: "idle", messages: [request, response], permissions: [] });
  await expect.element(page.getByText("Found it.")).toBeVisible();
  await button("Open chat list").click();
  await chatList.getByRole("option", { name: "Earlier project" }).click();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "open", id: "old" });
  update({
    status: "idle",
    chatId: "old",
    agent: "claude",
    messages: [],
    permissions: [],
    draft: "Earlier draft",
  });
  await expect.element(input).toHaveTextContent("Earlier draft");
  await expect.element(sidebar).not.toBeInTheDocument();
  await input.click();
  const mod = /Mac/.test(navigator.platform) ? "Meta" : "Control";
  await userEvent.keyboard(`{${mod}>}a{/${mod}}`);
  await userEvent.keyboard("Revised");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "draft",
    chatId: "old",
    text: "Revised",
  });
  await button("Return to main window").click();
  expect(returnToMainWindow).toHaveBeenCalledOnce();
  expect(
    dispatch.mock.calls
      .slice(2)
      .every(([action]) => action.type === "draft" && action.chatId === "old")
  ).toBe(true);
});

it("renders a video target beside the note without leaking model context into the draft or message", async () => {
  const label = "Picture region · Frame 15";
  const context = FilmChatContext.comment({
    label,
    context: "private coordinates",
  })!;
  const { container } = setup({
    film: { projectId: "film", channel: "window" },
    draft: "Unsent",
    canFork: true,
    reviseBefore: [request.id],
    messages: [
      {
        ...request,
        text: "Brighten the boat",
        messageContext: context,
        guidance: "read the film guide",
      },
      response,
    ],
  });
  await expect.element(page.getByText(label, { exact: true })).toBeVisible();
  await userEvent.hover(page.getByText("Brighten the boat", { exact: true }));
  await expect.element(input).toHaveTextContent("Unsent");
  expect(container.innerText).not.toMatch(
    /private coordinates|read the film guide/
  );
  expect(button("Edit and resubmit").query()).toBeNull();
  await userEvent.hover(page.getByText("Found it."));
  await expect.element(button("Fork chat")).toBeVisible();
});
it("opens a workspace link in the owning chat during a reply without consuming the draft", async () => {
  const { dispatch } = setup({
    draft: "Unsent",
    status: "running",
    messages: [
      request,
      { ...response, tools: [], text: "[Review notes](./review.md)" },
    ],
  });
  await page.getByText("Review notes", { exact: true }).click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "openFile",
    chatId: "current",
    path: "/review.md",
  });
  await expect.element(input).toHaveTextContent("Unsent");
});

it("uses the workspace browser policy for the preview of a settled reply", async () => {
  const open = vi.fn<Browser.OpenHandler>(() => true);
  const url = "http://localhost:4182/demo";
  const messages = [
    request,
    { ...response, tools: [], text: "Ready at " + url },
  ];
  const { update } = setup(
    { status: "running", messages },
    undefined,
    undefined,
    open
  );
  await expect.element(input).toBeVisible();
  const preview = button("Open web preview at localhost:4182");
  expect(preview.query()).toBeNull();
  update({ status: "idle", messages });
  await preview.click();
  expect(open).toHaveBeenCalledExactlyOnceWith(url);
  update({
    status: "idle",
    messages: [request, { ...messages[1], stopped: true }],
  });
  await expect.element(preview).not.toBeInTheDocument();
});

it("answers a local question with the native survey while another review stays available", async () => {
  const { dispatch, update } = setup({
    status: "running",
    permissions: [
      {
        id: "ask",
        title: "Open README?",
        options: [{ id: "yes", label: "Allow once", kind: "allow_once" }],
      },
    ],
    questions: [
      {
        id: "q",
        owner: { id: "child", name: "Scout" },
        questions: [
          {
            question: "Which clip?",
            options: [{ label: "Dawn" }, { label: "Dusk" }],
            allowCustom: false,
          },
        ],
      },
    ],
  });
  await expect.element(page.getByText("Scout")).toBeVisible();
  await expect.element(button("Allow once")).toBeVisible();
  await expect
    .element(page.getByPlaceholder("Write your own…"))
    .not.toBeInTheDocument();
  await page.getByRole("radio", { name: "Dawn" }).click();
  await button("Submit").click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "answerQuestion",
    chatId: "current",
    id: "q",
    answers: [["Dawn"]],
  });
  update({ questions: [] });
  await expect.element(page.getByText("Which clip?")).not.toBeInTheDocument();
  await button("Allow once").click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "answer",
    chatId: "current",
    id: "ask",
    option: "yes",
  });
});

it("never carries an unfinished answer into another chat with the same request ID", async () => {
  const { dispatch, update } = setup({
    status: "running",
    questions: [{ id: "q", questions: [{ question: "Which clip?" }] }],
  });
  const answer = page.getByPlaceholder("Type your answer…");
  await answer.fill("Opening");
  update({ agent: "claude", chatId: "old", draft: "Second chat" });
  await expect.element(input).toHaveTextContent("Second chat");
  await expect.element(answer).toHaveValue("");
  expect(dispatch).not.toHaveBeenCalled();
});

it("lets a local question accept a write-in or skip without editing the composer", async () => {
  const { dispatch, update } = setup({
    status: "running",
    draft: "Next",
    questions: [{ id: "q", questions: [{ question: "Which clip?" }] }],
  });
  await expect.element(page.getByText("Input needed")).toBeVisible();
  await page.getByPlaceholder("Type your answer…").fill("Opening");
  await button("Submit").click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "answerQuestion",
    chatId: "current",
    id: "q",
    answers: [["Opening"]],
  });
  update({
    questions: [{ id: "q2", questions: [{ question: "What color?" }] }],
  });
  await expect.element(page.getByText("What color?")).toBeVisible();
  await button("Skip").click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "answerQuestion",
    chatId: "current",
    id: "q2",
    answers: [[]],
  });
  await expect.element(input).toHaveTextContent("Next");
});
