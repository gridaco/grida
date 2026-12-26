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

function setup() {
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
  await expect.element(button("New chat")).toBeDisabled();
  await expect.element(button("Chat history")).toBeDisabled();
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
  await button("Chat history").click();
  await menu("Earlier project").click();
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
  await menu("Large").click();
  expect(dispatch).toHaveBeenLastCalledWith({ type: "model", id: "large" });
  await expect.element(input).toHaveValue("Keep me");
  await expect.element(button("Send")).toBeEnabled();
});
