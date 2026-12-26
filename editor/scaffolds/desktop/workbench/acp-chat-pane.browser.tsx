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

function setup(initial: Partial<AcpView> = {}) {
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
  let update!: (view: AcpView) => void;
  const bridge: AcpBridge = {
    read: async () => view,
    subscribe(listener) {
      update = listener;
      return () => {};
    },
    dispatch,
  };
  const container = document.createElement("div");
  container.style.cssText = "width: 300px; height: 560px;";
  document.body.append(container);
  root = createRoot(container);
  root.render(<AcpChatPane bridge={bridge} />);
  return {
    view,
    dispatch,
    container,
    update: (change: Partial<AcpView>) => update({ ...view, ...change }),
  };
}

const button = (name: string) =>
  page.getByRole("button", { name, exact: true });
const menu = (name: string) => page.getByRole("menuitem", { name });
const input = page.getByRole("textbox", { name: "Message" });
const sidebar = page.getByRole("dialog", { name: "Chat list" });
const chatList = sidebar.getByRole("listbox", { name: "Chats" });

it("keeps an installed agent's empty state and running footer minimal", async () => {
  const { container, update } = setup();
  await expect.element(input).toBeVisible();
  update({ agent: "claude" });
  await expect
    .element(page.getByRole("heading", { name: "Claude", exact: true }))
    .toBeVisible();
  await expect.element(input).toHaveAttribute("placeholder", "Message Claude");
  expect(container.innerText).not.toMatch(
    /Claude Code|Runs with your local sign-in|Local CLI|\bACP\b/
  );
  await expect
    .element(page.getByText("project", { exact: true }))
    .toBeVisible();
  update({
    agent: "claude",
    status: "running",
    messages: [{ id: "1", role: "user", text: "Hello", tools: [] }],
  });
  await expect.element(button("Stop")).toBeVisible();
  expect(container.innerText).not.toMatch(/\bWorking\b|\bACP\b|Claude Code/);
});

it("keeps text across agent selection, sends with Enter, and accepts only the active agent's permission choices", async () => {
  const { dispatch, update, container } = setup();
  await expect.element(input).toBeVisible();
  await input.fill("Review");
  await button("Choose agent").click();
  await page.getByRole("menuitem", { name: "Claude", exact: true }).click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "select",
    agent: "claude",
  });
  update({ agent: "claude" });
  await expect.element(input).toHaveValue("Review");
  await input.click();
  await userEvent.keyboard("{End}{Shift>}{Enter}{/Shift}README{Enter}");
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "send",
    text: "Review\nREADME",
    chatId: "current",
  });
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
  await expect.element(button("Choose agent")).toBeDisabled();
  await expect.element(button("Choose model")).toBeDisabled();
  await expect.element(button("Open chat list")).toBeDisabled();
  await expect.element(input).toHaveValue("");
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
    id: "check",
    option: "allow",
  });
  expect(container.scrollWidth).toBe(container.clientWidth);
  await button("Stop").click();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "stop" });
});

it("shows saved chats and requires a new chat to change agent after the first send", async () => {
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
  await expect.element(input).toHaveValue("Do not resend");
  await button("Choose agent").click();
  await menu("Codex").click();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "new", agent: "codex" });
});

it("refreshes an unavailable CLI and sends model changes only when offered", async () => {
  const { dispatch, update } = setup();
  await expect.element(input).toBeVisible();
  update({
    agents: [{ agent: "codex", available: false, reason: "Install Codex" }],
    draft: "Keep me",
  });
  await expect.element(button("Send")).toBeDisabled();
  await expect.element(button("Choose model")).not.toBeInTheDocument();
  await button("Check again").click();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "refresh" });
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
  await button("Choose model").click();
  await page.getByRole("option", { name: "Large" }).click();
  expect(dispatch).toHaveBeenLastCalledWith({
    type: "model",
    id: "large",
    chatId: "current",
  });
  await expect.element(input).toHaveValue("Keep me");
  await expect.element(button("Send")).toBeEnabled();
});

it("loads local options only on demand and keeps the picker open through recovery", async () => {
  const { dispatch, update } = setup({ draft: "Still writing" });
  await expect.element(button("Choose model")).toBeEnabled();
  expect(dispatch).not.toHaveBeenCalled();
  await button("Choose model").click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "prepare",
    chatId: "current",
  });
  update({ preparing: true });
  await expect.element(page.getByText("Loading models…")).toBeVisible();
  await expect.element(button("Stop")).toBeEnabled();
  await expect.element(input).toHaveValue("Still writing");
  update({ error: "Agent could not connect" });
  await button("Retry").click();
  expect(dispatch).toHaveBeenCalledTimes(2);
  update({ models: { selected: "", options: [] } });
  await expect
    .element(page.getByText("This agent doesn’t offer model choices."))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await button("Choose model").click();
  await expect
    .element(page.getByText("This agent doesn’t offer model choices."))
    .toBeVisible();
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("uses the loaded agent's effort stops, speed opt-in and searchable model list", async () => {
  const { dispatch, update } = setup({ agent: "claude", draft: "Review" });
  await button("Choose model").click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "prepare",
    chatId: "current",
  });
  const choices = {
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
  await button("Sonnet").click();
  await button("Back to effort").click();
  await expect.element(slider).toBeVisible();
  await button("Sonnet").click();
  await page.getByPlaceholder("Search all models…").fill("opus");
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
  await expect.element(input).toHaveValue("Review");
});

it("keeps the last effort when returning to the original stop before confirmation", async () => {
  const effort = {
    selected: "medium",
    options: ["low", "medium", "high", "ultra"].map((id) => ({ id, name: id })),
  };
  const { dispatch, update } = setup({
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
  await button("Choose model").click();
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

it("keeps New chat in the list and leaves the draft untouched on dismissal", async () => {
  const { dispatch } = setup({ draft: "Still writing", agent: "claude" });
  await expect.element(input).toHaveValue("Still writing");
  await expect.element(button("New chat")).not.toBeInTheDocument();
  await button("Open chat list").click();
  const newChat = sidebar.getByRole("button", { name: "New chat" });
  await expect.element(newChat).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(sidebar).not.toBeInTheDocument();
  await expect.element(input).toHaveValue("Still writing");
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
  await expect.element(input).toHaveValue("Current draft");
});

it.each([
  ["Mark as unread", "unread"],
  ["Archive", "archive"],
])("applies %s only to the selected list row", async (label, type) => {
  const { dispatch } = setup();
  await openEarlierProjectOptions();
  await menu(label).click();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type, id: "old" });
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
