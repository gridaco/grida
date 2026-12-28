import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {
  AcpBridge,
  AcpTool,
  AcpView,
} from "@/lib/agent-chat/acp-contract";
import { AcpChatPane } from "./acp-chat-pane";
import "@/app/ui.css";

let root: Root;
afterEach(() => {
  root.unmount();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function setup(tools: AcpTool[]) {
  const view: AcpView = {
    workspace: "/project",
    agents: [{ agent: "claude", available: true }],
    draft: "",
    messages: [
      { id: "one", role: "user", text: "Inspect", tools: [] },
      { id: "answer", role: "assistant", text: "**Prior answer**", tools: [] },
      { id: "two", role: "user", text: "Check again", tools: [] },
      { id: "progress", role: "assistant", text: "Checking", tools },
    ],
    agent: "claude",
    chats: [],
    chatId: "current",
    status: "running",
    permissions: [],
  };
  let update!: (view: AcpView) => void;
  const dispatch = vi.fn<AcpBridge["dispatch"]>(async () => {});
  const bridge: AcpBridge = {
    read: async () => view,
    subscribe(listener) {
      update = listener;
      return () => {};
    },
    dispatch,
  };
  const container = document.createElement("div");
  container.style.cssText = "width: 300px; height: 760px;";
  document.body.append(container);
  root = createRoot(container);
  root.render(<AcpChatPane bridge={bridge} />);
  return {
    container,
    dispatch,
    report(tools: AcpTool[], status: AcpView["status"] = "running") {
      update({
        ...view,
        status,
        messages: [
          ...view.messages.slice(0, -1),
          { ...view.messages.at(-1)!, tools },
        ],
      });
    },
  };
}

const button = (name: string) =>
  page.getByRole("button", { name, exact: true });

it("shows the same file summaries and expandable details as built-in chat during a run", async () => {
  const read: AcpTool = {
    id: "private-read-id",
    title: "Read file",
    kind: "read",
    status: "completed",
    locations: [{ path: "docs/guide.md", line: 9 }],
  };
  const edit: AcpTool = {
    id: "private-edit-id",
    title: "Edit file",
    kind: "edit",
    status: "in_progress",
    locations: [{ path: "docs/intro.md" }],
  };
  const reads = [read, { ...read, id: "repeat" }];
  const { report, dispatch, container } = setup([...reads, edit]);
  await button("Read 1 file, editing 1 file").click();
  await button("Read file · guide.md").first().click();
  await expect.element(page.getByText("docs/guide.md")).toBeVisible();
  await expect.element(page.getByText("Line 9")).toBeVisible();
  await button("Editing file · intro.md").click();
  report([...reads, { ...edit, status: "completed", detail: "3 → 5 lines" }]);
  await expect.element(button("Read 1 file, edited 1 file")).toBeVisible();
  await expect.element(page.getByText("docs/intro.md")).toBeVisible();
  await expect.element(page.getByText("3 → 5 lines")).toBeVisible();
  expect(container.innerText).not.toMatch(/private-|Show details|undefined/);
  expect(dispatch).not.toHaveBeenCalled();
});

it("uses real call outcomes, keeps missing results quiet, and never links reported paths", async () => {
  const command: AcpTool = {
    id: "private-call",
    title: "Run command",
    kind: "execute",
    status: "in_progress",
  };
  const { report, container } = setup([command]);
  await expect.element(page.getByText("Running command")).toBeVisible();
  await expect.element(button("Running command")).not.toBeInTheDocument();
  report([{ ...command, status: "failed" }]);
  await expect.element(page.getByText("Command failed")).toBeVisible();
  report([
    {
      ...command,
      id: "tabs",
      title: "mcp__grida__workbench_list_tabs",
      kind: "other",
      status: "completed",
    },
  ]);
  await expect.element(page.getByText("Checked open tabs")).toBeVisible();
  expect(container.innerText).not.toMatch(/No tabs open|mcp__|private-call/);
  report(
    [
      {
        ...command,
        locations: [{ path: "docs/a.txt" }, { path: "docs/b.txt", line: 2 }],
      },
    ],
    "idle"
  );
  await expect.element(page.getByText("Unconfirmed")).toBeVisible();
  await page.getByRole("button", { name: /Run command/ }).click();
  await expect.element(page.getByText("docs/a.txt")).toBeVisible();
  await expect.element(page.getByText("docs/b.txt:2")).toBeVisible();
  expect(container.innerText).not.toContain("Ran command");
  expect(container.querySelector("a")).toBeNull();
});

it("uses exact provider labels without speculating about missing files or content", async () => {
  const write: AcpTool = {
    id: "write",
    title: "Write",
    status: "completed",
    locations: [{ path: "examples/example.ts" }],
  };
  const { report, container } = setup([write]);
  const disclosure = button("Wrote file · example.ts");
  // Move to the disclosure on the first render, before the async composer
  // finishes mounting. Its delayed focus must not consume this Enter.
  const focus = new MutationObserver(() => {
    const target = disclosure.query();
    if (!target) return;
    focus.disconnect();
    target.focus();
  });
  focus.observe(container, { childList: true, subtree: true });
  try {
    await expect.element(disclosure).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Message" }))
      .toBeVisible();
    await new Promise<void>((done) =>
      requestAnimationFrame(() => requestAnimationFrame(() => done()))
    );
    await expect.element(disclosure).toHaveFocus();
  } finally {
    focus.disconnect();
  }
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("examples/example.ts")).toBeVisible();
  expect(container.innerText).not.toMatch(/lines|chars|Show details/);
  report([{ ...write, locations: undefined }]);
  await expect.element(page.getByText("Write", { exact: true })).toBeVisible();
  expect(container.innerText).not.toContain("example.ts");
  report([{ id: "search", title: "WebSearch", status: "completed" }]);
  await expect.element(page.getByText("Searched the web")).toBeVisible();
});

it("allows copying a settled answer and the latest request while the new reply streams", async () => {
  const { dispatch } = setup([]);
  const copy = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockResolvedValue(undefined);
  await expect.element(button("Stop")).toBeVisible();
  await expect.element(page.getByText("Checking")).toBeVisible();
  await userEvent.hover(page.getByText("Prior answer"));
  await button("Copy").nth(1).click();
  expect(copy).toHaveBeenLastCalledWith("**Prior answer**");
  await userEvent.hover(page.getByText("Check again"));
  await button("Copy").last().click();
  expect(copy).toHaveBeenLastCalledWith("Check again");
  expect(dispatch).not.toHaveBeenCalled();
});

it("opens bounded web reports as sources, including search, page and find actions", async () => {
  const tool: AcpTool = {
    id: "private-id",
    title: "WebSearch",
    kind: "search",
    status: "completed",
    report: {
      kind: "web",
      action: "search",
      query: "design docs",
      hits: [{ title: "Docs", url: "https://grida.co/docs" }],
    },
  };
  const { container, report } = setup([tool]);
  await button("Searched the web").click();
  await expect.element(page.getByText("design docs")).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: /Docs/ }))
    .toHaveAttribute("href", "https://grida.co/docs");
  expect(container.innerText).not.toContain("private-id");
  report([
    {
      ...tool,
      report: { kind: "web", action: "open", url: "https://grida.co/" },
    },
  ]);
  await expect.element(button("Opened web page")).toBeVisible();
  report([
    {
      ...tool,
      report: {
        kind: "web",
        action: "find",
        query: "components",
        url: "https://grida.co/",
      },
    },
  ]);
  await expect.element(button("Searched page")).toBeVisible();
  report([
    {
      ...tool,
      report: { kind: "web", action: "open", url: "file:///home/private" },
    },
  ]);
  await expect.element(page.getByRole("link")).not.toBeInTheDocument();
  expect(container.innerText).not.toContain("private");
});

it("shares command and change cards and keeps extension progress out of the shell transcript", async () => {
  const tool: AcpTool = {
    id: "one",
    title: "Run command",
    kind: "execute",
    status: "completed",
    report: {
      kind: "command",
      command: "git status",
      output: "clean",
      exitCode: 0,
      truncated: true,
    },
  };
  const { report, container } = setup([tool]);
  await button("Ran command").click();
  await expect
    .element(page.getByText("Showing part of the result"))
    .toBeVisible();
  expect(container.querySelector("pre")?.innerText).toContain("$ git status");
  expect(container.innerText).toMatch(/exit 0/);
  expect(container.innerText).toContain("clean");
  report([
    {
      ...tool,
      id: "two",
      title: "Edit file",
      kind: "edit",
      report: {
        kind: "edit",
        files: [{ path: "docs/note.md", before: "old", after: "new" }],
      },
    },
  ]);
  await button("Edited file · note.md").click();
  await expect.element(page.getByText("docs/note.md")).toBeVisible();
  report([
    {
      ...tool,
      id: "three",
      report: {
        kind: "mcp",
        server: "docs",
        name: "lookup",
        progress: "Indexing",
      },
    },
  ]);
  await button("Lookup").click();
  await expect.element(page.getByText("Indexing")).toBeVisible();
  expect(container.innerText).not.toMatch(
    /Run command|Ran command|Show details|undefined/
  );
  expect(container.querySelector("a")).toBeNull();
});

it("distinguishes waiting for a subagent from sleeping and looking up tools", async () => {
  const wait: AcpTool = {
    id: "wait",
    title: "Tool",
    kind: "other",
    status: "in_progress",
    report: { kind: "agents", action: "wait", count: 1 },
  };
  const { report } = setup([wait]);
  await button("Waiting for agents").click();
  await expect
    .element(page.getByText("1 agent", { exact: true }))
    .toBeVisible();
  report([{ ...wait, status: "completed" }]);
  await expect.element(button("Finished waiting")).toBeVisible();
  report([
    { ...wait, id: "sleep", report: { kind: "wait", durationMs: 1500 } },
  ]);
  await button("Waiting").click();
  await expect.element(page.getByText("1.5 s")).toBeVisible();
  report([
    {
      ...wait,
      id: "tools",
      status: "completed",
      report: { kind: "tools", query: "select:TodoWrite" },
    },
  ]);
  await button("Searched tools").click();
  await expect.element(page.getByText("select:TodoWrite")).toBeVisible();
});
