import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type {
  AcpBridge,
  AcpHandoff,
  AcpIndex,
  AcpView,
  ChatDestination,
  ChatNavigation,
} from "@/lib/agent-chat/acp-contract";
import { AcpChatPane } from "./acp-chat-pane";
import { ChatAgents, type ChatAgent, names } from "./chat-agents";
import { useDetachedAgents, useWorkspaceAgents } from "./use-workspace-agents";
import { GridaAgentPane, type AgentPaneProps } from "./agent-pane";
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

async function expectProjectIdentity(name: string) {
  await expect.element(heading).toHaveTextContent(name);
  await expect.element(input).toBeVisible();
  for (const label of ["Choose agent", "Change agent"]) {
    await expect.element(button(label)).not.toBeInTheDocument();
  }
}

function preferences(initial: ChatAgent) {
  let agent = initial;
  const listeners = new Set<() => void>();
  vi.stubGlobal("gridaAgentPreferences", {
    get: async () => ({
      agent,
      agents: Object.keys(names).map((agent) => ({ agent, available: true })),
    }),
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open: async () => {},
  });
  return (next: ChatAgent) => {
    agent = next;
    listeners.forEach((notify) => notify());
  };
}

// See test/desktop-agent-chat-agent-choice.md.
it.each([320, 860])(
  "keeps the workspace chat layout steady across agents at %ipx",
  async (width) => {
    const { workspace, native } = projectBridge();
    const prefer = preferences("grida");
    vi.stubGlobal("grida", {
      protocol: DESKTOP_BRIDGE_PROTOCOL,
      caps: { native: {} },
      window: {},
      nativeChat: native,
      workspaces: { list: async () => [workspace] },
    });
    const props: AgentPaneProps = {
      workspace,
      initialSession: null,
      allowChatWindow: true,
      sideChatPlacement: { present() {}, withdraw() {} },
    };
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
    root.render(<Project />);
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
    for (const agent of ["claude", "codex", "grida"] as const) {
      const name = names[agent];
      prefer(agent);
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
  }
);

it("leaves a popup preference change to the returning window and reopens it once", async () => {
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
  choose({ agent: "grida", id: null, from: "local" });
  await expect.element(page.getByText("Restore grida")).toBeVisible();
  expect(handoff).toHaveBeenCalledExactlyOnceWith({
    type: "grida",
    chatId: "local",
  });
});

it.each(["empty", "edited", "starting"])(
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
    const prefer = preferences(draft === "edited" ? "grida" : "claude");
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
    if (draft === "edited") {
      await expectProjectIdentity("Grida");
      await input.fill("Keep this with Grida");
      prefer("claude");
      await button("Open chat list").click();
      const list = page.getByRole("dialog", { name: "Chat list" });
      await expect.element(input).toHaveTextContent("Keep this with Grida");
      expect(choose).not.toHaveBeenCalled();
      await list.getByRole("button", { name: "New chat" }).click();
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
