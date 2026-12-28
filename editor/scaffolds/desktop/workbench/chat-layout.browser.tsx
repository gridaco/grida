import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {
  AcpBridge,
  AcpHandoff,
  AcpIndex,
  AcpView,
  ChatDestination,
  ChatNavigation,
} from "@/lib/agent-chat/acp-contract";
import { AcpChatPane } from "./acp-chat-pane";
import { EmptyChatAgent } from "./empty-chat-agent";
import { ChatAgents, type ChatAgent, names } from "./chat-agents";
import { useDetachedAgents, useWorkspaceAgents } from "./use-workspace-agents";
import { AgentPane, GridaAgentPane, type AgentPaneProps } from "./agent-pane";
import { WorkspaceChatHost } from "./workspace-chat-host";
import {
  DESKTOP_BRIDGE_PROTOCOL,
  type DesktopNativeChat,
} from "@grida/desktop-bridge";
import { ChatWindowFrame } from "./chat-window";
import { NativeChatWindowTitle } from "./native-chat-controls";
import "@/app/editor.css";

vi.mock("@/app/(library)/library/attachment", () => ({
  readLibraryAttachment: async () => null,
}));
vi.mock("../shared/agent-library-attachment-picker", () => ({
  AgentLibraryAttachmentPicker: () => null,
}));

let root: Root;
afterEach(() => {
  root.unmount();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const button = (name: string) =>
  page.getByRole("button", { name, exact: true });
const input = page.getByRole("textbox", { name: "Message", exact: true });

function bounds(el: Element) {
  const { x, y, width, height } = el.getBoundingClientRect();
  return [x, y, width, height];
}

function projectBridge() {
  const workspace = {
    id: crypto.randomUUID(),
    name: "Project",
    root: "/project",
    opened_at: 0,
    pinned: false,
  };
  const native: DesktopNativeChat = {
    status: async () => "native-ready",
    takeNotificationFocus: async () => null,
    inputReceipt: vi.fn<NonNullable<DesktopNativeChat["inputReceipt"]>>(),
    list: async () => ({
      sessionIds: [],
      titles: [],
      readStates: [],
      runningSessionIds: [],
      inputNeededSessionIds: [],
      lastActivity: [],
      nextCursor: null,
    }),
    selection: async (target) => ({
      target,
      revision: 0,
      available: true,
      selection: { profileId: null, modelId: "test-model", effort: "medium" },
    }),
    create: vi.fn<NonNullable<DesktopNativeChat["create"]>>(),
    createFromDraft: vi.fn<NonNullable<DesktopNativeChat["createFromDraft"]>>(),
    openDraftWindow: vi.fn<NonNullable<DesktopNativeChat["openDraftWindow"]>>(),
    updateSelection: vi.fn<NonNullable<DesktopNativeChat["updateSelection"]>>(),
    load: vi.fn<NonNullable<DesktopNativeChat["load"]>>(),
    detach: vi.fn<NonNullable<DesktopNativeChat["detach"]>>(),
    submit: vi.fn<NonNullable<DesktopNativeChat["submit"]>>(),
    submitInRegime: vi.fn<NonNullable<DesktopNativeChat["submitInRegime"]>>(),
    observe: vi.fn<NonNullable<DesktopNativeChat["observe"]>>(),
    transcript: vi.fn<NonNullable<DesktopNativeChat["transcript"]>>(),
    control: vi.fn<NonNullable<DesktopNativeChat["control"]>>(),
    subscribe: async () => "observation",
    unsubscribe: async () => {},
  };
  return { workspace, native };
}

const heading = page.getByRole("heading", { level: 2 });
const quickPicker = heading.getByRole("button", {
  name: "Change default agent",
});
const agentOption = (agent: ChatAgent) =>
  page.getByRole("menuitemradio", { name: names[agent], exact: true });

async function expectProjectIdentity(name: string) {
  await expect.element(heading).toHaveTextContent(name);
  await expect.element(input).toBeVisible();
  for (const label of ["Choose agent", "Change agent"]) {
    await expect.element(button(label)).not.toBeInTheDocument();
  }
}

function preferences(initial: ChatAgent, missing: ChatAgent[] = []) {
  let agent = initial;
  const listeners = new Set<() => void>();
  const set = vi.fn<(next: ChatAgent) => Promise<void>>(async (next) => {
    agent = next;
    listeners.forEach((notify) => notify());
  });
  vi.stubGlobal("gridaAgentPreferences", {
    set,
    get: async () => ({
      agent,
      agents: (Object.keys(names) as ChatAgent[]).map((agent) => ({
        agent,
        available: !missing.includes(agent),
      })),
    }),
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open: async () => {},
  });
  return set;
}

// See test/desktop-agent-chat-agent-choice.md.
it("shows only installed choices and keeps the previous check on a failed save", async () => {
  const prefer = preferences("grida", ["codex"]);
  prefer.mockRejectedValueOnce(new Error("Unavailable"));
  const retry = vi.fn<() => void>();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  root.render(<EmptyChatAgent agent="grida" onReselect={retry} />);
  await quickPicker.click();
  await expect
    .element(page.getByRole("menuitemradio", { name: /Codex/ }))
    .not.toBeInTheDocument();
  await agentOption("claude").click();
  await expect.element(quickPicker).toBeEnabled();
  await quickPicker.click();
  await expect.element(agentOption("grida")).toBeChecked();
  await agentOption("grida").click();
  expect(prefer).toHaveBeenCalledExactlyOnceWith("claude");
  expect(retry).not.toHaveBeenCalled();
});

it.each(["grida", "claude"] as const)(
  "keeps the %s identity static with only Grida available and restores the picker on return",
  async (agent) => {
    const missing: ChatAgent[] = ["codex"];
    const prefer = preferences(agent, missing);
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    root.render(
      <EmptyChatAgent agent={agent} onReselect={vi.fn<() => void>()} />
    );
    await expect.element(quickPicker).toBeEnabled();

    missing.push("claude");
    window.dispatchEvent(new Event("focus"));
    await expect.element(quickPicker).not.toBeInTheDocument();
    await expect.element(heading).toHaveTextContent(names[agent]);
    expect(
      heading.element().querySelector("svg.lucide-chevron-down")
    ).toBeNull();

    missing.pop();
    document.dispatchEvent(new Event("visibilitychange"));
    await quickPicker.click();
    await expect.element(agentOption(agent)).toBeChecked();
    expect(page.getByRole("menuitemradio").elements()).toHaveLength(2);
    expect(prefer).not.toHaveBeenCalled();
  }
);

async function renderProject(
  { workspace, native }: ReturnType<typeof projectBridge>,
  bridge: AcpBridge,
  width: number,
  mediaUrl?: (id: string, path: string) => string
) {
  vi.stubGlobal("grida", {
    protocol: DESKTOP_BRIDGE_PROTOCOL,
    caps: { native: {} },
    window: {},
    nativeChat: native,
    workspaces: { list: async () => [workspace], media_url: mediaUrl },
  });
  const props: AgentPaneProps = {
    workspace,
    initialSession: null,
    allowChatWindow: true,
    sideChatPlacement: { present() {}, withdraw() {} },
  };
  function Project() {
    const { host } = useWorkspaceAgents(props, bridge);
    if (!host) return null;
    return (
      <ChatAgents value={host}>
        {host.index.grida ? (
          <GridaAgentPane {...props} nativeOnly />
        ) : (
          <AcpChatPane bridge={bridge} />
        )}
      </ChatAgents>
    );
  }
  await page.viewport(920, 800);
  const container = document.createElement("div");
  container.style.cssText =
    "height:640px;--chat-content-end-inset:20px;width:" + width + "px";
  document.body.append(container);
  root = createRoot(container);
  root.render(
    <WorkspaceChatHost value={{ Pane: Project, placement: native }}>
      <AgentPane {...props} />
    </WorkspaceChatHost>
  );
  return container;
}

function codexProject(initial: "grida" | "codex") {
  const project = projectBridge();
  preferences("codex");
  const draft: AcpView = {
    workspace: project.workspace.name,
    agent: "codex",
    chatId: "new",
    agents: [{ agent: "codex", available: true }],
    chats: [],
    draft: "",
    messages: [],
    status: "idle",
    permissions: [],
  };
  const opening = Promise.withResolvers<AcpIndex>();
  const handoff = vi.fn<(target: AcpHandoff) => Promise<AcpIndex>>(
    () => opening.promise
  );
  const bridge: AcpBridge = {
    window: {
      role: "workspace",
      index: async () => ({ ...draft, grida: initial === "grida" }),
      handoff,
      popOut: async () => {},
      getWindowState: async () => ({ poppedOut: false, canReturn: false }),
      onWindowStateChange: () => () => {},
    },
    subscribe: () => () => {},
    read: async () => draft,
    dispatch: async () => {},
  };
  return { project, draft, bridge, opening, handoff };
}

it("hands project image links to the workspace without loading a preview", async () => {
  const { project, draft, bridge } = codexProject("codex");
  const dispatch = vi.fn<AcpBridge["dispatch"]>(async () => {});
  const media = vi.fn<() => string>();
  draft.messages = [
    {
      id: "reply",
      role: "assistant",
      tools: [],
      text: "[Open **the poster**](file:///project/exports/My%20poster.png)",
    },
  ];
  await renderProject(project, { ...bridge, dispatch }, 360, media);
  const link = page.getByRole("link", { name: "Open the poster" });
  await expect.element(link).toBeVisible();
  await link.click();
  expect(dispatch).toHaveBeenCalledWith({
    type: "openFile",
    chatId: draft.chatId,
    path: "/exports/My poster.png",
  });
  expect(page.getByRole("dialog").query()).toBeNull();
  expect(media).not.toHaveBeenCalled();
});

it("resolves local agent reply images through the Videos workspace", async () => {
  const { project, draft, bridge } = codexProject("codex");
  draft.film = { projectId: "video", channel: "test" };
  draft.messages = [
    {
      id: "reply",
      role: "assistant",
      tools: [],
      text: "[Inspect](./exports/sample.gif) · [Unavailable](../outside.gif)\n\n![Preview](./exports/sample.gif)\n\n![Outside](../outside.gif)",
    },
  ];
  const media = vi.fn<(id: string, path: string) => string>(
    () =>
      "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="
  );
  await renderProject(project, bridge, 360, media);
  await expect
    .element(page.getByRole("img", { name: "Preview" }))
    .toBeVisible();
  await expect
    .element(page.getByText("Image unavailable: Outside"))
    .toBeVisible();
  expect(media).toHaveBeenCalledWith(
    project.workspace.id,
    "exports/sample.gif"
  );
  expect(page.getByRole("link", { name: "Unavailable" }).query()).toBeNull();
  const link = page.getByRole("link", { name: "Inspect" });
  await expect.element(link).toBeVisible();
  expect(page.getByRole("img", { name: "sample.gif" }).query()).toBeNull();
  link.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("dialog", { name: "Preview sample.gif" }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(link).toHaveFocus();
});

it("reopens retained images from later links in Videos without reading an outside file", async () => {
  const { project, draft, bridge } = codexProject("codex");
  draft.film = { projectId: "video", channel: "test" };
  const path = "/Users/test/.codex/generated_images/session/exec-frog.png";
  const digest = "a".repeat(64);
  const pathDigest =
    "e2c5be8e1522cb4f04aab6fe290cd4567f7854399f8877d716a417aa4687d3de";
  const readImage = vi.fn<NonNullable<AcpBridge["readImage"]>>(async () =>
    Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
      ),
      (c) => c.charCodeAt(0)
    )
  );
  draft.messages = [
    {
      id: "one",
      role: "assistant",
      tools: [],
      text: "Done",
      timeline: [
        {
          at: 0,
          item: {
            kind: "image",
            id: "result",
            digest,
            pathDigest,
            mime: "image/png",
            source: "generated",
            status: "ready",
          },
        },
      ],
    },
    { id: "two", role: "user", tools: [], text: "Is that saved?" },
    {
      id: "three",
      role: "assistant",
      tools: [],
      text: `[Open the generated image](${path})\n\n![Frog](file://${path})\n\n![Unrelated](/elsewhere/exec-frog.png)`,
    },
  ];
  const media = vi.fn<() => string>();
  await renderProject(project, { ...bridge, readImage }, 360, media);
  const linked = page.getByRole("link", { name: "Open the generated image" });
  await expect.element(linked).toBeVisible();
  expect(page.getByRole("img", { name: "exec-frog.png" }).query()).toBeNull();
  await expect
    .element(page.getByRole("img", { name: "Frog", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByText("Image unavailable: Unrelated"))
    .toBeVisible();
  const reads = readImage.mock.calls.length;
  await linked.click();
  await expect
    .element(page.getByRole("dialog", { name: "Preview exec-frog.png" }))
    .toBeVisible();
  await expect
    .element(
      page.getByRole("dialog").getByRole("img", { name: "exec-frog.png" })
    )
    .toBeVisible();
  expect(readImage.mock.calls).toHaveLength(reads + 1);
  await userEvent.keyboard("{Escape}");
  expect(media).not.toHaveBeenCalled();
  expect(readImage).toHaveBeenCalledWith(draft.chatId, digest);
  expect(readImage.mock.calls.every((args) => args[1] === digest)).toBe(true);
});

it("shows the saved default as the first agent in a new workspace", async () => {
  const { project, draft, bridge, opening, handoff } = codexProject("grida");
  await renderProject(project, bridge, 360);
  await vi.waitFor(() =>
    expect(handoff).toHaveBeenCalledExactlyOnceWith({
      type: "draft",
      agent: "codex",
    })
  );
  await expect
    .element(page.getByRole("status", { name: "Loading composer" }))
    .toBeVisible();
  expect(heading.query()).toBeNull();
  expect(input.query()).toBeNull();
  opening.resolve({ ...draft, grida: false });
  await expectProjectIdentity("Codex");
});

it.each([320, 860])(
  "keeps the workspace chat layout steady across agents at %ipx",
  async (width) => {
    const { workspace, native } = projectBridge();
    const prefer = preferences("grida");
    let grida = true;
    let view: AcpView = {
      workspace: workspace.name,
      chatId: "new",
      agent: "claude",
      agents: [
        { agent: "claude", available: true },
        { agent: "codex", available: true },
      ],
      chats: [],
      draft: "",
      messages: [],
      status: "idle",
      permissions: [],
    };
    const connected = Promise.withResolvers<AcpView>();
    const selection = Promise.withResolvers<void>();
    const index = () => ({
      grida,
      agent: view.agent,
      agents: view.agents,
      chatId: view.chatId,
      chats: view.chats,
    });
    let update!: (v: AcpView) => void;
    const bridge: AcpBridge = {
      window: {
        role: "workspace",
        index: async () => index(),
        handoff: async (target) => {
          grida = target.type === "grida";
          if (target.type === "draft") view = { ...view, agent: target.agent };
          return index();
        },
        popOut: vi.fn<(id: string) => Promise<void>>(),
        getWindowState: async () => ({ poppedOut: false, canReturn: false }),
        onWindowStateChange: () => () => {},
      },
      subscribe: (listener) => {
        update = listener;
        return () => {};
      },
      read: () => connected.promise,
      pickFiles: async () => [],
      dispatch: async (action) => {
        if (action.type === "select") {
          await selection.promise;
          view = { ...view, agent: action.agent };
          update(view);
        }
      },
    };
    const container = await renderProject({ workspace, native }, bridge, width);
    const popOut = button("Pop out chat");
    function frame() {
      return {
        list: bounds(button("Open chat list").element()),
        popOut: bounds(popOut.element()),
        heading: bounds(heading.element()),
      };
    }
    async function geometry(name: string) {
      await expectProjectIdentity(name);
      await expect.element(popOut).toBeEnabled();
      await expect.element(button("Send")).toBeVisible();
      expect(container.scrollWidth).toBe(container.clientWidth);
      return {
        ...frame(),
        input: bounds(input.element()),
        send: bounds(button("Send").element()),
      };
    }
    const baseline = await geometry("Grida");
    await quickPicker.click();
    await expect.element(agentOption("grida")).toBeChecked();
    const menu = page.getByRole("menu", { name: "Default agent" });
    expect(menu.element().textContent).toBe(Object.values(names).join(""));
    expect(menu.element().querySelectorAll("svg.lucide-check")).toHaveLength(1);
    const row = agentOption("grida").element();
    const check = row.querySelector("svg.lucide-check")!;
    expect(
      row.getBoundingClientRect().right - check.getBoundingClientRect().right
    ).toBeLessThan(14);
    await userEvent.keyboard("{Escape}");
    await expect.element(quickPicker).toHaveFocus();
    expect(prefer).not.toHaveBeenCalled();
    for (const agent of ["claude", "codex", "grida"] as const) {
      const name = names[agent];
      if (width === 320) {
        await quickPicker.click();
        await agentOption(agent).click();
        expect(prefer).toHaveBeenLastCalledWith(agent);
      } else {
        await prefer(agent);
      }
      if (name === "Claude") {
        await expect
          .element(page.getByRole("status", { name: "Loading composer" }))
          .toBeVisible();
        await expect.element(popOut).toBeDisabled();
        expect(baseline).toMatchObject(frame());
        connected.resolve(view);
      } else if (name === "Codex") {
        await expect.element(popOut).toBeDisabled();
        expect(baseline).toMatchObject(frame());
        selection.resolve();
      }
      expect(await geometry(name)).toEqual(baseline);
      if (name === "Claude") {
        // Account data and model labels often arrive well after the draft.
        view = {
          ...view,
          usage: { used: 500, size: 1000 },
          mode: {
            selected: "default",
            options: [{ id: "default", name: "Ask" }],
          },
          models: {
            selected: "model",
            options: [
              { id: "model", name: "A long model name that needs truncation" },
            ],
          },
          effort: {
            selected: "high",
            options: [
              { id: "low", name: "Low" },
              { id: "high", name: "High" },
            ],
          },
        };
        update(view);
        await expect
          .element(page.getByRole("combobox", { name: "Model connection" }))
          .toHaveAttribute(
            "aria-description",
            expect.stringContaining("A long model name")
          );
        await expect.element(button("Add to message")).toBeVisible();
        expect(await geometry(name)).toEqual(baseline);
      }
    }
    expect(prefer).toHaveBeenCalledTimes(3);
    expect(native.submit).not.toHaveBeenCalled();
    expect(native.createFromDraft).not.toHaveBeenCalled();
  }
);

it.each(["reopen", "reselect"])(
  "leaves a popup preference change to the returning window (%s)",
  async (action) => {
    const { workspace } = projectBridge();
    const prefer = preferences("claude");
    const draft: AcpView = {
      workspace: workspace.name,
      chatId: "local",
      agent: "claude",
      agents: [{ agent: "claude", available: true }],
      chats: [],
      messages: [],
      status: "idle",
      draft: "",
      permissions: [],
    };
    let choose!: (target: ChatDestination) => void;
    const handoff = vi.fn<(target: AcpHandoff) => Promise<AcpIndex>>(
      async () => ({ ...draft, grida: true })
    );
    const bridge: AcpBridge = {
      window: {
        role: "workspace",
        index: async () => ({ ...draft, grida: false }),
        handoff,
        onChoose(listener) {
          choose = listener;
          return () => {};
        },
        popOut: async () => {},
        getWindowState: async () => ({ poppedOut: false, canReturn: false }),
        onWindowStateChange: () => () => {},
      },
      subscribe: () => () => {},
      read: async () => draft,
      dispatch: async () => {},
    };
    function Workspace({ visible }: { visible: boolean }) {
      const { host } = useWorkspaceAgents(
        {
          workspace,
          initialSession: null,
          showMainChat: visible,
          sideChatPlacement: { present() {}, withdraw() {} },
        },
        bridge
      );
      return host ? (
        <ChatAgents value={host}>
          <span>
            {host.detach
              ? "Restore " + host.detach.agent
              : "Preferred " + host.preferred}
          </span>
          {visible && !host.index.grida && <AcpChatPane bridge={bridge} />}
        </ChatAgents>
      ) : null;
    }
    const container = document.createElement("div");
    container.style.cssText = "width:360px;height:640px";
    document.body.append(container);
    root = createRoot(container);
    root.render(<Workspace visible={false} />);
    await expect.element(page.getByText("Preferred claude")).toBeVisible();
    prefer("grida");
    await expect.element(page.getByText("Preferred grida")).toBeVisible();
    // Main first publishes the popup return, then the destination.
    root.render(<Workspace visible />);
    await expectProjectIdentity("Claude");
    expect(handoff).not.toHaveBeenCalled();
    if (action === "reopen") {
      choose({ agent: "grida", id: null, from: "local" });
      await expect.element(page.getByText("Restore grida")).toBeVisible();
    } else {
      await quickPicker.click();
      await expect.element(agentOption("grida")).toBeChecked();
      await agentOption("grida").click();
      await expect.poll(() => handoff.mock.calls.length).toBe(1);
      expect(prefer).toHaveBeenCalledTimes(1);
    }
    expect(handoff).toHaveBeenCalledExactlyOnceWith({
      type: "grida",
      chatId: "local",
    });
  }
);

it("routes notification clicks once through chat selection, including during initial load", async () => {
  const { workspace } = projectBridge();
  preferences("grida");
  let changed!: () => void;
  let index: AcpIndex = {
    grida: true,
    agent: "codex",
    chatId: "first",
    agents: [],
    chats: [],
    focus: { token: "initial", agent: "claude", id: "second", detached: false },
  };
  const dispatch = vi.fn<AcpBridge["dispatch"]>().mockResolvedValue(undefined);
  const handoff = vi.fn<(target: AcpHandoff) => Promise<AcpIndex>>(
    async (target) => {
      index = {
        ...index,
        focus: undefined,
        grida: target.type === "grida",
        agent: "claude",
        chatId: target.type === "open" ? target.id : index.chatId,
      };
      return index;
    }
  );
  const bridge: AcpBridge = {
    window: {
      role: "workspace",
      index: async () => index,
      handoff,
      onIndexChange(listener) {
        changed = listener;
        return () => {};
      },
      popOut: async () => {},
      getWindowState: async () => ({ poppedOut: false, canReturn: false }),
      onWindowStateChange: () => () => {},
    },
    dispatch,
    pickFiles: async () => [],
    read: async () => {
      throw Error("History only");
    },
    subscribe: () => () => {},
  };
  function Workspace() {
    const { host, session } = useWorkspaceAgents(
      {
        workspace,
        initialSession: null,
        sideChatPlacement: { present() {}, withdraw() {} },
      },
      bridge
    );
    return (
      host && (
        <div>
          {host.index.grida ? "Grida " + session : "Local " + host.index.chatId}
          {host.detach && " popped out"}
        </div>
      )
    );
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(<Workspace />);
  await expect
    .element(page.getByText("Local second", { exact: true }))
    .toBeVisible();
  expect(handoff).toHaveBeenCalledExactlyOnceWith({
    type: "open",
    id: "second",
  });
  index = {
    ...index,
    focus: { token: "local", agent: "codex", id: "first", detached: false },
  };
  changed();
  await vi.waitFor(() =>
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "open",
      id: "first",
    })
  );
  changed();
  index = {
    ...index,
    chatId: "first",
    focus: { token: "native", agent: "grida", id: "saved", detached: true },
  };
  changed();
  await expect.element(page.getByText("Grida saved popped out")).toBeVisible();
  expect(handoff).toHaveBeenLastCalledWith({ type: "grida", chatId: "first" });
  expect(dispatch).toHaveBeenCalledOnce();
});

it("updates local activity in an open Grida pop-out without attaching to the running chat", async () => {
  const { workspace, native } = projectBridge();
  vi.stubGlobal("grida", {
    protocol: DESKTOP_BRIDGE_PROTOCOL,
    caps: { native: {} },
    window: {},
    nativeChat: native,
    workspaces: { list: async () => [workspace] },
  });
  preferences("grida");
  const row = { id: "local", agent: "codex", title: "Review files" } as const;
  const initial: AcpIndex = {
    grida: true,
    agent: "codex",
    agents: [],
    chatId: row.id,
    chats: [{ ...row, running: true }],
  };
  let changed!: () => void;
  const index = vi.fn<ChatNavigation["index"]>().mockResolvedValue(initial);
  const choose = vi.fn<ChatNavigation["choose"]>();
  const navigation: ChatNavigation = {
    index,
    listGrida: async () => [],
    onIndexChange(listener) {
      changed = listener;
      return () => {};
    },
    choose,
  };
  function Detached() {
    const host = useDetachedAgents(navigation);
    return (
      host && (
        <ChatAgents value={host}>
          <GridaAgentPane
            workspace={workspace}
            nativeOnly
            persistenceScope="chat-window"
            initialSession={null}
            sideChatPlacement={{ present() {}, withdraw() {} }}
          />
        </ChatAgents>
      )
    );
  }
  const container = document.createElement("div");
  container.style.cssText = "width:360px;height:640px";
  document.body.append(container);
  root = createRoot(container);
  root.render(<Detached />);
  await expectProjectIdentity("Grida");
  await button("Open chat list").click();
  const chat = page.getByRole("option", { name: row.title });
  await expect
    .element(chat.getByRole("status", { name: "Running" }))
    .toBeVisible();
  const pending = Promise.withResolvers<AcpIndex>();
  index.mockReturnValueOnce(pending.promise);
  changed();
  index.mockResolvedValue({
    ...initial,
    chats: [{ ...row, running: true, inputNeeded: true }],
  });
  changed();
  await expect.element(chat.getByText("Input needed")).toBeVisible();
  index.mockResolvedValue({ ...initial, chats: [{ ...row, unread: true }] });
  changed();
  await expect.element(chat.getByRole("img", { name: "Unread" })).toBeVisible();
  pending.resolve(initial);
  await pending.promise;
  await expect
    .element(chat.getByRole("status", { name: "Running" }))
    .not.toBeInTheDocument();
  await expect.element(chat.getByText("Input needed")).not.toBeInTheDocument();
  expect(choose).not.toHaveBeenCalled();
  expect(native.submit).not.toHaveBeenCalled();
});

it.each(["empty", "edited", "starting", "picker", "reselect"])(
  "opens detached new chats with the preferred agent (Grida draft %s)",
  async (draft) => {
    const { workspace, native } = projectBridge();
    vi.stubGlobal("grida", {
      protocol: DESKTOP_BRIDGE_PROTOCOL,
      caps: { native: {} },
      window: {},
      nativeChat: native,
      workspaces: { list: async () => [workspace] },
    });
    const prefer = preferences(
      draft === "empty" || draft === "starting" ? "claude" : "grida"
    );
    const choose = vi.fn<ChatNavigation["choose"]>(async () => {});
    const navigation: ChatNavigation = {
      index: async () => ({
        grida: true,
        gridaStarting: draft === "starting",
        agent: "codex",
        agents: [{ agent: "claude", available: true }],
        chatId: "local",
        chats: [],
      }),
      listGrida: async () => [],
      choose,
    };
    function Detached() {
      const host = useDetachedAgents(navigation);
      return (
        <ChatAgents value={host}>
          <GridaAgentPane
            workspace={workspace}
            nativeOnly
            persistenceScope="chat-window"
            initialSession={null}
            sideChatPlacement={{ present() {}, withdraw() {} }}
          />
        </ChatAgents>
      );
    }
    const container = document.createElement("div");
    container.style.cssText = "width:360px;height:640px";
    document.body.append(container);
    root = createRoot(container);
    root.render(<Detached />);
    if (draft === "picker") {
      await expectProjectIdentity("Grida");
      await quickPicker.click();
      await agentOption("claude").click();
      expect(prefer).toHaveBeenCalledExactlyOnceWith("claude");
    }
    if (draft === "edited" || draft === "reselect") {
      await expectProjectIdentity("Grida");
      await input.fill("Keep this with Grida");
      await quickPicker.click();
      await agentOption("claude").click();
      await expect.element(input).toHaveTextContent("Keep this with Grida");
      expect(choose).not.toHaveBeenCalled();
      if (draft === "reselect") {
        await input.fill("");
        await quickPicker.click();
        await expect.element(agentOption("claude")).toBeChecked();
        expect(choose).not.toHaveBeenCalled();
        await agentOption("claude").click();
        expect(prefer).toHaveBeenCalledExactlyOnceWith("claude");
      } else {
        await button("Open chat list").click();
        const list = page.getByRole("dialog", { name: "Chat list" });
        await list.getByRole("button", { name: "New chat" }).click();
      }
    }
    await expect
      .poll(() => choose.mock.calls)
      .toEqual([[{ agent: "claude", id: null }]]);
    expect(native.submit).not.toHaveBeenCalled();
  }
);

it("places the project name and Return button identically in either pop-out", async () => {
  const { workspace, native } = projectBridge();
  const agents: AcpView["agents"] = [
    { agent: "codex", available: true },
    { agent: "claude", available: true },
  ];
  const host = {
    index: {
      agent: "codex" as const,
      agents,
      grida: true,
      chatId: "new",
      chats: [],
    },
    changing: false,
    others: [],
    refresh: () => {},
    open: () => {},
  };
  const nativeReturn = vi.fn<() => Promise<void>>(async () => {});
  const localReturn = vi.fn<() => Promise<void>>(async () => {});
  vi.stubGlobal("grida", {
    protocol: DESKTOP_BRIDGE_PROTOCOL,
    app: { platform: /Mac/.test(navigator.platform) ? "darwin" : "linux" },
    window: {},
    caps: { native: {} },
    workspaces: { list: async () => [workspace] },
    nativeChat: {
      ...native,
      returnToMainWindow: nativeReturn,
      getWindowState: async () => ({ poppedOut: true, canReturn: true }),
      onWindowStateChange: () => () => {},
    },
  });
  const container = document.createElement("div");
  container.style.cssText = "width:360px;height:640px";
  document.body.append(container);
  root = createRoot(container);
  root.render(
    <ChatWindowFrame testId="native-chat-window">
      <NativeChatWindowTitle workspace="Project" />
      <ChatAgents value={host}>
        <GridaAgentPane
          workspace={workspace}
          nativeOnly
          persistenceScope="chat-window"
          initialSession={null}
          className="min-h-0 flex-1"
          sideChatPlacement={{ present() {}, withdraw() {} }}
        />
      </ChatAgents>
    </ChatWindowFrame>
  );
  const back = button("Return to main window");
  const title = page.getByRole("heading", { name: "Project", exact: true });
  const geometry = () =>
    [back, title, heading, input, button("Send")].map((locator) =>
      bounds(locator.element())
    );
  await expectProjectIdentity("Grida");
  await expect.element(back).toBeEnabled();
  const baseline = geometry();
  await back.click();
  await expect.poll(() => nativeReturn.mock.calls.length).toBe(1);

  // The isolated local renderer has a dedicated chat bridge and no app API.
  vi.unstubAllGlobals();
  const bridge: AcpBridge = {
    window: { role: "chat", returnToMainWindow: localReturn },
    pickFiles: async () => [],
    subscribe: () => () => {},
    read: async () => ({
      workspace: "Project",
      chatId: "new",
      agent: "codex",
      agents,
      chats: [],
      draft: "",
      messages: [],
      status: "idle",
      permissions: [],
    }),
    dispatch: async () => {},
  };
  root.render(
    <ChatWindowFrame testId="local-chat-window">
      <ChatAgents value={{ ...host, index: { ...host.index, grida: false } }}>
        <AcpChatPane bridge={bridge} />
      </ChatAgents>
    </ChatWindowFrame>
  );
  await expect.element(page.getByTestId("local-chat-window")).toBeVisible();
  await expect.element(back).toBeEnabled();
  await expect.element(title).toBeVisible();
  await expectProjectIdentity("Codex");
  expect(geometry()).toEqual(baseline);
  await back.click();
  await expect.poll(() => localReturn.mock.calls.length).toBe(1);
});
