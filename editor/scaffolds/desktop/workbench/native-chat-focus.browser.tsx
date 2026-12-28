import { act, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type { CDPSession } from "@playwright/test";
import { toast } from "sonner";
import { Toaster } from "@app/ui/components/sonner";
import { DESKTOP_BRIDGE_PROTOCOL } from "@grida/desktop-bridge";
import type {
  DesktopBridge,
  DesktopNativeChat,
  DesktopPersonalizationSettings,
  NativeChatCatalogEntry,
  NativeChatMessage,
  NativeChatPage,
  NativeChatProfileCatalog,
  NativeChatTurnCapabilities,
  NativeChatTurnRecord,
  NativeChatUpdate,
  NativeChatWindowState,
} from "@grida/desktop-bridge";
import {
  NativeAgentPane,
  NativeAgentPaneGate,
  NativeSideChatPane,
} from "./native-agent-pane";
import { AgentPane } from "./agent-pane";
import { inlineSubagentPlacement } from "./native-agent-activity";
import { NativeActivityFixtures } from "./native-agent-activity.fixtures";
import { PanelTabContent } from "./workbench-panel-content";
import {
  NativeChatController,
  type NativeChatEditorSurfaces,
} from "@/lib/agent-chat/native-chat-controller";
import type { Workspace } from "@/lib/desktop/bridge";
import { BrowserOpen } from "@/lib/desktop/browser-open-context";
import { TranscriptFind } from "@/lib/agent-chat/transcript-find";
import { turn_activity } from "@/lib/agent-chat/turn-activity";
import { TranscriptHighlights } from "./transcript-highlights";
import type { Browser } from "@/lib/desktop/browser";
import layout from "./native-chat-layout.module.css";
import "@/app/ui.css";

vi.mock("@/app/(library)/library/attachment", () => ({
  readLibraryAttachment: async () => null,
}));
vi.mock("../shared/agent-library-attachment-picker", () => ({
  AgentLibraryAttachmentPicker: () => null,
}));

const roots: Root[] = [];
const sides: NativeChatController[] = [];
afterEach(() => {
  act(() => toast.dismiss());
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const side of sides.splice(0)) side.disconnect();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function enableAutomaticSearch() {
  vi.stubGlobal("grida", {
    protocol: DESKTOP_BRIDGE_PROTOCOL,
    window: {},
    personalization: {
      get: async (): Promise<DesktopPersonalizationSettings> => ({
        suggestedPrompts: false,
        webSearch: "live",
        revision: 1,
      }),
      onChange: () => () => {},
    },
  });
}

async function setup(
  overrides: Partial<DesktopNativeChat> = {},
  {
    startEmpty = false,
    waitForHistory = !startEmpty,
    sideChat = false,
    workingDirectory,
    allowChatWindow,
    workspace,
    initialPersistenceScope,
    bindCapturedInput,
    surfaceHost,
    personalization,
    subagentPlacement,
    chatCatalog,
    openWeb,
  }: {
    startEmpty?: boolean;
    waitForHistory?: boolean;
    sideChat?: boolean;
    workingDirectory?: string;
    allowChatWindow?: boolean;
    workspace?: Workspace;
    initialPersistenceScope?: string;
    bindCapturedInput?: (controller: NativeChatController) => () => void;
    surfaceHost?: NativeChatEditorSurfaces;
    personalization?: Parameters<
      NativeChatController["connectPersonalization"]
    >[0];
    subagentPlacement?: ComponentProps<
      typeof NativeAgentPane
    >["subagentPlacement"];
    chatCatalog?: DesktopBridge["chatCatalog"];
    openWeb?: Browser.OpenHandler;
  } = {}
) {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  await page.viewport(860, 800);
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const running = new Set<string>();
  const inputNeeded = new Set<string>();
  const activityTimes = new Map<string, number>();
  const entries = new Map<string, NativeChatCatalogEntry>([
    [
      first,
      { sessionId: first, revision: 0, title: "First chat", archived: false },
    ],
    [
      second,
      { sessionId: second, revision: 0, title: "Second chat", archived: false },
    ],
  ]);
  const listing = (archived: boolean): NativeChatPage => ({
    sessionIds: [...entries.values()]
      .filter((entry) => entry.archived === archived)
      .map((entry) => entry.sessionId),
    titles: [...entries.values()].flatMap(({ sessionId, title }) =>
      title === null ? [] : [{ sessionId, title }]
    ),
    readStates: [...entries.values()].flatMap(({ sessionId, readState }) =>
      readState ? [{ sessionId, ...readState }] : []
    ),
    runningSessionIds: [...running].filter(
      (id) => entries.get(id)?.archived === archived
    ),
    inputNeededSessionIds: [...inputNeeded].filter(
      (id) => entries.get(id)?.archived === archived
    ),
    lastActivity: [...activityTimes].map(([sessionId, atMs]) => ({
      sessionId,
      atMs,
    })),
    nextCursor: null,
  });
  const catalog = listing(false);
  const list = vi.fn<DesktopNativeChat["list"]>(async () => listing(false));
  const organize = vi.fn<NonNullable<DesktopNativeChat["organize"]>>(
    async (sessionId, change) => {
      const saved = { sessionId, ...change, revision: change.revision + 1 };
      entries.set(sessionId, saved);
      return saved;
    }
  );
  const bridge: DesktopNativeChat = {
    status: async () => "native-ready",
    takeNotificationFocus: async () => null,
    inputReceipt: async () => {
      throw new Error("input_unavailable");
    },
    list,
    listArchived: async () => listing(true),
    catalogEntry: async (sessionId) => entries.get(sessionId)!,
    organize,
    selection: async (target) => ({
      target,
      revision: 0,
      available: true,
      selection: { profileId: null, modelId: "test-model", effort: "medium" },
    }),
    updateSelection: vi.fn<NonNullable<DesktopNativeChat["updateSelection"]>>(),
    createFromDraft: vi.fn<NonNullable<DesktopNativeChat["createFromDraft"]>>(),
    create: vi.fn<DesktopNativeChat["create"]>(),
    load: async (id) => ({ sessionId: id, attachmentId: id }),
    detach: async () => {},
    submit: vi.fn<DesktopNativeChat["submit"]>(),
    observe: async (id) => ({
      observationId: `observation-${id}`,
      snapshot: {
        sessionId: id,
        sessionRevision: 0,
        queuedInputs: 0,
        admissionPaused: false,
        current: null,
        latest: null,
      },
    }),
    transcript: async (id) => [
      {
        messageId: `message-${id}`,
        role: "user",
        text: id === first ? "First saved request" : "Second saved request",
      },
    ],
    control: vi.fn<DesktopNativeChat["control"]>(),
    subscribe: async () => "subscription",
    unsubscribe: async () => {},
    ...overrides,
  };
  if (workspace)
    vi.stubGlobal("grida", {
      protocol: DESKTOP_BRIDGE_PROTOCOL,
      caps: { native: {} },
      window: {},
      workspaces: { list: async () => [workspace] },
      nativeChat: bridge,
      personalization,
      chatCatalog,
    });
  const container = document.createElement("section");
  container.className = "flex h-[760px] w-[820px] flex-col bg-background";
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const side = sideChat
    ? new NativeChatController(bridge, undefined, undefined, undefined, false, {
        open: async () => ({ sessionId: first, attachmentId: first }),
        effort: "medium",
        profiles: null,
      })
    : undefined;
  if (side) {
    sides.push(side);
    side.connect(null);
    await side.opened();
  }
  const render = (
    initialSession: string | null,
    presented = true,
    persistenceScope?: string
  ) =>
    act(async () =>
      root.render(
        <BrowserOpen.Provider value={openWeb ?? null}>
          {side ? (
            <PanelTabContent
              active={presented}
              panel={{
                title: "Side chat",
                content: (
                  <NativeSideChatPane
                    presentation={{
                      id: first,
                      chat: side,
                      host: { bridge },
                      focus: 1,
                      close() {},
                    }}
                  />
                ),
              }}
            />
          ) : workspace ? (
            <AgentPane
              workspace={workspace}
              initialSession={initialSession}
              allowChatWindow={allowChatWindow}
              persistenceScope={persistenceScope}
              showMainChat={presented}
              bindCapturedInput={
                bindCapturedInput &&
                ((controller) => {
                  if (!(controller instanceof NativeChatController))
                    throw new Error("Expected the native chat fixture");
                  return bindCapturedInput(controller);
                })
              }
              surfaceHost={surfaceHost}
              sideChatPlacement={{ present() {}, withdraw() {} }}
            />
          ) : (
            <NativeAgentPane
              bridge={bridge}
              initialSession={initialSession}
              workingDirectory={workingDirectory}
              bindCapturedInput={bindCapturedInput}
              allowChatWindow={allowChatWindow}
              sideChatPlacement={{ present() {}, withdraw() {} }}
              subagentPlacement={subagentPlacement}
            />
          )}
          <Toaster />
        </BrowserOpen.Provider>
      )
    );
  await render(startEmpty ? null : first, true, initialPersistenceScope);
  if (waitForHistory)
    await expect
      .element(page.getByText("First saved request", { exact: true }))
      .toBeVisible();
  await expect
    .poll(() => container.querySelector('[contenteditable="true"]'), {
      timeout: 5000,
    })
    .not.toBeNull();
  const composer = container.querySelector<HTMLElement>(
    '[contenteditable="true"]'
  )!;
  return {
    root,
    composer,
    container,
    bridge,
    list,
    catalog,
    entries,
    activityTimes,
    organize,
    render,
    first,
    second,
    running,
    inputNeeded,
  };
}

async function click(name: string) {
  await act(async () =>
    page.getByRole("button", { name, exact: true }).click()
  );
}

it.each([true, false])(
  "shows the subagent viewer only when requested by the host (inline placement: %s)",
  async (inline) => {
    const fixture = await NativeActivityFixtures.create();
    try {
      const turnId = "parent-turn";
      const { composer, container } = await setup(
        {
          ...fixture.client,
          observe: async (sessionId) => ({
            ...fixture.parent,
            snapshot: { ...fixture.parent.snapshot, sessionId },
          }),
          transcriptPage: async () => ({
            view: 0,
            older: null,
            messages: [
              {
                messageId: "parent-input",
                role: "user",
                turnId,
                text: "First saved request",
              },
            ],
            turns: [
              {
                turnId,
                status: "succeeded",
                startedAtMs: 1000,
                settledAtMs: 2000,
              },
            ],
          }),
        },
        { subagentPlacement: inline ? inlineSubagentPlacement : undefined }
      );
      container.style.width = "430px";
      const surface = page.getByTestId("workspace-native-chat").element();
      const transcript = surface.querySelector(
        `.${layout.chatListSwipeViewport}`
      )!;
      await expect.poll(() => surface.scrollLeft).toBeGreaterThan(0);
      await act(async () => userEvent.fill(composer, "Unsent draft"));
      await act(async () =>
        page.getByRole("button", { name: /Worked for/ }).click()
      );
      const panel = page.getByRole("region", {
        name: "Subagents",
        exact: true,
      });
      const event = page.getByRole("button", {
        name: "Reviewer finished",
        exact: true,
      });

      if (!inline) {
        await expect
          .element(page.getByText("Reviewer finished", { exact: true }))
          .toBeVisible();
        await expect.element(event).not.toBeInTheDocument();
        await expect.element(panel).not.toBeInTheDocument();
        return;
      }

      const scrollLeft = surface.scrollLeft;
      await act(async () => event.click());
      await expect.element(panel).toBeVisible();
      const viewport = transcript.getBoundingClientRect();
      const overlay = panel.element().getBoundingClientRect();
      expect(surface.scrollLeft).toBe(scrollLeft);
      expect(overlay.left).toBeCloseTo(viewport.left);
      expect(overlay.right).toBeCloseTo(viewport.right);
      await expect
        .element(panel.getByText("The second approach preserves the contract."))
        .toBeVisible();
      await act(async () => userEvent.keyboard("{Escape}"));
      await expect.element(panel).not.toBeInTheDocument();
      await expect.element(event).toHaveFocus();
      expect(composer.textContent).toBe("Unsent draft");
    } finally {
      fixture.dispose();
    }
  }
);

it.each([
  { workbench: "workspace", initialPersistenceScope: undefined },
  { workbench: "video", initialPersistenceScope: "video" },
])(
  "opens the $workbench chat from the header while keeping its draft",
  async ({ initialPersistenceScope }) => {
    const pending = Promise.withResolvers<void>();
    const openWindow = vi
      .fn<NonNullable<DesktopNativeChat["openWindow"]>>()
      .mockReturnValue(pending.promise);
    const workspace = {
      id: crypto.randomUUID(),
      root: "/fixture/workspace",
      name: "Workspace",
      opened_at: 0,
      pinned: false,
    };
    const { first, composer } = await setup(
      { openWindow },
      { allowChatWindow: true, initialPersistenceScope, workspace }
    );
    const openButton = page.getByRole("button", {
      name: "Pop out chat",
    });
    await act(async () => userEvent.fill(composer, "Unsent draft"));
    await click("Pop out chat");
    expect(openWindow).toHaveBeenCalledExactlyOnceWith(first);
    await expect.element(openButton).toBeDisabled();
    await act(async () => pending.reject(new Error("window failed")));
    await expect
      .element(page.getByText("Couldn't pop out this chat."))
      .toBeVisible();
    await expect.element(openButton).toBeEnabled();
    openWindow.mockResolvedValueOnce();
    await click("Pop out chat");
    expect(openWindow.mock.calls).toEqual([[first], [first]]);
    expect(composer.textContent).toBe("Unsent draft");

    await selectChat(null);
    await expect.element(openButton).not.toBeInTheDocument();
  }
);

it("offers draft pop-out in the header and keeps the draft on failure", async () => {
  const openDraftWindow = vi.fn<
    NonNullable<DesktopNativeChat["openDraftWindow"]>
  >(async () => {
    throw new Error("native_chat_window_unavailable");
  });
  const { composer, bridge } = await setup(
    { openDraftWindow },
    {
      allowChatWindow: true,
      workspace: {
        id: crypto.randomUUID(),
        name: "Workspace",
        root: "/fixture",
        opened_at: 0,
        pinned: false,
      },
    }
  );
  await selectChat(null);
  await act(async () => userEvent.fill(composer, "Draft before pop-out"));
  await expect
    .element(page.getByRole("button", { name: "Chat options" }))
    .not.toBeInTheDocument();
  await click("Pop out chat");
  await expect.poll(() => openDraftWindow.mock.calls.length).toBe(1);
  expect(openDraftWindow.mock.calls[0]?.[1]).toEqual({
    document: expect.any(String),
    attachment: null,
  });
  expect(bridge.createFromDraft).not.toHaveBeenCalled();
  await expect
    .element(page.getByText("Couldn't pop out this chat."))
    .toBeVisible();
  expect(composer.textContent).toBe("Draft before pop-out");
});

it.each(["ready", "unconfigured", "starting"] as const)(
  "returns edits from a new chat’s popup while the model is %s",
  async (model) => {
    const startup = Promise.withResolvers<"native-ready">();
    const listeners = new Set<(state: NativeChatWindowState) => void>();
    const openDraftWindow = vi
      .fn<NonNullable<DesktopNativeChat["openDraftWindow"]>>()
      .mockResolvedValue(undefined);
    const draftWindowStatus = vi
      .fn<NonNullable<DesktopNativeChat["draftWindowStatus"]>>()
      .mockResolvedValue(undefined);
    const workspace = {
      id: crypto.randomUUID(),
      name: "Workspace",
      root: "/fixture",
      opened_at: 0,
      pinned: false,
    };
    const { composer, render, container, bridge } = await setup(
      {
        status: async () =>
          model === "ready"
            ? "native-ready"
            : model === "unconfigured"
              ? "native-provider-key-required"
              : startup.promise,
        profiles: async () => ({ active: null, choices: [], saved: [] }),
        selectProfile: vi.fn<NonNullable<DesktopNativeChat["selectProfile"]>>(),
        openDraftWindow,
        draftWindowStatus,
        getWindowState: async () => ({ poppedOut: false, canReturn: false }),
        onWindowStateChange: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      { allowChatWindow: true, workspace, startEmpty: model !== "ready" }
    );
    if (model === "ready") await selectChat(null);
    await act(async () => userEvent.fill(composer, "Before pop-out"));
    await click("Pop out chat");
    await expect.poll(() => openDraftWindow.mock.calls.length).toBe(1);
    const [id, checkpoint] = openDraftWindow.mock.calls[0];

    await render(null, false);
    const popup = document.createElement("section");
    document.body.append(popup);
    const popupRoot = createRoot(popup);
    roots.push(popupRoot);
    await act(async () =>
      popupRoot.render(
        <AgentPane
          workspace={workspace}
          initialSession={null}
          persistenceScope="draft-chat-window"
          windowDraft={{ id, checkpoint, applied: false }}
          sideChatPlacement={{ present() {}, withdraw() {} }}
        />
      )
    );
    await expect.poll(() => draftWindowStatus.mock.calls).toEqual([["ready"]]);
    const popupComposer = () =>
      popup.querySelector<HTMLElement>('[contenteditable="true"]');
    await expect
      .poll(() => popupComposer()?.textContent)
      .toBe("Before pop-out");
    // The draft can appear a frame before the pop-out takes focus. Exercise
    // the user's first keystrokes through the focused editor.
    await expect
      .poll(() => document.activeElement === popupComposer())
      .toBe(true);
    const modifier = /Mac/.test(navigator.platform) ? "Meta" : "Control";
    await act(async () =>
      userEvent.keyboard(`{${modifier}>}a{/${modifier}}Edited in pop-out`)
    );
    expect(popupComposer()?.textContent).toBe("Edited in pop-out");
    await act(async () => {
      for (const listener of listeners)
        listener({ poppedOut: false, canReturn: true, draftClosing: true });
    });
    await expect
      .poll(() => draftWindowStatus.mock.calls)
      .toEqual([["ready"], ["returned"]]);
    act(() => popupRoot.unmount());
    await render(null, true);
    await act(async () => {
      for (const listener of listeners)
        listener({
          poppedOut: false,
          canReturn: false,
          draftReturned: { id: crypto.randomUUID(), draftId: id },
        });
    });
    await expect
      .poll(
        () => container.querySelector('[contenteditable="true"]')?.textContent
      )
      .toBe("Edited in pop-out");
    expect(bridge.createFromDraft).not.toHaveBeenCalled();
    expect(bridge.submit).not.toHaveBeenCalled();
    expect(bridge.selectProfile).not.toHaveBeenCalled();
    if (model === "starting") {
      await act(async () => startup.resolve("native-ready"));
      await expect
        .poll(() => vi.mocked(bridge.list).mock.calls.length)
        .toBeGreaterThan(0);
      await expect
        .poll(
          () => container.querySelector('[contenteditable="true"]')?.textContent
        )
        .toBe("Edited in pop-out");
      await click("Pop out chat");
      await expect.poll(() => openDraftWindow.mock.calls[1]?.[0]).toBe(id);
    }
  }
);

it("keeps another chat's options open when the previous chat window opens", async () => {
  const pending = Promise.withResolvers<void>();
  const openWindow = vi
    .fn<NonNullable<DesktopNativeChat["openWindow"]>>()
    .mockReturnValue(pending.promise);
  const { first } = await setup({ openWindow }, { allowChatWindow: true });
  await click("Chat options");
  await act(async () =>
    page.getByRole("menuitem", { name: "Pop out chat" }).click()
  );
  expect(openWindow).toHaveBeenCalledExactlyOnceWith(first);
  await act(async () => userEvent.keyboard("{Escape}"));
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

  await selectChat("Second chat");
  await expect.element(page.getByText("Second saved request")).toBeVisible();
  await click("Chat options");

  await act(async () => pending.resolve());
  await expect
    .element(page.getByRole("menu", { name: "Chat options" }))
    .toHaveAttribute("data-state", "open");
});

it("opens an image link through Grida’s current workbench without a media reader", async () => {
  const open = vi.fn<NonNullable<NativeChatEditorSurfaces["open"]>>(
    async () => {}
  );
  await setup(
    {
      transcript: async () => [
        { messageId: "request", role: "user", text: "First saved request" },
        {
          messageId: "reply",
          role: "assistant",
          phase: "answer",
          text: "[Open the poster](./exports/My%20poster.png)",
        },
      ],
    },
    {
      workspace: {
        id: crypto.randomUUID(),
        root: "/project",
        name: "Project",
        opened_at: 0,
        pinned: false,
      },
      surfaceHost: {
        open,
        readEditorSurfaces: () => ({
          active: null,
          open: [],
          truncated: false,
        }),
        subscribeToEditorSurfaces: () => () => {},
      },
    }
  );
  const link = page.getByRole("link", { name: "Open the poster" });
  await act(async () => link.click());
  expect(open).toHaveBeenCalledExactlyOnceWith(
    "/exports/My poster.png",
    expect.any(Function)
  );
  expect(open.mock.calls[0][1]()).toBe(true);
  expect(page.getByRole("dialog").query()).toBeNull();
});

it("keeps selection and drafts separate between the Workbench and Chat window", async () => {
  const workspace = {
    id: crypto.randomUUID(),
    root: "/fixture/workspace",
    name: "Workspace",
    opened_at: 0,
    pinned: false,
  };
  const openWindow = vi.fn<NonNullable<DesktopNativeChat["openWindow"]>>();
  const f = await setup({ openWindow }, { workspace });
  const composer = () =>
    f.container.querySelector<HTMLElement>('[contenteditable="true"]')!;
  await act(async () => userEvent.fill(composer(), "Workbench unsent draft"));
  await f.render(f.first, true, "chat-window");
  await expect.poll(() => composer()?.textContent).toBe("");
  await act(async () => userEvent.fill(composer(), "Window unsent draft"));
  await f.render(f.first);
  await expect
    .poll(() => composer()?.textContent)
    .toBe("Workbench unsent draft");
  await f.render(f.first, true, "chat-window");
  await expect.poll(() => composer()?.textContent).toBe("Window unsent draft");
  await click("Chat options");
  await expect
    .element(page.getByRole("menuitem", { name: "Pop out chat" }))
    .not.toBeInTheDocument();
  await act(async () => userEvent.keyboard("{Escape}"));

  await f.render(f.second, true, "chat-window");
  await expect.element(page.getByText("Second saved request")).toBeVisible();
  await f.render(null);
  await expect.element(page.getByText("First saved request")).toBeVisible();
  await f.render(null, true, "chat-window");
  await expect.element(page.getByText("Second saved request")).toBeVisible();

  // Retained history can be visible before the composer module has mounted.
  await expect.poll(composer).not.toBeNull();
  const previousComposer = composer();
  await act(async () => f.root.render(null));
  expect(previousComposer.isConnected).toBe(false);
  await f.render(null);
  await expect.element(page.getByText("First saved request")).toBeVisible();
  await expect
    .poll(() => composer()?.textContent)
    .toBe("Workbench unsent draft");
});

it.each(["view only", "editor idle", "editor open"])(
  "removes the docked view and keeps only needed attachments (%s)",
  async (consumer) => {
    const workspace = {
      id: crypto.randomUUID(),
      root: "/fixture/workspace",
      name: "Workspace",
      opened_at: 0,
      pinned: false,
    };
    const detach = vi.fn<DesktopNativeChat["detach"]>(async () => {});
    let open = consumer === "editor open";
    let editorChanged = () => {};
    const f = await setup(
      { detach },
      {
        workspace,
        surfaceHost: consumer.startsWith("editor")
          ? {
              readEditorSurfaces: () => ({
                active: open ? "file:scene.svg" : null,
                open: open ? ["file:scene.svg"] : [],
                truncated: false,
              }),
              subscribeToEditorSurfaces: (listener) => {
                editorChanged = listener;
                return () => {};
              },
            }
          : undefined,
      }
    );
    await click("Open chat list");
    await act(async () =>
      page.getByRole("option", { name: "Second chat" }).click()
    );
    await expect.element(page.getByText("Second saved request")).toBeVisible();
    await expect.poll(() => detach.mock.calls).toEqual([[f.first]]);
    detach.mockClear();
    const composer = f.container.querySelector<HTMLElement>(
      '[contenteditable="true"]'
    )!;
    await act(async () => userEvent.fill(composer, "Unsent draft"));
    await f.render(f.first, false);
    expect(composer.isConnected).toBe(false);
    if (consumer === "editor open") {
      expect(detach).not.toHaveBeenCalled();
      await act(async () => {
        open = false;
        editorChanged();
      });
    }
    await expect.poll(() => detach.mock.calls).toEqual([[f.second]]);
    await f.render(f.first);
    await expect.element(page.getByText("Second saved request")).toBeVisible();
    await expect
      .poll(
        () => f.container.querySelector('[contenteditable="true"]')?.textContent
      )
      .toBe("Unsent draft");
  }
);

it("keeps personalization on the controller while an open editor needs it without a chat view", async () => {
  const workspace = {
    id: crypto.randomUUID(),
    root: "/fixture/workspace",
    name: "Workspace",
    opened_at: 0,
    pinned: false,
  };
  const preferences: DesktopPersonalizationSettings = {
    suggestedPrompts: false,
    webSearch: "live",
    revision: 1,
  };
  let receive = (_value: DesktopPersonalizationSettings) => {};
  let editorOpen = true;
  let editorChanged = () => {};
  const unsubscribe = vi.fn<() => void>();
  const bind = vi.fn<(controller: NativeChatController) => () => void>(
    () => () => {}
  );
  const f = await setup(
    {
      turnCapabilities: async () => ({
        status: "available",
        speeds: [],
        webSearch: true,
      }),
    },
    {
      workspace,
      bindCapturedInput: bind,
      surfaceHost: {
        readEditorSurfaces: () => ({
          active: editorOpen ? "file:scene.svg" : null,
          open: editorOpen ? ["file:scene.svg"] : [],
          truncated: false,
        }),
        subscribeToEditorSurfaces: (listener) => {
          editorChanged = listener;
          return () => {};
        },
      },
      personalization: {
        get: async () => preferences,
        onChange: (listener) => {
          receive = listener;
          return unsubscribe;
        },
      },
    }
  );
  const controller = bind.mock.calls[0]![0];
  await expect.poll(() => controller.read().webSearch).toBe(true);
  await f.render(f.first, false);
  expect(f.composer.isConnected).toBe(false);
  expect(controller.read().webSearch).toBe(true);
  expect(unsubscribe).not.toHaveBeenCalled();
  await act(async () =>
    receive({ ...preferences, webSearch: "disabled", revision: 2 })
  );
  expect(controller.read().webSearch).toBe(false);
  await act(async () => {
    editorOpen = false;
    editorChanged();
  });
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("copies the saved chat ID and workspace path and forks through the existing command", async () => {
  const workingDirectory = "/projects/fixture";
  const runCommand = vi
    .fn<NonNullable<DesktopNativeChat["runCommand"]>>()
    .mockResolvedValue({ command: "fork", sessionId: crypto.randomUUID() });
  const { first } = await setup(
    { commands: async () => ["fork"], runCommand },
    { workingDirectory }
  );
  const clipboard = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockResolvedValue();
  try {
    for (const item of ["Copy chat ID", "Copy working directory"]) {
      await click("Chat options");
      await act(async () => {
        await page.getByRole("menuitem", { name: "Copy", exact: true }).click();
        await page.getByRole("menuitem", { name: item, exact: true }).click();
      });
    }
    expect(clipboard.mock.calls).toEqual([[first], [workingDirectory]]);

    await click("Chat options");
    await act(async () =>
      page.getByRole("menuitem", { name: "Fork chat" }).click()
    );
    await expect
      .element(page.getByRole("button", { name: "Open fork" }))
      .toBeVisible();
    expect(runCommand).toHaveBeenCalledExactlyOnceWith(
      first,
      "fork",
      expect.any(String)
    );
    await expect.element(page.getByText("First saved request")).toBeVisible();
  } finally {
    clipboard.mockRestore();
  }
});

it("forks the completed history of a running chat and preserves the source draft", async () => {
  const fork = crypto.randomUUID();
  const runCommand = vi
    .fn<NonNullable<DesktopNativeChat["runCommand"]>>()
    .mockResolvedValue({ command: "fork", sessionId: fork });
  const f = await setup({
    commands: async () => ["fork"],
    runCommand,
    catalogEntry: async (id) => ({
      sessionId: id,
      revision: 0,
      title: "Running source",
      archived: false,
      activeForkAvailable: true,
    }),
    observe: async (id) => ({
      observationId: "open-turn",
      snapshot: {
        sessionId: id,
        sessionRevision: 1,
        queuedInputs: 0,
        admissionPaused: false,
        current: {
          turnId: "running-turn",
          epoch: 1,
          controlRevision: 1,
          historyPosition: 1,
          journalPosition: 1,
          paused: false,
          cancelled: false,
          disposition: "running",
          status: null,
        },
        latest: null,
      },
    }),
  });
  await act(async () => userEvent.fill(f.composer, "Draft for the source"));
  await click("Chat options");
  await act(async () =>
    page.getByRole("menuitem", { name: "Fork chat" }).click()
  );
  await expect
    .element(page.getByRole("button", { name: "Open fork" }))
    .toBeVisible();
  expect(runCommand).toHaveBeenCalledExactlyOnceWith(
    f.first,
    "fork",
    expect.any(String)
  );
  expect(f.composer.textContent).toBe("Draft for the source");
  await expect.element(page.getByText("First saved request")).toBeVisible();
  expect(f.bridge.submit).not.toHaveBeenCalled();
});

it("refreshes another chat after it changes while keeping this chat and its draft focused", async () => {
  let invalidate!: () => void;
  const f = await setup({
    observeCatalog: async (changed) => {
      invalidate = changed;
      return () => {};
    },
  });
  await act(async () => userEvent.fill(f.composer, "Keep this draft focused"));
  await act(async () => {
    f.entries.set(f.second, {
      ...f.entries.get(f.second)!,
      revision: 1,
      title: "New title from another window",
    });
    invalidate();
  });
  await expectComposerFocus(f.composer, "Keep this draft focused");
  await click("Open chat list");
  await expect
    .element(page.getByText("New title from another window"))
    .toBeVisible();
  await act(async () => {
    f.entries.delete(f.second);
    invalidate();
  });
  await expect
    .element(page.getByText("New title from another window"))
    .not.toBeInTheDocument();
  await expect.element(page.getByText("First saved request")).toBeVisible();
  expect(f.composer.textContent).toBe("Keep this draft focused");
  expect(f.bridge.create).not.toHaveBeenCalled();
  expect(f.bridge.submit).not.toHaveBeenCalled();
});

it("renames a closed chat from its list row without selecting it", async () => {
  let entries: Map<string, NativeChatCatalogEntry>;
  const renameSavedChat = vi.fn<
    NonNullable<DesktopNativeChat["renameSavedChat"]>
  >(async (id, change) => {
    const entry = entries.get(id)!;
    if (!change) return entry;
    expect(change.revision).toBe(entry.revision);
    const renamed = { ...entry, title: change.title, revision: 1 };
    entries.set(id, renamed);
    return renamed;
  });
  const f = await setup({ renameSavedChat });
  entries = f.entries;
  await act(async () =>
    userEvent.fill(f.composer, "Keep my current conversation draft")
  );
  await click("Open chat list");
  await userEvent.hover(page.getByRole("option", { name: "Second chat" }));
  await click("Options for Second chat");
  await act(async () =>
    page.getByRole("menuitem", { name: "Rename", exact: true }).click()
  );
  const dialog = page.getByRole("dialog", { name: "Rename saved chat" });
  await expect.element(dialog).toBeVisible();
  await act(async () =>
    userEvent.fill(
      dialog.getByRole("textbox", { name: "Chat title" }),
      "Studio"
    )
  );
  await act(async () =>
    dialog.getByRole("button", { name: "Rename", exact: true }).click()
  );
  await expect.element(dialog).not.toBeInTheDocument();
  expect(renameSavedChat).toHaveBeenNthCalledWith(1, f.second, undefined);
  expect(renameSavedChat).toHaveBeenNthCalledWith(2, f.second, {
    revision: 0,
    title: "Studio",
  });
  await expect.element(page.getByText("First saved request")).toBeVisible();
  expect(f.composer.textContent).toBe("Keep my current conversation draft");
  await click("Open chat list");
  await expect.element(page.getByText("Studio")).toBeVisible();
});

it("shows the workspace unread dot while the picker is closed", async () => {
  let invalidate!: () => void;
  const workspace = {
    id: "0123456789abcdef",
    name: "Workspace",
    root: "/fixture",
    opened_at: 0,
    pinned: false,
  };
  const firstPage = {
    entries: [
      {
        workspaceId: workspace.id,
        sessionId: "recent",
        title: "Recent chat",
        lastMessageAtMs: 100,
        readState: { unread: false, revision: 1, replyId: "recent-reply" },
        running: false,
      },
    ],
    nextCursor: "older",
    hasUnreadChats: false,
  };
  const list = vi.fn<NonNullable<DesktopBridge["chatCatalog"]>["list"]>(
    async () => firstPage
  );
  await setup(
    {
      observeCatalog: async (changed) => {
        invalidate = changed;
        return () => {};
      },
    },
    { workspace, chatCatalog: { list } }
  );
  const picker = page.getByRole("dialog", { name: "Chat list" });
  const button = page.getByRole("button", { name: "Open chat list" });
  const dot = () => button.element().querySelector("span[aria-hidden]");
  await expect.element(picker).not.toBeInTheDocument();
  await expect
    .poll(() => list.mock.lastCall?.[0])
    .toEqual({
      workspaceId: workspace.id,
      limit: 1,
    });
  await expect.element(button).not.toHaveAttribute("aria-description");
  // An older chat can become unread while the newest row stays read.
  firstPage.hasUnreadChats = true;
  await act(async () => invalidate());
  await expect.element(button).toHaveAccessibleDescription("Unread chats");
  expect(dot()?.getBoundingClientRect().width).toBeGreaterThan(0);
  await expect.element(picker).not.toBeInTheDocument();
  firstPage.hasUnreadChats = false;
  await act(async () => invalidate());
  await expect.element(button).not.toHaveAttribute("aria-description");
  expect(dot()).toBeNull();
});

it("shows an unread reply in another chat, acknowledges it on display, and preserves a manual mark until revisited", async () => {
  let invalidate!: () => void;
  const change = vi.fn<NonNullable<DesktopNativeChat["setReadState"]>>();
  const f = await setup(
    {
      observeCatalog: async (notify) => {
        invalidate = notify;
        return () => {};
      },
      setReadState: change,
      transcript: async (id) => [
        {
          messageId: `answer-${id}`,
          role: "assistant",
          phase: "answer",
          text: `Final reply for ${id}`,
        },
      ],
    },
    { waitForHistory: false }
  );
  const set = (id: string, unread: boolean, revision: number) => {
    const chat = f.entries.get(id)!;
    f.entries.set(id, {
      ...chat,
      readState: { replyId: `answer-${id}`, unread, revision },
    });
    invalidate();
  };
  change.mockImplementation(async (id, action) => {
    const seen = f.entries.get(id)!.readState!;
    if (action.kind === "markUnread") set(id, true, seen.revision + 1);
    else if (action.revision === seen.revision)
      set(id, false, seen.revision + 1);
  });
  const interrupted = Promise.withResolvers<void>();
  change.mockImplementationOnce(() => interrupted.promise);
  const otherPane = document.createElement("button");
  document.body.append(otherPane);
  await act(async () => {
    otherPane.focus();
    set(f.first, true, 2);
    set(f.second, true, 5);
  });
  await click("Open chat list");
  await expect
    .element(
      page
        .getByRole("option", { name: /First chat/ })
        .getByRole("img", { name: "Unread" })
    )
    .toBeVisible();
  const secondRow = page.getByRole("option", { name: /Second chat/ });
  await expect
    .element(secondRow.getByRole("img", { name: "Unread" }))
    .toBeVisible();
  expect(change).not.toHaveBeenCalled();
  await act(async () => secondRow.click());
  await expect
    .element(page.getByText(`Final reply for ${f.second}`))
    .toBeVisible();
  await expect
    .poll(() => change.mock.calls)
    .toEqual([
      [
        f.second,
        { kind: "acknowledge", revision: 5, replyId: `answer-${f.second}` },
      ],
    ]);

  // The catalog reconnects while the display acknowledgement is still in
  // flight. Retry the same displayed revision without a focus or scroll event.
  await act(async () => {
    invalidate();
    interrupted.reject(new Error("catalog disconnected"));
  });
  await expect
    .poll(() => change.mock.calls)
    .toEqual([
      [
        f.second,
        { kind: "acknowledge", revision: 5, replyId: `answer-${f.second}` },
      ],
      [
        f.second,
        { kind: "acknowledge", revision: 5, replyId: `answer-${f.second}` },
      ],
    ]);

  await click("Chat options");
  await act(async () =>
    page.getByRole("menuitem", { name: "Mark as unread" }).click()
  );
  await expect
    .poll(() => change.mock.lastCall)
    .toEqual([f.second, { kind: "markUnread" }]);
  await expect
    .element(page.getByRole("menu", { name: "Chat options" }))
    .not.toBeInTheDocument();
  await click("Open chat list");
  await expect
    .element(secondRow.getByRole("img", { name: "Unread" }))
    .toBeVisible();
  await act(async () =>
    page.getByRole("option", { name: /First chat/ }).click()
  );
  await expect
    .poll(() => change.mock.lastCall)
    .toEqual([
      f.first,
      { kind: "acknowledge", revision: 2, replyId: `answer-${f.first}` },
    ]);
  await click("Open chat list");
  await expect
    .element(secondRow.getByRole("img", { name: "Unread" }))
    .toBeVisible();
  expect(change).toHaveBeenCalledTimes(4);
  await act(async () => secondRow.click());
  await expect
    .poll(() => change.mock.lastCall)
    .toEqual([
      f.second,
      { kind: "acknowledge", revision: 7, replyId: `answer-${f.second}` },
    ]);
});

it.each(["file window", "archived chat"] as const)(
  "withholds read actions and receipts (%s)",
  async (surface) => {
    const receipt = vi.fn<NonNullable<DesktopNativeChat["setReadState"]>>();
    const readState = { unread: true, revision: 1, replyId: null };
    const f = await setup({
      canSetReadState: () => surface !== "file window",
      setReadState: receipt,
      catalogEntry: async (sessionId) => ({
        sessionId,
        revision: 1,
        title: "Saved chat",
        archived: surface === "archived chat",
        readState,
      }),
    });
    await expect
      .element(page.getByTitle("Saved chat", { exact: true }))
      .toBeVisible();
    await act(async () => {
      f.composer.focus();
      await new Promise(requestAnimationFrame);
    });
    await click("Chat options");
    await expect
      .element(page.getByRole("menuitem", { name: "Rename" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("menuitem", { name: "Mark as unread" }))
      .not.toBeInTheDocument();
    expect(receipt).not.toHaveBeenCalled();
  }
);

it("clears a manual unread mark on an empty chat only after its retained history is displayed", async () => {
  const history = Promise.withResolvers<readonly NativeChatMessage[]>();
  const change = vi
    .fn<NonNullable<DesktopNativeChat["setReadState"]>>()
    .mockResolvedValue();
  const f = await setup(
    {
      transcript: () => history.promise,
      catalogEntry: async (id) => ({
        sessionId: id,
        revision: 1,
        title: "Marked chat",
        archived: false,
        readState: { unread: true, revision: 6, replyId: null },
      }),
      setReadState: change,
    },
    { waitForHistory: false }
  );
  await expect.element(page.getByText("Marked chat")).toBeVisible();
  await act(async () => {
    f.composer.focus();
    await new Promise(requestAnimationFrame);
  });
  expect(change).not.toHaveBeenCalled();
  await act(async () => history.resolve([]));
  await expect
    .poll(() => change.mock.calls)
    .toEqual([[f.first, { kind: "acknowledge", revision: 6, replyId: null }]]);
});

it.each(["Chat window", "Workbench"] as const)(
  "starts the saved chat's explicit connection before the default in %s",
  async (surface) => {
    const f = await setup();
    const workspaceId = crypto.randomUUID();
    const selectionKey =
      surface === "Chat window" ? `${workspaceId}/chat-window` : workspaceId;
    const memoryKey = `grida.nativeChat.${selectionKey}`;
    const profileId = "b".repeat(64);
    if (surface === "Workbench")
      localStorage.setItem(
        memoryKey,
        JSON.stringify({ profileId: "a".repeat(64), sessions: [f.first] })
      );
    const start = vi.fn<NonNullable<DesktopNativeChat["startWorkspaceChat"]>>(
      async (selection) => ({
        readiness:
          selection?.kind === "saved" && selection.id === profileId
            ? "native-ready"
            : "native-gateway-unavailable",
      })
    );
    try {
      await act(async () =>
        f.root.render(
          <NativeAgentPaneGate
            bridge={{
              ...f.bridge,
              status: async () => "native-starting",
              startWorkspaceChat: start,
            }}
            workspaceId={workspaceId}
            selectionKey={selectionKey}
            initialSession={f.first}
            initialProfileId={profileId}
            sideChatPlacement={{ present() {}, withdraw() {} }}
          />
        )
      );
      await expect
        .poll(() => start.mock.calls)
        .toEqual([[{ kind: "saved", id: profileId }]]);
      await expect.element(page.getByText("First saved request")).toBeVisible();
    } finally {
      localStorage.removeItem(memoryKey);
    }
  }
);

it("keeps a plain Welcome message available through workspace startup retries", async () => {
  const f = await setup();
  const open = vi.fn<NonNullable<DesktopNativeChat["startWorkspaceChat"]>>(
    async () => ({
      readiness: "native-unavailable",
    })
  );
  const take = vi.fn<() => { text: string }>(() => ({ text: "Make a poster" }));
  await act(async () =>
    f.root.render(
      <NativeAgentPaneGate
        bridge={{
          ...f.bridge,
          status: async () => "native-starting",
          startWorkspaceChat: open,
        }}
        workspaceId="project"
        firstMessage={{
          profileId: null,
          waiting: () => take.mock.calls.length === 0,
          take,
        }}
        initialSession={null}
        initialProfileId={"a".repeat(64)}
        sideChatPlacement={{ present() {}, withdraw() {} }}
      />
    )
  );
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Your message from Home is still waiting to send.");
  await click("Retry");
  await expect.poll(() => open.mock.calls.length).toBe(2);
  expect(open.mock.calls).toEqual([[undefined], [undefined]]);
  expect(take).not.toHaveBeenCalled();
});

it.each([
  "Retry",
  "choose another model",
  "choose a model in an empty workspace",
])(
  "waits for a workspace worker before reading capabilities and accepts the first message once after %s",
  async (recovery) => {
    const f = await setup();
    const fromHome = recovery !== "choose a model in an empty workspace";
    const profileId = "a".repeat(64);
    let selection: string | null = null;
    let ready = false;
    const id = crypto.randomUUID();
    const capability = vi.fn<NonNullable<DesktopNativeChat["acceptsPng"]>>(
      async () => {
        if (!ready) throw new Error("native_chat_unavailable");
        return false;
      }
    );
    const take = vi.fn<() => { text: string }>(() => ({
      text: "Make a poster",
    }));
    const submit = vi.fn<DesktopNativeChat["submit"]>(
      async (sessionId, inputId) => ({
        sessionId,
        inputId,
        disposition: "claimed",
        inputPosition: 1,
        turnId: "turn",
      })
    );
    const bridge: DesktopNativeChat = {
      ...f.bridge,
      openDraftWindow: vi
        .fn<NonNullable<DesktopNativeChat["openDraftWindow"]>>()
        .mockRejectedValue(new Error("native_chat_window_unavailable")),
      status: async () => "native-starting",
      startWorkspaceChat: async () => ({
        readiness: ready ? "native-ready" : "native-gateway-unavailable",
      }),
      profiles: async () => ({
        active: ready ? selection : null,
        choices: [{ id: profileId, connection: "Provider", model: "Studio" }],
        saved: [],
      }),
      selectProfile: async (choice) => {
        expect(choice).toEqual({ kind: "new", id: profileId });
        ready = true;
      },
      selection: async (target) => ({
        target,
        revision: 0,
        available: true,
        selection: {
          profileId: selection,
          modelId: "studio",
          effort: "medium",
        },
      }),
      updateSelection: async (target, revision, _, chosen) => {
        selection = chosen.profileId;
        return {
          target,
          revision: revision + 1,
          available: true,
          selection: { ...chosen, modelId: "studio" },
        };
      },
      acceptsPng: capability,
      submitImage: vi.fn<NonNullable<DesktopNativeChat["submitImage"]>>(),
      createFromDraft: async () => ({
        attachmentId: id,
        sessionId: id,
        firstInputId: crypto.randomUUID(),
      }),
      submit,
    };
    await act(async () =>
      f.root.render(
        <NativeAgentPaneGate
          bridge={bridge}
          workspaceId={id}
          selectionKey={id}
          allowChatWindow
          initialSession={null}
          firstMessage={
            fromHome
              ? {
                  profileId: null,
                  waiting: () => take.mock.calls.length === 0,
                  take,
                }
              : undefined
          }
          sideChatPlacement={{ present() {}, withdraw() {} }}
        />
      )
    );
    expect(capability).not.toHaveBeenCalled();
    expect(take).not.toHaveBeenCalled();
    await expect
      .element(page.getByText(/Gateway is unavailable/))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open chat list" }))
      .toBeDisabled();
    await expect
      .poll(() => f.container.querySelector('[contenteditable="true"]'))
      .not.toBeNull();
    const composer = f.container.querySelector<HTMLElement>(
      '[contenteditable="true"]'
    )!;
    if (fromHome) {
      await expect
        .element(page.getByRole("button", { name: "Pop out chat" }))
        .not.toBeInTheDocument();
    } else {
      await act(async () => userEvent.fill(composer, "Make a poster"));
      await click("Pop out chat");
      await expect
        .poll(() => vi.mocked(bridge.openDraftWindow!).mock.calls.length)
        .toBe(1);
      expect(capability).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
    }
    if (recovery === "Retry") {
      ready = true;
      await click("Retry");
    } else {
      await act(async () =>
        page.getByRole("combobox", { name: "Model connection" }).click()
      );
      await act(async () =>
        page.getByRole("option", { name: "Studio" }).click()
      );
      await expect.poll(() => selection).toBe(profileId);
      await expect.poll(() => composer.textContent).toBe("Make a poster");
      expect(submit).not.toHaveBeenCalled();
      await act(async () => {
        composer.focus();
        await userEvent.keyboard("{Enter}");
      });
    }
    await expect.poll(() => submit.mock.calls.length).toBe(1);
    expect(take).toHaveBeenCalledTimes(fromHome ? 1 : 0);
    expect(submit.mock.calls[0]?.[2]).toBe("Make a poster");
    await click("Open chat list");
    await expect
      .element(page.getByRole("button", { name: "New chat" }))
      .toBeEnabled();
  }
);

it("does not label inherited side permissions as Ask for approval", async () => {
  await setup({}, { sideChat: true });
  await expect
    .element(page.getByRole("button", { name: "Close side chat" }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /^Access:/ }))
    .not.toBeInTheDocument();
});

it("reports a side tab as hidden while it stays mounted behind another tab", async () => {
  const setPresented = vi.fn<NonNullable<DesktopNativeChat["setPresented"]>>(
    async () => {}
  );
  const f = await setup({ setPresented }, { sideChat: true });
  await expect
    .element(
      page
        .getByTestId("native-side-chat")
        .getByRole("button", { name: "Send", exact: true })
    )
    .toBeVisible();
  expect(setPresented).toHaveBeenLastCalledWith(f.first, true);
  await f.render(f.first, false);
  expect(setPresented).toHaveBeenLastCalledWith(f.first, false);
  expect(
    f.container.querySelector('[data-testid="native-side-chat"]')
  ).not.toBeNull();
  await f.render(f.first, true);
  expect(setPresented).toHaveBeenLastCalledWith(f.first, true);
});

it.each(["main", "side"])(
  "reopens a dismissed optional question, displays its accepted reply inside Worked and expires the remaining question in a %s chat",
  async (kind) => {
    const turnId = "question-turn";
    const prompt = "Which edition?";
    let answered = false;
    let finished = false;
    const answer = vi.fn<NonNullable<DesktopNativeChat["answerQuestion"]>>(
      async (sessionId, reviewId, value) => {
        expect(reviewId).toBe("first-review");
        expect(value).toEqual({ kind: "text", text: "Large print" });
        answered = true;
        return {
          sessionId,
          turnId,
          requestId: "reply",
          sessionRevision: 2,
          journalPosition: 3,
        };
      }
    );
    await setup(
      {
        observe: async (id) => {
          const revision = finished ? 3 : answered ? 2 : 1;
          const turn = {
            turnId,
            epoch: 1,
            controlRevision: revision,
            historyPosition: revision,
            journalPosition: revision,
            paused: false,
            cancelled: false,
          };
          return {
            observationId: `review-${revision}`,
            snapshot: {
              sessionId: id,
              sessionRevision: revision,
              queuedInputs: 0,
              admissionPaused: false,
              current: finished
                ? null
                : { ...turn, disposition: "running", status: null },
              latest: finished
                ? { ...turn, disposition: "settled", status: "succeeded" }
                : null,
            },
          };
        },
        questions: async () =>
          finished
            ? []
            : [
                {
                  questionId: answered ? "next" : "first",
                  reviewId: answered ? "next-review" : "first-review",
                  question: answered ? "Any other preference?" : prompt,
                  style: "nonblocking",
                  expiresWithTurn: true,
                  options: [],
                },
              ],
        answerQuestion: answer,
        transcriptPage: async () => {
          const messages: NativeChatMessage[] = [
            {
              messageId: "initial",
              turnId,
              role: "user",
              text: "First saved request",
            },
          ];
          if (answered)
            messages.push({
              messageId: "answer",
              turnId,
              role: "user",
              text: "Large print",
              questionReply: { waitId: "wait-one", question: prompt },
            });
          if (finished)
            messages.push({
              messageId: "final",
              turnId,
              role: "assistant",
              text: "Completed the document.",
              phase: "answer",
            });
          return {
            view: 0,
            older: null,
            messages,
            turns: [
              {
                turnId,
                startedAtMs: 1000,
                status: finished ? "succeeded" : null,
                ...(finished && { settledAtMs: 2000 }),
              },
            ],
          };
        },
      },
      { sideChat: kind === "side" }
    );

    const input = page.getByRole("textbox", { name: prompt });
    await act(async () => input.fill("Large print"));
    await click("Close question");
    await click("Answer question");
    await expect.element(input).toHaveValue("Large print");
    await click("Skip");
    expect(answer).not.toHaveBeenCalled();
    await click("Answer question");
    await click("Submit");
    const quote = page.getByRole("blockquote").filter({ hasText: prompt });
    await expect.element(quote).toBeVisible();
    await expect
      .element(page.getByText("Large print", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Close question" }))
      .toBeVisible();
    await click("Skip");
    await expect
      .element(page.getByRole("button", { name: "Answer question" }))
      .toBeVisible();

    finished = true;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await expect
      .element(page.getByText("Completed the document."))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Answer question" }))
      .not.toBeInTheDocument();
    await expect.element(quote).not.toBeInTheDocument();
    await expect
      .element(page.getByText("Large print", { exact: true }))
      .not.toBeInTheDocument();
    await click("Worked for 1s");
    await expect.element(quote).toBeVisible();
    await expect
      .element(page.getByText("Large print", { exact: true }))
      .toBeVisible();
  }
);

it("keeps the message and both decisions in reach when a destination has a long path", async () => {
  const answer = vi.fn<NonNullable<DesktopNativeChat["answerApproval"]>>();
  const cwd = "/projects/" + "long-folder/".repeat(36) + "colour";
  const ownerId = "e".repeat(64);
  const f = await setup({
    observe: async (id) => ({
      observationId: "review",
      snapshot: {
        sessionId: id,
        sessionRevision: 1,
        queuedInputs: 0,
        admissionPaused: false,
        latest: null,
        current: {
          turnId: "send",
          epoch: 1,
          journalPosition: 1,
          controlRevision: 1,
          inputNeeded: true,
          historyPosition: 1,
          paused: false,
          cancelled: false,
          disposition: "suspended",
          status: null,
        },
      },
    }),
    approvals: async () => [
      {
        reviewId: "message",
        root: "/projects/source",
        tool: "send_message_to_thread",
        cwd,
        threadId: "other",
        ownerId,
        message: "Use the cobalt sky.",
      },
    ],
    answerApproval: answer,
    resolveChatReference: async () => ({
      workspaceId: "film",
      sessionId: "other",
      title: "Colour pass",
    }),
    openChatReference: async () => true,
  });
  f.container.style.width = "350px";
  f.container.style.height = "430px";
  await expectComposerFocus(f.composer, "");
  const card = page.getByRole("group", { name: "Permission approval" });
  await expect
    .element(card.getByRole("button", { name: "Colour pass" }))
    .toBeVisible();
  const viewport = card.element().parentElement!;
  const bottom = viewport.getBoundingClientRect().bottom;
  for (const action of ["Decline", "Allow once"]) {
    const button = card.getByRole("button", { name: action }).element();
    expect(button.getBoundingClientRect().bottom).toBeLessThanOrEqual(bottom);
  }
  const content = card.getByRole("region", { name: "Message and destination" });
  const message = card.getByText(/Use the cobalt sky/).element();
  expect(message.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    content.element().getBoundingClientRect().bottom
  );
  expect(content.element().textContent).toContain(cwd);
  expect(content.element().textContent).toContain(ownerId);
  expect(content.element().scrollHeight).toBeGreaterThan(
    content.element().clientHeight
  );
  await act(async () => {
    (content.element() as HTMLElement).focus();
  });
  await expect.element(content).toHaveFocus();
  await act(async () => userEvent.keyboard("{End}"));
  await expect.poll(() => content.element().scrollTop).toBeGreaterThan(0);
  expect(content.element().scrollWidth).toBeLessThanOrEqual(
    content.element().clientWidth
  );
  expect(answer).not.toHaveBeenCalled();
});

it("shows created chats under the saved final answer and refreshes status after the turn", async () => {
  const reference = {
    workspace: "/fixture",
    owner: "local",
    session: "lighting",
  };
  const workspace: Workspace = {
    id: "0123456789abcdef",
    name: "Film",
    root: reference.workspace,
    opened_at: 0,
    pinned: false,
  };
  let status: "running" | "needsApproval" = "running";
  let deleted = false;
  let originatingChat: string | undefined;
  let invalidate: (() => void) | undefined;
  const observe = vi.fn<
    NonNullable<NonNullable<DesktopBridge["chatCatalog"]>["observe"]>
  >(async (_scope, changed) => {
    invalidate = changed;
    return () => {};
  });
  const openChatReference = vi.fn<
    NonNullable<DesktopNativeChat["openChatReference"]>
  >(async () => true);
  const { container, bridge, first, second, render } = await setup(
    {
      openChatReference,
      resolveChatReference: async ({ session }) =>
        deleted
          ? null
          : {
              workspaceId: workspace.id,
              sessionId: session,
              title: "Lighting study",
              status,
            },
      transcriptPage: async (session) =>
        originatingChat && session !== originatingChat
          ? {
              view: 0,
              older: null,
              messages: [
                {
                  messageId: "other-request",
                  role: "user",
                  text: "Other saved chat",
                },
              ],
              turns: [],
            }
          : {
              view: 0,
              older: null,
              turns: [
                {
                  turnId: "created-turn",
                  status: "succeeded",
                  startedAtMs: 1000,
                },
              ],
              messages: [
                {
                  messageId: "request",
                  turnId: "created-turn",
                  role: "user",
                  text: "First saved request",
                },
                {
                  messageId: "activity",
                  turnId: "created-turn",
                  role: "assistant",
                  text: "",
                  phase: "progress",
                  activity: [
                    {
                      callId: "child",
                      title: "create_thread",
                      kind: "other",
                      outcome: "succeeded",
                      input: { title: "Requested title" },
                      output: {
                        text: "",
                        truncated: false,
                        structured: {
                          created: true,
                          status: "accepted",
                          cwd: reference.workspace,
                          ownerId: reference.owner,
                          threadId: reference.session,
                        },
                      },
                    },
                  ],
                },
                {
                  messageId: "progress",
                  turnId: "created-turn",
                  role: "assistant",
                  phase: "progress",
                  text: "I started the work.",
                },
                {
                  messageId: "final",
                  turnId: "created-turn",
                  role: "assistant",
                  phase: "answer",
                  text: "Please review http://localhost:4321/",
                },
              ],
            },
    },
    {
      workspace,
      chatCatalog: {
        list: async () => ({ entries: [], nextCursor: null }),
        observe,
      },
      openWeb: () => true,
    }
  );
  originatingChat = first;
  const card = page.getByRole("button", { name: "Lighting study Working" });
  await expect.element(card).toBeEnabled();
  const final = container.querySelector('[data-transcript-text="final"]')!;
  expect(final.nextElementSibling?.contains(card.element())).toBe(true);
  expect(
    final.nextElementSibling?.querySelector('[aria-label="Web preview"]')
  ).not.toBeNull();
  expect(openChatReference).not.toHaveBeenCalled();

  status = "needsApproval";
  await act(async () => invalidate!());
  const waiting = page.getByRole("button", {
    name: "Lighting study Needs approval",
  });
  await expect.element(waiting).toBeEnabled();
  await act(async () => {
    (waiting.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter}");
  });
  expect(openChatReference).toHaveBeenCalledExactlyOnceWith(reference);

  await render(second);
  await expect.element(page.getByText("Other saved chat")).toBeVisible();
  await expect.element(waiting).not.toBeInTheDocument();
  await render(first);
  await expect.element(waiting).toBeEnabled();

  deleted = true;
  await act(async () => invalidate!());
  await expect
    .element(
      page.getByRole("button", { name: /Requested title Chat unavailable/ })
    )
    .toBeDisabled();
  expect(bridge.submit).not.toHaveBeenCalled();
});

it("keeps an automatically reviewed send on one activity row without asking for a decision", async () => {
  const turnId = "send";
  const approvals = vi.fn<NonNullable<DesktopNativeChat["approvals"]>>(
    async () => []
  );
  const answerApproval =
    vi.fn<NonNullable<DesktopNativeChat["answerApproval"]>>();
  let delivered = false;
  const f = await setup({
    approvals,
    answerApproval,
    observe: async (id) => ({
      observationId: delivered ? "sent" : "reviewing",
      snapshot: {
        sessionId: id,
        sessionRevision: 1,
        queuedInputs: 0,
        admissionPaused: false,
        latest: null,
        current: {
          turnId,
          epoch: 1,
          journalPosition: delivered ? 3 : 1,
          controlRevision: delivered ? 2 : 1,
          inputNeeded: false,
          historyPosition: delivered ? 2 : 1,
          paused: false,
          cancelled: false,
          disposition: "running",
          status: null,
        },
      },
    }),
    transcriptPage: async () => ({
      view: 0,
      older: null,
      messages: [
        {
          messageId: "request",
          turnId,
          role: "user",
          text: "First saved request",
        },
        {
          messageId: "activity",
          turnId,
          role: "assistant",
          text: "",
          phase: "progress",
          activity: [
            {
              callId: "delivery",
              title: "send_message_to_thread",
              kind: "other",
              input: { threadId: "lighting", message: "Use cobalt." },
              outcome: delivered ? "succeeded" : "running",
              output: delivered
                ? {
                    text: "",
                    truncated: false,
                    structured: { threadId: "lighting", status: "accepted" },
                  }
                : undefined,
            },
          ],
        },
      ],
      turns: [
        {
          turnId,
          startedAtMs: 1000,
          status: null,
          approvalReviews: [
            {
              toolCallId: "delivery",
              action: "Send message to chat",
              decision: delivered ? "approved" : "reviewing",
            },
          ],
        },
      ],
    }),
  });
  const operation = () => f.container.querySelectorAll("[data-chat-operation]");
  const card = page.getByRole("group", { name: "Permission approval" });
  await expect
    .element(page.getByRole("button", { name: /Sending message to chat/ }))
    .toBeVisible();
  await expectComposerFocus(f.composer, "");
  const row = operation()[0];
  expect(operation()).toHaveLength(1);
  await expect.element(card).not.toBeInTheDocument();
  expect(f.container.textContent).not.toContain("Reviewing access");
  delivered = true;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect
    .element(page.getByRole("button", { name: /Sent message to chat/ }))
    .toBeVisible();
  expect(operation()).toHaveLength(1);
  expect(operation()[0]).toBe(row);
  await expect.element(card).not.toBeInTheDocument();
  expect(f.container.textContent).not.toContain("Automatically approved");
  await expectComposerFocus(f.composer, "");
  expect(approvals).not.toHaveBeenCalled();
  expect(answerApproval).not.toHaveBeenCalled();
});

it("places reviews on their exact tools and clears them independently", async () => {
  const turnId = "review-turn";
  const action = "/outside/schedule.txt";
  let journalPosition = 1;
  let controlRevision = 1;
  let inputNeeded = false;
  let notify: ((update: NativeChatUpdate) => void) | undefined;
  let approvalReviews: NativeChatTurnRecord["approvalReviews"] = [];
  const transcript = vi.fn<NonNullable<DesktopNativeChat["transcriptPage"]>>(
    async () => ({
      view: 0,
      older: null,
      messages: [
        {
          messageId: "request",
          turnId,
          role: "user",
          text: "First saved request",
        },
      ],
      turns: [{ turnId, startedAtMs: 1000, status: null, approvalReviews }],
    })
  );
  await setup({
    observe: async (id) => ({
      observationId: `review-${journalPosition}`,
      snapshot: {
        sessionId: id,
        sessionRevision: 0,
        queuedInputs: 0,
        admissionPaused: false,
        latest: null,
        current: {
          turnId,
          epoch: 1,
          journalPosition,
          controlRevision,
          inputNeeded,
          historyPosition: 1,
          paused: false,
          cancelled: false,
          disposition: "running",
          status: null,
        },
      },
    }),
    transcriptPage: transcript,
    subscribe: async (id, listener) => {
      notify = listener;
      return id;
    },
  });
  const waitForReplay = () => {
    const reads = transcript.mock.calls.length;
    return act(async () => {
      await expect
        .poll(() => transcript.mock.calls.length)
        .toBeGreaterThan(reads);
    });
  };
  // A wait may exist for a poll before the reviewer has started.
  inputNeeded = true;
  controlRevision++;
  journalPosition++;
  await waitForReplay();
  if (!notify) throw new Error("missing live transcript subscription");
  const publish = notify;
  await act(async () => {
    for (const callId of ["first-tool", "second-tool"]) {
      publish({
        kind: "activity",
        messageId: "tools",
        turnId,
        activity: {
          callId,
          title: "read_file",
          kind: "read",
          outcome: "running",
          input: { path: action },
        },
      });
    }
  });
  const first = {
    decision: "reviewing",
    action,
    toolCallId: "first-tool",
  } as const;
  const second = { ...first, toolCallId: "second-tool" };
  const additional = { ...first, action: "second request from first tool" };
  approvalReviews = [
    second,
    first,
    additional,
    { decision: "reviewing", action: "unattributed.txt" },
  ];
  journalPosition++;
  await waitForReplay();
  const fallback = page.getByText('Reviewing access · "unattributed.txt"');
  await expect.element(fallback).toBeVisible();
  const group = page.getByRole("button", { name: /^Reading 2 files/ });
  await expect.element(group.getByText("Reviewing 3")).toBeVisible();
  await expect.element(group).toHaveAttribute("aria-expanded", "false");
  await act(async () => group.click());
  await expect.element(group.getByText("Reviewing 3")).not.toBeVisible();
  const tools = page.getByRole("button", {
    name: /^Reading file · schedule\.txt/,
  });
  const firstStatus = tools.nth(0).getByText("Reviewing", { exact: true });
  const firstCount = tools.nth(0).getByText("Reviewing 2", { exact: true });
  const secondStatus = tools.nth(1).getByText("Reviewing", { exact: true });
  await expect.element(firstCount).toBeVisible();
  await expect.element(secondStatus).toBeVisible();

  approvalReviews = [second, first, { ...additional, decision: "approved" }];
  journalPosition++;
  await waitForReplay();
  await expect.element(firstCount).not.toBeInTheDocument();
  await expect.element(firstStatus).toBeVisible();
  await expect.element(secondStatus).toBeVisible();

  const approvedSecond = { ...second, decision: "approved" } as const;
  approvalReviews = [approvedSecond, first];
  journalPosition++;
  await waitForReplay();
  await expect.element(secondStatus).not.toBeInTheDocument();
  await expect.element(firstStatus).toBeVisible();
  await expect.element(fallback).not.toBeInTheDocument();

  approvalReviews = [{ ...first, decision: "approved" }, approvedSecond];
  inputNeeded = false;
  controlRevision++;
  journalPosition++;
  await waitForReplay();
  await expect
    .element(page.getByText(`Automatically approved "${action}"`))
    .not.toBeInTheDocument();
  await expect.element(firstStatus).not.toBeInTheDocument();
  // A second review opens and resolves entirely between two observations.
  approvalReviews = [
    ...approvalReviews,
    { decision: "declined", action: "second.txt" },
  ];
  controlRevision += 2;
  journalPosition += 4;
  await waitForReplay();
  await expect
    .element(page.getByText('Automatically declined "second.txt"'))
    .toBeVisible();
});

it("selects ChatGPT speed, offers web search automatically, and reopens the answer’s sources", async () => {
  enableAutomaticSearch();
  let speed: "standard" | "fast" | "ultrafast" = "standard";
  let revision = 1;
  const savedSpeedDiscovery = Promise.withResolvers<"unavailable">();
  const recheckSpeed = vi.fn<() => void>();
  let receive: (update: NativeChatUpdate) => void = () => {};
  let firstSession: string | undefined;
  let running = false;
  let restored = false;
  const turn = {
    turnId: "turn",
    epoch: 1,
    historyPosition: 1,
    journalPosition: 1,
    controlRevision: 1,
    paused: false,
    cancelled: false,
  };
  const search = {
    callId: "search",
    kind: "search",
    source: "provider",
    title: "web_search",
    input: { type: "search", query: "forecast" },
  } as const;
  const citation = {
    url: "https://example.org/forecast",
    title: "Forecast",
    startIndex: 0,
    endIndex: 5,
  };
  const update = vi.fn<NonNullable<DesktopNativeChat["updateSelection"]>>(
    async (target, expected, _operation, choice) => {
      expect(expected).toBe(revision);
      speed = choice.speed ?? speed;
      return {
        target,
        revision: ++revision,
        available: true,
        selection: {
          profileId: null,
          modelId: "chatgpt",
          effort: choice.effort,
          speed,
        },
      };
    }
  );
  const submit = vi.fn<NonNullable<DesktopNativeChat["submitInRegime"]>>(
    async (_action, sessionId, inputId) => {
      running = true;
      return {
        sessionId,
        inputId,
        disposition: "claimed",
        inputPosition: 1,
        turnId: "turn",
      };
    }
  );
  const f = await setup({
    profiles: async () => ({ active: null, saved: [], choices: [] }),
    selectProfile: vi.fn<NonNullable<DesktopNativeChat["selectProfile"]>>(),
    selection: async (target) => ({
      target,
      revision,
      available: true,
      selection: {
        profileId: null,
        modelId: "chatgpt",
        effort: "medium",
        speed,
      },
    }),
    updateSelection: update,
    turnCapabilities: async () => {
      if (revision === 2 && recheckSpeed.mock.calls.length === 0) {
        recheckSpeed();
        return {
          status: await savedSpeedDiscovery.promise,
          speeds: [],
          webSearch: false,
        };
      }
      return {
        status: "available",
        speeds: ["fast", "ultrafast"],
        webSearch: true,
      };
    },
    submitInRegime: submit,
    subscribe: async (_id, listener) => {
      receive = listener;
      return "subscription";
    },
    observe: async (id) => ({
      observationId: "observing-" + id,
      snapshot: {
        sessionId: id,
        sessionRevision: 0,
        queuedInputs: 0,
        admissionPaused: false,
        current:
          running && firstSession === id
            ? { ...turn, disposition: "running", status: null }
            : null,
        latest:
          restored && firstSession === id
            ? { ...turn, disposition: "settled", status: "succeeded" }
            : null,
      },
    }),
    transcriptPage: async (id) => {
      firstSession ??= id;
      if (firstSession !== id)
        return {
          view: 0,
          older: null,
          messages: [
            { messageId: "other", role: "user", text: "Second saved request" },
          ],
        };
      return {
        view: 0,
        older: null,
        turns: [
          {
            turnId: "turn",
            startedAtMs: 1000,
            ...(restored
              ? { status: "succeeded" as const, settledAtMs: 2000 }
              : { status: null }),
          },
        ],
        messages: [
          {
            messageId: "request",
            role: "user",
            turnId: "turn",
            text: "First saved request",
          },
          ...(restored
            ? [
                {
                  messageId: "search-message",
                  role: "assistant" as const,
                  turnId: "turn",
                  text: "",
                  activity: [{ ...search, outcome: "succeeded" as const }],
                },
                {
                  messageId: "answer",
                  turnId: "turn",
                  role: "assistant" as const,
                  phase: "answer" as const,
                  text: "Sunny tomorrow.",
                  citations: [citation],
                },
              ]
            : []),
        ],
      };
    },
  });
  await act(async () =>
    page.getByRole("combobox", { name: "Model connection" }).click()
  );
  const picker = page.getByRole("combobox", {
    name: /^(Model connection|Select effort)$/,
  });
  await expect.element(picker).not.toHaveAttribute("aria-description");
  const speedButton = page.getByRole("button", { name: "Response speed" });
  const fast = page.getByRole("menuitemradio", { name: /^Fast Faster/ });
  const ultrafast = page.getByRole("menuitemradio", { name: /^Ultrafast/ });
  await expect.element(speedButton).toBeEnabled();
  const bolt = speedButton
    .element()
    .querySelector("svg path")
    ?.getAttribute("d");
  expect(bolt).toBeTruthy();
  const effortPanel = page.getByTestId("native-effort-panel");
  const triggerBounds = speedButton.element().getBoundingClientRect();
  const panelBounds = effortPanel.element().getBoundingClientRect();
  expect(triggerBounds.left - panelBounds.left).toBeLessThan(24);
  expect(triggerBounds.top - panelBounds.top).toBeLessThan(24);
  await act(async () => speedButton.click());
  await expect
    .element(page.getByRole("menu", { name: "Response speed" }))
    .toHaveAttribute("data-side", "right");
  await expect
    .element(page.getByRole("menuitemradio", { name: /^Standard/ }))
    .toHaveAttribute("aria-checked", "true");
  await expect.element(ultrafast).toBeEnabled();
  await act(async () => fast.click());
  await expect.poll(() => speed).toBe("fast");
  await expect
    .element(picker)
    .toHaveAttribute("aria-description", "Fast response speed");
  expect(picker.element().querySelectorAll("svg")).toHaveLength(1);
  expect(picker.element().querySelector("svg path")?.getAttribute("d")).toBe(
    bolt
  );
  await expect.poll(() => recheckSpeed.mock.calls.length).toBeGreaterThan(0);
  const availabilityError = page.getByText(
    /couldn’t verify these ChatGPT options/i
  );
  const resetSpeed = page.getByRole("button", { name: "Use Standard" });
  await expect.element(availabilityError).not.toBeInTheDocument();
  await expect.element(resetSpeed).not.toBeInTheDocument();
  await expect.element(fast).not.toBeInTheDocument();
  await act(async () => speedButton.click());
  await expect.element(fast).toHaveAttribute("aria-checked", "true");
  await act(async () => userEvent.keyboard("{Escape}"));
  await expect.element(fast).not.toBeInTheDocument();
  await expect.element(speedButton).toHaveFocus();
  await expect.element(effortPanel).toBeVisible();
  await act(async () => savedSpeedDiscovery.resolve("unavailable"));
  await expect.element(availabilityError).toBeVisible();
  await expect.element(resetSpeed).toBeEnabled();
  await act(async () =>
    effortPanel.getByRole("button", { name: "Default model" }).click()
  );
  await expect
    .element(page.getByPlaceholder("Search all models…"))
    .toBeVisible();
  await expect.element(speedButton).not.toBeInTheDocument();
  await expect.element(resetSpeed).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Retry availability" }))
    .not.toBeInTheDocument();
  await click("Back to effort");
  await expect.element(speedButton).toBeDisabled();
  await click("Retry availability");
  await expect.element(speedButton).toBeEnabled();
  await expect.element(availabilityError).not.toBeInTheDocument();
  await act(async () => speedButton.click());
  await act(async () => ultrafast.click());
  await expect.poll(() => speed).toBe("ultrafast");
  await expect
    .element(speedButton)
    .toHaveAttribute("aria-description", "Ultrafast response speed");
  const layers = speedButton.element().querySelectorAll("svg path");
  expect(layers).toHaveLength(2);
  const rearBolt = layers[0].getAttribute("d");
  expect(rearBolt).toBeTruthy();
  expect(bolt).toContain(rearBolt);
  expect(rearBolt).not.toBe(bolt);
  expect(layers[1].getAttribute("d")).toBe(bolt);
  await act(async () => userEvent.keyboard("{Escape}"));
  await expect
    .element(picker)
    .toHaveAttribute("aria-description", "Ultrafast response speed");
  expect(picker.element().querySelectorAll("svg")).toHaveLength(1);
  expect(picker.element().querySelectorAll("svg path")).toHaveLength(2);
  await act(async () => {
    await userEvent.fill(f.composer, "Find the forecast");
    f.composer.focus();
    await userEvent.keyboard("{Enter}");
  });
  await expect.poll(() => submit.mock.calls.length).toBe(1);
  expect(submit.mock.calls[0]?.[10]).toBe(true);
  const emitSearch = (outcome: "running" | "succeeded") =>
    act(async () =>
      receive({
        kind: "activity",
        messageId: "search-message",
        turnId: "turn",
        activity: { ...search, outcome },
      })
    );
  await emitSearch("running");
  await expect.element(page.getByText(/searching the web/i)).toBeVisible();
  await emitSearch("succeeded");
  await expect.element(page.getByText(/searched the web/i)).toBeVisible();
  await act(async () =>
    receive({
      kind: "text",
      role: "assistant",
      turnId: "turn",
      messageId: "answer",
      offsetBytes: 0,
      replace: true,
      text: "Sunny tomorrow.",
      citations: [citation],
    })
  );
  const source = page.getByRole("link", { name: "Forecast" });
  await expect.element(source).toHaveAttribute("href", citation.url);
  restored = true;
  running = false;
  await f.render(f.second);
  await expect.element(page.getByText("Second saved request")).toBeVisible();
  await f.render(f.first);
  await expect.element(source).toHaveAttribute("href", citation.url);
  await click("Worked for 1s");
  await expect.element(page.getByText(/searched the web/i)).toBeVisible();
  await act(async () => {
    await userEvent.fill(f.composer, "Thank you");
    f.composer.focus();
    await userEvent.keyboard("{Enter}");
  });
  await expect.poll(() => submit.mock.calls.length).toBe(2);
  expect(submit.mock.calls[1]?.[10]).toBe(true);
});

it("keeps automatic search out of the composer and speed independent of the search preference", async () => {
  let receive: (next: DesktopPersonalizationSettings) => void = () => {};
  const prefs = {
    webSearch: "live",
    suggestedPrompts: false,
    revision: 1,
  } as const;
  vi.stubGlobal("grida", {
    protocol: DESKTOP_BRIDGE_PROTOCOL,
    personalization: {
      get: async () => prefs,
      onChange(listener: typeof receive) {
        receive = listener;
        return () => {};
      },
    },
  });
  try {
    const submit = vi.fn<NonNullable<DesktopNativeChat["submitInRegime"]>>(
      async (_mode, sessionId, inputId) => ({
        sessionId,
        inputId,
        disposition: "claimed",
        inputPosition: 1,
        turnId: "turn",
      })
    );
    const f = await setup({
      selection: async (target) => ({
        target,
        revision: 1,
        available: true,
        selection: {
          profileId: null,
          modelId: "gpt-6.2-sol",
          effort: "medium",
          speed: "fast",
        },
      }),
      turnCapabilities: async () => ({
        status: "available",
        speeds: ["fast"],
        webSearch: true,
      }),
      submitInRegime: submit,
    });
    await click("Add to message");
    await expect
      .element(page.getByRole("option", { name: /Plan mode/ }))
      .toBeVisible();
    await expect
      .element(page.getByRole("option", { name: /Web search/i }))
      .not.toBeInTheDocument();
    await act(async () => userEvent.keyboard("{Escape}"));
    await act(async () =>
      receive({ ...prefs, revision: 2, webSearch: "disabled" })
    );
    await act(async () => {
      await userEvent.fill(f.composer, "Search the web for the forecast");
      f.composer.focus();
      await userEvent.keyboard("{Enter}");
    });
    await expect.poll(() => submit.mock.calls.length).toBe(1);
    expect(submit.mock.calls[0][10]).toBeUndefined();
    await act(async () =>
      page.getByRole("combobox", { name: "Model connection" }).click()
    );
    const speedButton = page.getByRole("button", { name: "Response speed" });
    const fast = page.getByRole("menuitemradio", { name: /^Fast Faster/ });
    await expect.element(speedButton).toBeEnabled();
    await act(async () => speedButton.click());
    await expect.element(fast).toHaveAttribute("aria-checked", "true");
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("Composer control loading", () => {
  it("waits quietly for availability when opening a saved Fast chat", async () => {
    const availability = Promise.withResolvers<NativeChatTurnCapabilities>();
    const f = await setup({
      selection: async (target) => ({
        target,
        revision: 1,
        available: true,
        selection: {
          profileId: null,
          modelId: "gpt-6.2-sol",
          effort: "medium",
          speed: "fast",
        },
      }),
      turnCapabilities: () => availability.promise,
    });
    await act(async () => userEvent.fill(f.composer, "Keep writing"));
    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect.element(send).toBeDisabled();
    await expect
      .element(page.getByText(/couldn’t verify these ChatGPT options/i))
      .not.toBeInTheDocument();

    await act(async () =>
      page.getByRole("combobox", { name: "Model connection" }).click()
    );
    const speed = page.getByRole("button", { name: "Response speed" });
    await expect.element(speed).toBeDisabled();
    await expect
      .element(page.getByRole("button", { name: "Use Standard" }))
      .not.toBeInTheDocument();

    await act(async () =>
      availability.resolve({
        status: "available",
        speeds: ["fast"],
        webSearch: false,
      })
    );
    await expect.element(send).toBeEnabled();
    await expect.element(speed).toBeEnabled();
    await act(async () => speed.click());
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Fast Faster/ }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("retries unavailable ChatGPT options, ignores a stale response, and disables speed on unsupported models", async () => {
    enableAutomaticSearch();
    const pending = Promise.withResolvers<void>();
    let mode: "unavailable" | "pending" | "offered" | "unsupported" =
      "unavailable";
    const read = vi.fn<NonNullable<DesktopNativeChat["turnCapabilities"]>>(
      async () => {
        if (mode === "unavailable")
          return { status: "unavailable", speeds: [], webSearch: false };
        if (mode === "offered")
          return { status: "available", speeds: ["fast"], webSearch: true };
        if (mode === "pending") await pending.promise;
        return { status: "unsupported", speeds: [], webSearch: false };
      }
    );
    await setup({
      profiles: async () => ({ active: null, saved: [], choices: [] }),
      turnCapabilities: read,
      submitInRegime: vi.fn<NonNullable<DesktopNativeChat["submitInRegime"]>>(),
    });
    await expect.poll(() => read.mock.calls.length).toBeGreaterThan(0);
    const open = () =>
      act(async () =>
        page.getByRole("combobox", { name: "Model connection" }).click()
      );
    const close = () => act(async () => userEvent.keyboard("{Escape}"));
    mode = "pending";
    const initial = read.mock.calls.length;
    await open();
    await expect.poll(() => read.mock.calls.length).toBeGreaterThan(initial);
    const retry = page.getByRole("button", { name: "Retry availability" });
    await expect.element(retry).toBeVisible();
    const speedButton = page.getByRole("button", { name: "Response speed" });
    await expect.element(speedButton).toBeDisabled();
    mode = "offered";
    await act(async () => retry.click());
    await expect.element(speedButton).toBeEnabled();
    await act(async () => speedButton.click());
    const fast = page.getByRole("menuitemradio", { name: /^Fast Faster/ });
    await expect.element(fast).toBeEnabled();
    await act(async () => pending.resolve());
    await expect.element(fast).toBeEnabled();
    await expect
      .element(page.getByRole("menuitemradio", { name: /^Ultrafast/ }))
      .toBeDisabled();
    await close();
    await expect.element(speedButton).toHaveFocus();
    await act(async () =>
      page.getByRole("combobox", { name: "Select effort" }).click()
    );
    await expect.element(speedButton).not.toBeInTheDocument();

    mode = "unsupported";
    await open();
    await expect.element(page.getByTestId("native-effort-panel")).toBeVisible();
    await expect.element(speedButton).toBeDisabled();
    await expect.element(fast).not.toBeInTheDocument();
    await close();
  });

  it("waits for the saved selection even when the catalog has already loaded empty", async () => {
    const initial = Promise.withResolvers<void>();
    const retry = Promise.withResolvers<void>();
    let reads = 0;
    const f = await setup(
      {
        profiles: async () => ({ active: null, choices: [], saved: [] }),
        selection: async (target) => {
          await (reads++ === 0 ? initial.promise : retry.promise);
          return {
            target,
            revision: 0,
            available: true,
            selection: {
              profileId: null,
              modelId: "default",
              effort: "medium",
            },
          };
        },
      },
      { waitForHistory: false }
    );
    const loading = page.getByRole("status", { name: "Loading models…" });
    const label = page.getByText("Default model", { exact: true });
    await expect.element(loading).toBeVisible();
    await expect.element(label).not.toBeInTheDocument();
    await act(async () => initial.reject(new Error("offline")));
    await act(async () => userEvent.fill(f.composer, "Unsent follow-up"));
    await click("Retry loading models");
    await expect.element(loading).toBeVisible();
    await act(async () => retry.resolve());
    await expect.element(label).toBeVisible();
    await expect
      .poll(
        () => f.container.querySelector('[contenteditable="true"]')?.textContent
      )
      .toBe("Unsent follow-up");
    await expect.element(page.getByText("First saved request")).toBeVisible();
    expect(f.bridge.submit).not.toHaveBeenCalled();
    expect(reads).toBe(2);
  });

  it("keeps editing through initial model failure, retry, and a later refresh", async () => {
    const initial = Promise.withResolvers<NativeChatProfileCatalog>();
    const retry = Promise.withResolvers<NativeChatProfileCatalog>();
    const refresh = Promise.withResolvers<NativeChatProfileCatalog>();
    const id = "a".repeat(64);
    const catalog = {
      active: null,
      choices: [{ id, model: "Studio model", connection: "Provider" }],
      saved: [],
    };
    const profiles = vi.fn<NonNullable<DesktopNativeChat["profiles"]>>(
      async () => catalog
    );
    profiles
      .mockImplementationOnce(() => initial.promise)
      .mockImplementationOnce(() => retry.promise)
      .mockImplementationOnce(() => refresh.promise);
    const f = await setup({
      profiles,
      selection: async (target) => ({
        target,
        revision: 0,
        available: true,
        selection: { profileId: id, modelId: "studio", effort: "high" },
      }),
    });
    const loading = page.getByRole("status", { name: "Loading models…" });
    const picker = page.getByRole("combobox", { name: "Model connection" });
    await expect.element(loading).toBeVisible();
    await expect
      .element(page.getByText("Default model", { exact: true }))
      .not.toBeInTheDocument();
    await act(async () => userEvent.fill(f.composer, "Keep writing"));
    await act(async () => initial.reject(new Error("offline")));
    await click("Retry loading models");
    await expect.element(loading).toBeVisible();
    await act(async () => retry.resolve(catalog));
    await expect.element(picker).toHaveTextContent("Studio modelHigh");
    await act(async () => window.dispatchEvent(new Event("online")));
    expect(profiles).toHaveBeenCalledTimes(3);
    await expect.element(picker).toHaveTextContent("Studio modelHigh");
    await expect.element(loading).not.toBeInTheDocument();
    await act(async () => refresh.resolve(catalog));
    expect(f.composer.textContent).toBe("Keep writing");
  });

  it("restores Full access after a delayed read and keeps it visible during refresh", async () => {
    const pending = Promise.withResolvers<void>();
    let reopen = false;
    let notify: ((update: NativeChatUpdate) => void) | undefined;
    const permissionMode = vi.fn<
      NonNullable<DesktopNativeChat["permissionMode"]>
    >(async (sessionId) => {
      if (reopen) await pending.promise;
      return {
        sessionId,
        revision: 0,
        mode: reopen ? "full_access" : "restricted",
        available: ["restricted", "full_access"],
      };
    });
    const f = await setup({
      acceptsPermissionMode: async () => true,
      permissionMode,
      subscribe: async (_id, update) => {
        notify = update;
        return "subscription";
      },
    });
    const defaultAccess = page.getByRole("button", {
      name: "Access: Ask for approval",
    });
    const width = (element: Element) => element.getBoundingClientRect().width;
    await expect.element(defaultAccess).toBeVisible();
    const wideWidth = width(defaultAccess.element());
    f.container.style.width = "360px";
    const compactWidth = width(defaultAccess.element());
    expect(compactWidth).toBeLessThan(wideWidth);

    reopen = true;
    await f.render(f.second);
    const checking = page.getByRole("status", { name: "Checking access…" });
    await expect.element(checking).toBeVisible();
    expect(width(checking.element())).toBeCloseTo(compactWidth);
    f.container.style.removeProperty("width");
    expect(width(checking.element())).toBeCloseTo(wideWidth);
    await expect
      .element(page.getByRole("button", { name: "Access: Ask for approval" }))
      .not.toBeInTheDocument();
    expect(f.composer.isContentEditable).toBe(true);
    await act(async () => pending.resolve());
    const full = page.getByRole("button", { name: "Access: Full access" });
    await expect.element(full).toBeVisible();
    await expect.element(checking).not.toBeInTheDocument();
    await expect
      .element(page.getByText("Second saved request", { exact: true }))
      .toBeVisible();

    const refresh =
      Promise.withResolvers<Awaited<ReturnType<typeof permissionMode>>>();
    const reads = permissionMode.mock.calls.length;
    permissionMode.mockImplementationOnce(() => refresh.promise);
    await act(async () => notify?.({ kind: "resync" }));
    await expect.poll(() => permissionMode.mock.calls.length).toBe(reads + 1);
    await expect.element(full).toBeVisible();
    await expect.element(checking).not.toBeInTheDocument();
    await act(async () => refresh.reject(new Error("offline")));
    await click("Access: Access unknown");
    await click("Check access");
    await expect.element(full).toBeVisible();
  });
});

async function selectChat(title: string | null) {
  await click("Open chat list");
  if (title === null) await click("New chat");
  else await act(async () => page.getByRole("option", { name: title }).click());
  // Wait for the dialog to finish closing before checking composer focus.
  await expect
    .element(page.getByRole("dialog", { name: "Chat list" }))
    .not.toBeInTheDocument();
}

async function expectComposerFocus(composer: HTMLElement, text: string) {
  await expect.poll(() => composer.textContent).toBe(text);
  await expect.poll(() => document.activeElement).toBe(composer);
  expect(window.getSelection()?.isCollapsed).toBe(true);
  const range = document.createRange();
  range.selectNodeContents(composer);
  range.setEnd(
    window.getSelection()!.focusNode!,
    window.getSelection()!.focusOffset
  );
  expect(range.toString()).toBe(text);
}

it("shows a reopened chat's catalog title in the header and picker when the titler finishes", async () => {
  const f = await setup();
  const initial: NativeChatCatalogEntry = {
    ...f.entries.get(f.second)!,
    title: "First request excerpt",
    titleGenerationPending: true,
  };
  f.entries.set(f.second, initial);
  await selectChat("First request excerpt");
  await expect.element(page.getByTitle("First request excerpt")).toBeVisible();
  const transcript = vi.spyOn(f.bridge, "transcript");
  await click("Open chat list");
  await expect
    .element(page.getByRole("option", { name: initial.title! }))
    .toBeVisible();

  await click("Search chats");
  const palette = page.getByRole("dialog", { name: "Search chats" });
  await act(async () =>
    palette.getByPlaceholder("Search chats…").fill("Spring")
  );
  await expect
    .element(palette.getByText("No matches on this page."))
    .toBeVisible();

  f.entries.set(f.second, {
    ...initial,
    revision: initial.revision + 1,
    title: "Spring launch kit",
    titleGenerationPending: undefined,
  });
  await expect
    .element(palette.getByRole("option", { name: "Spring launch kit" }), {
      timeout: 5_000,
    })
    .toBeVisible();
  await act(async () => userEvent.keyboard("{Escape}"));
  await expect.element(page.getByTitle("Spring launch kit")).toBeVisible();
  expect(transcript).not.toHaveBeenCalled();
});

it("keeps background running and input indicators current after switching chats", async () => {
  const f = await setup();
  f.running.add(f.first);
  f.inputNeeded.add(f.first);
  await selectChat("Second chat");
  await expect.element(page.getByText("Second saved request")).toBeVisible();
  const load = vi.spyOn(f.bridge, "load");
  const transcript = vi.spyOn(f.bridge, "transcript");

  await click("Open chat list");
  const first = page.getByRole("option", { name: /First chat/ });
  const second = page.getByRole("option", { name: /Second chat/ });
  const indicator = (row: typeof first) =>
    row.getByRole("status", { name: "Running" });
  await expect.element(indicator(first)).toBeVisible();
  await expect.element(first.getByText("Input needed")).toBeVisible();
  await expect.element(indicator(second)).not.toBeInTheDocument();

  f.running.clear();
  await expect
    .element(indicator(first), { timeout: 5_000 })
    .not.toBeInTheDocument();
  await expect.element(first).toBeVisible();
  await expect.element(first.getByText("Input needed")).toBeVisible();
  f.inputNeeded.clear();
  await expect
    .element(first.getByText("Input needed"), { timeout: 5_000 })
    .not.toBeInTheDocument();
  await expect.element(second).toBeVisible();
  expect(load).not.toHaveBeenCalled();
  expect(transcript).not.toHaveBeenCalled();
});

describe("Native chat composer focus", () => {
  it("switches to a saved chat without reporting visibility through a detached session", async () => {
    let chat!: NativeChatController;
    const detached = new Set<string>();
    const stale: string[] = [];
    const visible = new Set<string>();
    const f = await setup(
      {
        detach: async (id) => {
          detached.add(id);
          visible.delete(id);
        },
        setPresented: async (id, presented) => {
          if (detached.has(id)) stale.push(id);
          if (presented) visible.add(id);
          else visible.delete(id);
        },
      },
      {
        bindCapturedInput(controller) {
          chat = controller;
          return () => {};
        },
      }
    );
    await expect.poll(() => [...visible]).toEqual([f.first]);
    // A source link in another window uses the focus path, outside a picker click.
    await act(async () => chat.focusChat(f.second));
    await expect.poll(() => [...visible]).toEqual([f.second]);
    expect(detached).toContain(f.first);
    expect(stale).toEqual([]);
  });

  it("focuses new chats and restored chat drafts at the end without remounting", async () => {
    const f = await setup();
    await expectComposerFocus(f.composer, "");
    await act(async () => userEvent.fill(f.composer, "First unsent draft"));
    await click("Open chat list");
    await act(async () => userEvent.keyboard("{Tab}"));
    await expect
      .element(page.getByRole("button", { name: "New chat" }))
      .toHaveFocus();
    await act(async () => userEvent.keyboard("{Enter}"));
    await expect
      .element(page.getByRole("dialog", { name: "Chat list" }))
      .not.toBeInTheDocument();
    await expectComposerFocus(f.composer, "");
    await act(async () => userEvent.fill(f.composer, "New unsent draft"));
    await selectChat(null);
    await expectComposerFocus(f.composer, "");
    await selectChat("Second chat");
    await expectComposerFocus(f.composer, "");
    await act(async () => userEvent.fill(f.composer, "Second unsent draft"));
    await selectChat("First chat");
    await expectComposerFocus(f.composer, "First unsent draft");
    await selectChat("Second chat");
    await expectComposerFocus(f.composer, "Second unsent draft");
    await selectChat("Second chat");
    await expectComposerFocus(f.composer, "Second unsent draft");
    expect(f.container.querySelector('[contenteditable="true"]')).toBe(
      f.composer
    );
    expect(f.bridge.submit).not.toHaveBeenCalled();
  });

  it("searches from a command dialog without shifting the chat list", async () => {
    const f = await setup();
    f.activityTimes.set(f.first, Date.now());
    f.activityTimes.set(f.second, 0);
    await selectChat("Second chat");
    const pending = Promise.withResolvers<NativeChatPage>();
    const catalog = await f.list(null);
    f.list.mockImplementationOnce(() => pending.promise);
    await click("Open chat list");

    const sidebar = page.getByRole("dialog", { name: "Chat list" });
    const sidebarNode = sidebar.element();
    const list = sidebar.getByRole("listbox", { name: "Chats" }).element();
    const second = sidebar
      .getByRole("option", { name: "Second chat" })
      .element();
    const searchButton = sidebar.getByRole("button", { name: "Search chats" });
    await Promise.all(
      sidebarNode.getAnimations().map((animation) => animation.finished)
    );
    const bounds = list.getBoundingClientRect().toJSON();
    const scrollTop = list.scrollTop;
    const divider = sidebarNode.querySelector('[data-slot="separator"]')!;
    expect(divider.getBoundingClientRect().left).toBeCloseTo(
      sidebarNode.getBoundingClientRect().left
    );
    expect(second.getAttribute("aria-selected")).toBe("true");

    await click("Search chats");
    const palette = page.getByRole("dialog", { name: "Search chats" });
    const search = palette.getByPlaceholder("Search chats…");
    await expect.element(search).toHaveFocus();
    expect(sidebarNode.contains(palette.element())).toBe(false);
    expect(list.getBoundingClientRect().toJSON()).toEqual(bounds);
    await act(async () => search.fill("First"));
    await act(async () => pending.resolve(catalog));
    await expect.element(search).toHaveFocus();
    await expect
      .element(palette.getByRole("option", { name: "First chat" }))
      .toBeVisible();
    await expect
      .element(palette.getByRole("option", { name: "Second chat" }))
      .not.toBeInTheDocument();
    expect(list.contains(second)).toBe(true);
    expect(list.getBoundingClientRect().toJSON()).toEqual(bounds);
    expect(list.scrollTop).toBe(scrollTop);

    await act(async () => userEvent.keyboard("{Escape}"));
    await expect.element(palette).not.toBeInTheDocument();
    await expect.element(searchButton).toHaveFocus();
    expect(list.getBoundingClientRect().toJSON()).toEqual(bounds);
    await expect
      .element(sidebar.getByText("Earlier", { exact: true }))
      .toBeVisible();

    await click("Search chats");
    await act(async () => search.fill("First"));
    await act(async () => userEvent.keyboard("{Enter}"));
    await expect.element(palette).not.toBeInTheDocument();
    await expect.element(sidebar).not.toBeInTheDocument();
    await expect.element(page.getByText("First saved request")).toBeVisible();
    await expectComposerFocus(f.composer, "");
  });

  it("uses the pane edge to dismiss the chat list over the header", async () => {
    const f = await setup();
    f.container.style.width = "360px";
    const trigger = page.getByRole("button", { name: "Open chat list" });
    const options = page
      .getByRole("button", { name: "Chat options" })
      .element();
    const underlying = options.getBoundingClientRect();
    const pane = f.container.getBoundingClientRect();
    await click("Open chat list");

    const dialog = page.getByRole("dialog", { name: "Chat list" });
    const cover = dialog.element().getBoundingClientRect();
    expect(cover.top).toBe(pane.top);
    expect(cover.width).toBe(pane.width);
    expect(cover.height).toBe(pane.height);
    const hit = document.elementFromPoint(
      underlying.x + underlying.width / 2,
      underlying.y + underlying.height / 2
    );
    expect(hit).toBe(
      page.getByRole("button", { name: "Close chat list" }).element()
    );
    await act(async () => (hit as HTMLElement).click());
    await expect.element(trigger).toHaveFocus();
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("gives the right edge to the vertical scroll container and still dismisses on click", async () => {
    const f = await setup();
    f.container.style.width = "360px";
    for (let index = 0; index < 40; index++) {
      const id = `saved-chat-${index}`;
      f.entries.set(id, {
        sessionId: id,
        revision: 0,
        title: `Saved chat ${index}`,
        archived: false,
      });
    }
    await click("Open chat list");
    const dialog = page.getByRole("dialog", { name: "Chat list" });
    const overlay = dialog.element();
    const list = dialog.getByRole("listbox", { name: "Chats" }).element();
    await Promise.all(
      overlay.getAnimations().map((animation) => animation.finished)
    );
    await expect
      .poll(() => list.scrollHeight)
      .toBeGreaterThan(list.clientHeight);

    const bounds = list.getBoundingClientRect();
    expect(bounds.right).toBeCloseTo(overlay.getBoundingClientRect().right);
    const x = bounds.right - 8;
    const y = bounds.top + 20;
    const hit = document.elementFromPoint(x, y)!;
    const scrollTarget = hit.closest('[role="listbox"]')!;
    expect(scrollTarget).toBe(list);
    scrollTarget.scrollBy(0, 100);
    expect(list.scrollTop).toBeGreaterThan(0);
    await act(async () =>
      (document.elementFromPoint(x, y) as HTMLElement).click()
    );
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("leaves saved chats unselected until keyboard navigation from New chat", async () => {
    const f = await setup();
    await selectChat(null);
    await expectComposerFocus(f.composer, "");
    await click("Open chat list");
    const list = page.getByRole("listbox", { name: "Chats" });
    const first = list.getByRole("option", { name: "First chat" });
    const second = list.getByRole("option", { name: "Second chat" });
    await expect.element(first).toBeVisible();
    for (const row of [first, second]) {
      await expect.element(row).not.toHaveAttribute("aria-current");
      await expect.element(row).toHaveAttribute("aria-selected", "false");
    }
    expect(getComputedStyle(first.element()).backgroundColor).toBe(
      "rgba(0, 0, 0, 0)"
    );
    await act(async () => {
      (list.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
    });
    await expect.element(list).toBeVisible();
    await act(async () => userEvent.keyboard("{ArrowDown}"));
    await expect.element(first).toHaveAttribute("aria-selected", "true");
    await expect.element(first).not.toHaveAttribute("aria-current");
    await act(async () => userEvent.keyboard("{Enter}"));
    await expect.element(list).not.toBeInTheDocument();
    await expect.element(page.getByText("First saved request")).toBeVisible();
    await click("Open chat list");
    await expect.element(first).toHaveAttribute("aria-current", "true");
    await expect.element(first).toHaveAttribute("aria-selected", "true");
  });

  it("highlights the keyboard-selected chat without outlining the list", async () => {
    await setup();
    await click("Open chat list");
    const list = page.getByRole("listbox", { name: "Chats" });
    await act(async () => {
      (list.element() as HTMLElement).focus();
      await userEvent.keyboard("{ArrowDown}");
    });
    await expect.element(list).toHaveFocus();
    expect(getComputedStyle(list.element()).outlineStyle).toBe("none");
    await expect
      .element(list.getByRole("option", { name: "Second chat" }))
      .toHaveAttribute("aria-selected", "true");
  });

  it("clears the pointer tint when leaving a chat row", async () => {
    await setup();
    await click("Open chat list");
    const current = page.getByRole("option", { name: "First chat" });
    const other = page.getByRole("option", { name: "Second chat" });
    const fill = () => getComputedStyle(other.element()).backgroundColor;
    const idleFill = fill();
    const currentFill = getComputedStyle(current.element()).backgroundColor;

    await userEvent.hover(other);
    expect(fill()).not.toBe(idleFill);
    await expect.element(other).toHaveAttribute("aria-selected", "false");
    await userEvent.hover(page.getByRole("button", { name: "Search chats" }));
    expect(fill()).toBe(idleFill);
    expect(getComputedStyle(current.element()).backgroundColor).toBe(
      currentFill
    );
  });

  it("offers chat actions on a hovered row and applies them to that chat", async () => {
    const markRead = vi
      .fn<NonNullable<DesktopNativeChat["setReadState"]>>()
      .mockResolvedValue();
    const openWindow = vi.fn<NonNullable<DesktopNativeChat["openWindow"]>>();
    const f = await setup(
      { setReadState: markRead, openWindow },
      { allowChatWindow: true }
    );
    f.entries.set(f.second, {
      ...f.entries.get(f.second)!,
      readState: { unread: false, revision: 1, replyId: null },
    });
    await click("Open chat list");
    const list = page.getByRole("dialog", { name: "Chat list" });
    const first = page.getByRole("option", { name: "First chat" });
    const second = page.getByRole("option", { name: "Second chat" });
    const firstOptions = page.getByRole("button", {
      name: "Options for First chat",
    });
    const secondOptions = page.getByRole("button", {
      name: "Options for Second chat",
    });
    expect(getComputedStyle(secondOptions.element()).opacity).toBe("0");
    await userEvent.hover(first);
    await expect
      .poll(() => getComputedStyle(firstOptions.element()).opacity)
      .toBe("1");
    await click("Options for First chat");
    await expect
      .element(page.getByRole("menu", { name: "Options for First chat" }))
      .toHaveAttribute("data-side", "right");
    await expect
      .element(page.getByRole("menuitem", { name: "Pop out chat" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("menuitem", { name: "Archive" }))
      .toBeVisible();
    await act(async () => userEvent.keyboard("{Escape}"));

    await userEvent.hover(second);
    await expect
      .poll(() => getComputedStyle(secondOptions.element()).opacity)
      .toBe("1");
    await click("Options for Second chat");
    await act(async () =>
      page.getByRole("menuitem", { name: "Mark as unread" }).click()
    );
    expect(markRead).toHaveBeenCalledExactlyOnceWith(f.second, {
      kind: "markUnread",
    });
    await expect.element(list).toBeVisible();
    await expect.element(first).toHaveAttribute("aria-current", "true");

    await act(async () => {
      (secondOptions.element() as HTMLButtonElement).focus();
      await userEvent.keyboard("{Enter}");
    });
    await act(async () =>
      page.getByRole("menuitem", { name: "Rename" }).click()
    );
    const input = page.getByRole("textbox", { name: "Chat title" });
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("Second chat");
    await expect.element(list).not.toBeInTheDocument();
  });

  it("eases chat titles at both ends and scrolls at the same speed between them", async () => {
    const f = await setup();
    f.container.style.width = "360px";
    const title = "Draw something on a blank canvas and add color to the edges";
    const longerTitle = `${title} before adding the finishing touches`;
    f.entries.set(f.first, { ...f.entries.get(f.first)!, title: longerTitle });
    f.entries.set(f.second, { ...f.entries.get(f.second)!, title });
    await click("Open chat list");

    const row = page.getByRole("option", { name: title, exact: true });
    const text = row.getByText(title, { exact: true });
    await expect.element(text).toBeVisible();
    const label = text.element();
    const clip = label.parentElement!;
    expect(label.scrollWidth).toBeGreaterThan(clip.clientWidth);
    expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
    expect(getComputedStyle(label).maskImage).toBe("none");

    await userEvent.hover(row);
    const animation = label.getAnimations()[0]!;
    animation.pause();
    const { delay = 0 } = animation.effect!.getTiming();
    const offsetAt = (time: number) => {
      animation.currentTime = time;
      return (
        clip.getBoundingClientRect().left - label.getBoundingClientRect().left
      );
    };
    expect(offsetAt(delay + 100)).toBeLessThan(4);
    expect(offsetAt(delay + 200)).toBeCloseTo(8);
    const sampleTime = delay + 500;
    const offset = offsetAt(sampleTime);
    expect(getComputedStyle(label).maskImage).toContain("linear-gradient");
    expect(offset - offsetAt(delay + 400)).toBeCloseTo(8);
    expect(label.getBoundingClientRect().right).toBeGreaterThan(
      clip.getBoundingClientRect().right
    );
    const travel =
      label.getBoundingClientRect().width - clip.getBoundingClientRect().width;
    const endTime = delay + (travel + 8) / 0.08;
    const nearEnd = offsetAt(endTime);
    expect(offsetAt(endTime + 100) - nearEnd).toBeGreaterThan(0);
    expect(offsetAt(endTime + 100) - nearEnd).toBeLessThan(8);
    expect(offsetAt(endTime + 500)).toBeCloseTo(travel, 0);
    expect(label.getBoundingClientRect().right).toBeCloseTo(
      clip.getBoundingClientRect().right
    );
    expect(label.getBoundingClientRect().left).toBeLessThan(
      clip.getBoundingClientRect().left
    );

    const longerRow = page.getByRole("option", {
      name: longerTitle,
      exact: true,
    });
    await userEvent.hover(longerRow);
    const longerLabel = longerRow
      .getByText(longerTitle, { exact: true })
      .element();
    expect(longerLabel.scrollWidth).toBeGreaterThan(label.scrollWidth);
    const longerAnimation = longerLabel.getAnimations()[0]!;
    longerAnimation.pause();
    longerAnimation.currentTime = sampleTime;
    expect(
      longerLabel.parentElement!.getBoundingClientRect().left -
        longerLabel.getBoundingClientRect().left
    ).toBeCloseTo(offset);

    await userEvent.hover(page.getByRole("button", { name: "Search chats" }));
    expect(getComputedStyle(longerLabel).maskImage).toBe("none");
    expect(longerLabel.getBoundingClientRect().left).toBeCloseTo(
      longerLabel.parentElement!.getBoundingClientRect().left
    );
  });

  it("brings the chat list into focus on open and keeps the backdrop visible longer on dismissal", async () => {
    await setup();
    await click("Open chat list");
    const dialog = page.getByRole("dialog", { name: "Chat list" }).element();
    const foreground = dialog.querySelector("[cmdk-root]")!.parentElement!;
    const backdrop = dialog.querySelector(
      '[aria-hidden="true"] > span:last-child'
    )!;
    const [enter] = dialog.getAnimations();
    enter.pause();
    enter.currentTime = 0;
    expect(getComputedStyle(foreground).filter).toBe("blur(12px)");
    enter.currentTime = 90;
    const radius = Number.parseFloat(
      getComputedStyle(foreground).filter.slice(5)
    );
    expect(radius).toBeGreaterThan(0);
    expect(radius).toBeLessThan(12);
    enter.finish();
    expect(getComputedStyle(foreground).filter).toBe("blur(0px)");
    expect(getComputedStyle(backdrop).backdropFilter).toBe("blur(36px)");

    dialog.style.setProperty("--chat-list-swipe-progress", "0.5");
    expect(Number(getComputedStyle(foreground).opacity)).toBeCloseTo(0.5);
    expect(Number(getComputedStyle(backdrop).opacity)).toBeCloseTo(0.75);

    dialog.style.setProperty("--chat-list-swipe-progress", "1");
    expect(getComputedStyle(backdrop).opacity).toBe("0");
  });

  it("previews a swipe to open and commits only when the scroll ends", async () => {
    const f = await setup();
    f.container.style.width = "640px";
    const surface = page.getByTestId("workspace-native-chat").element();
    const dialog = page.getByRole("dialog", { name: "Chat list" });
    const preview = () =>
      surface.querySelector<HTMLElement>("[data-swipe-preview]");
    const spacer = surface.querySelector<HTMLElement>(
      `:scope > .${layout.chatListSwipeSpacer}`
    )!;
    const width = spacer.offsetWidth;
    expect(width).toBeGreaterThan(0);

    // Unrelated overflow can extend the scroll range without changing the layout column.
    const overflow = document.createElement("div");
    overflow.style.cssText =
      "position:absolute;inset-inline-start:100%;inline-size:36rem;block-size:1px;pointer-events:none";
    surface.append(overflow);
    expect(surface.scrollWidth - surface.clientWidth).toBeGreaterThan(width);

    await userEvent.click(f.composer);
    expect(surface.scrollLeft).toBe(width);
    const left = f.composer.getBoundingClientRect().left;

    const wheel = (deltaX: number, deltaY = 0, ctrlKey = false) =>
      f.composer.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, deltaX, deltaY, ctrlKey })
      );
    const move = (distance: number) => {
      flushSync(() => {
        surface.scrollLeft = width - distance;
        surface.dispatchEvent(new Event("scroll"));
      });
      expect(f.composer.getBoundingClientRect().left).toBeCloseTo(left, 0);
    };
    const end = () => surface.dispatchEvent(new Event("scrollend"));

    // Vertical scroll and pinch input cannot arm the drawer.
    wheel(-5, 20);
    wheel(-100, 0, true);
    move(20);
    expect(preview()).toBeNull();
    end();

    const shortOfHalfway = Math.ceil(width / 2) - 1;
    wheel(-shortOfHalfway);
    move(shortOfHalfway);
    expect(preview()?.inert).toBe(true);
    const contentWidth = preview()!
      .querySelector(`.${layout.chatListPanel}`)!
      .getBoundingClientRect().width;
    const halfway = Math.ceil(contentWidth / 2);
    expect(width).toBeCloseTo(contentWidth, 0);
    expect(
      Number(
        getComputedStyle(surface).getPropertyValue(
          "--chat-list-opening-progress"
        )
      )
    ).toBeCloseTo(shortOfHalfway / width);
    expect(f.composer).toBe(document.activeElement);
    end();
    await vi.waitFor(() => expect(preview()).toBeNull());
    expect(f.composer).toBe(document.activeElement);

    wheel(-120);
    move(width);
    expect(preview()?.inert).toBe(true);
    move(90);
    expect(
      Number(
        getComputedStyle(surface).getPropertyValue(
          "--chat-list-opening-progress"
        )
      )
    ).toBeCloseTo(90 / width);
    move(0);
    end();
    await vi.waitFor(() => expect(preview()).toBeNull());

    // A single scroll sample starts at zero velocity. Release at the midpoint
    // of the rendered content column in both directions.
    wheel(-halfway);
    move(halfway);
    end();
    await expect.element(dialog).toBeVisible();
    expect(f.composer).toBe(document.activeElement);
    const scrollArea = page.getByRole("listbox", { name: "Chats" }).element();
    expect(scrollArea.getBoundingClientRect().width).toBeGreaterThan(
      contentWidth
    );
    dialog.element().scrollLeft = halfway;
    await expect.element(dialog).not.toBeInTheDocument();
    expect(f.composer).toBe(document.activeElement);
  });

  it("starts a fresh swipe after the list button takes over a swipe preview", async () => {
    const f = await setup();
    f.container.style.width = "360px";
    const surface = page.getByTestId("workspace-native-chat").element();
    const dialog = page.getByRole("dialog", { name: "Chat list" });
    const trigger = page.getByRole("button", { name: "Open chat list" });
    const width = surface.scrollWidth - surface.clientWidth;
    const swipe = (distance: number) =>
      flushSync(() => {
        surface.dispatchEvent(new WheelEvent("wheel", { deltaX: -distance }));
        surface.scrollLeft = width - distance;
        surface.dispatchEvent(new Event("scroll"));
      });

    const conversation = surface.querySelector<HTMLElement>(
      `.${layout.chatListSwipeViewport}`
    )!;
    conversation.inert = true;
    swipe(Math.round(width * 0.6));
    expect(surface.querySelector("[data-swipe-preview]")).toBeNull();
    surface.dispatchEvent(new Event("scrollend"));
    conversation.inert = false;

    swipe(Math.round(width * 0.6));
    expect(surface.querySelector("[data-swipe-preview]")).not.toBeNull();
    await act(async () => {
      flushSync(() => (trigger.element() as HTMLButtonElement).click());
      surface.dispatchEvent(new Event("scrollend"));
    });
    await expect.element(dialog).toBeVisible();
    await act(async () => userEvent.keyboard("{Escape}"));
    await expect.element(dialog).not.toBeInTheDocument();

    swipe(10);
    expect(
      Number(
        getComputedStyle(surface).getPropertyValue(
          "--chat-list-opening-progress"
        )
      )
    ).toBeCloseTo(10 / width);
    surface.dispatchEvent(new Event("scrollend"));
    await vi.waitFor(() =>
      expect(surface.querySelector("[data-swipe-preview]")).toBeNull()
    );
  });

  it("catches an opening chat list with a second wheel gesture", async () => {
    const f = await setup();
    f.container.style.width = "360px";
    const surface = page.getByTestId("workspace-native-chat").element();
    const dialog = page.getByRole("dialog", { name: "Chat list" });
    const preview = () => surface.querySelector("[data-swipe-preview]");
    const width = surface.scrollWidth - surface.clientWidth;
    const distance = Math.round(width * 0.6);
    const displayed = () =>
      Number(
        getComputedStyle(surface).getPropertyValue(
          "--chat-list-opening-progress"
        )
      ) * width;
    const wheel = (deltaX: number) =>
      f.composer.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, deltaX })
      );
    const move = (offset: number) => {
      surface.scrollLeft = offset;
      surface.dispatchEvent(new Event("scroll"));
    };
    const end = () => surface.dispatchEvent(new Event("scrollend"));

    await userEvent.click(f.composer);
    flushSync(() => {
      wheel(-distance);
      move(width - distance);
      end();
    });
    const opening = surface
      .getAnimations()
      .find((animation) => animation instanceof CSSTransition)!;
    opening.pause();
    opening.currentTime = 60;
    const beforeCatch = displayed();
    expect(beforeCatch).toBeGreaterThan(distance);
    expect(beforeCatch).toBeLessThan(width);

    wheel(8);
    expect(opening.playState).toBe("idle");
    expect(surface.scrollLeft).toBeCloseTo(width - beforeCatch, 0);
    expect(displayed()).toBeCloseTo(beforeCatch);
    surface.dispatchEvent(new Event("scroll"));
    end();
    expect(surface.dataset.swipeOpeningSettling).toBeUndefined();

    move(surface.scrollLeft + 8);
    expect(displayed()).toBeCloseTo(beforeCatch - 8, 0);
    end();
    await vi.waitFor(() => expect(preview()).toBeNull());
    await expect.element(dialog).not.toBeInTheDocument();
    expect(surface.scrollLeft).toBe(width);
    expect(document.activeElement).toBe(f.composer);
  });

  it("moves the chat list through partial positions during a Chromium scroll gesture", async () => {
    await setup();
    const surface = page.getByTestId("workspace-native-chat").element();
    const trigger = page.getByRole("button", { name: "Open chat list" });
    const message = page
      .getByText("First saved request", { exact: true })
      .element();
    const box = message.getBoundingClientRect();
    const frame = window.frameElement?.getBoundingClientRect();
    const samples: {
      scrollLeft: number;
      panelLeft: number;
      expanded: boolean;
    }[] = [];
    let animationFrame: number;
    const sample = () => {
      const panel = surface.querySelector(
        `[data-swipe-preview] .${layout.chatListPanel}`
      );
      if (panel && !surface.hasAttribute("data-swipe-opening-settling")) {
        samples.push({
          scrollLeft: surface.scrollLeft,
          panelLeft:
            panel.getBoundingClientRect().left -
            surface.getBoundingClientRect().left,
          expanded: trigger.element().getAttribute("aria-expanded") === "true",
        });
      }
      animationFrame = requestAnimationFrame(sample);
    };
    animationFrame = requestAnimationFrame(sample);
    try {
      await (cdp() as CDPSession).send("Input.synthesizeScrollGesture", {
        x: (frame?.left ?? 0) + box.left + box.width / 2,
        y: (frame?.top ?? 0) + box.top + box.height / 2,
        xDistance: Math.round(
          (surface.scrollWidth - surface.clientWidth) * 0.6
        ),
        speed: 300,
        gestureSourceType: "mouse",
        preventFling: true,
      });
      await expect
        .element(page.getByRole("dialog", { name: "Chat list" }))
        .toBeVisible();
    } finally {
      cancelAnimationFrame(animationFrame);
    }
    expect(
      new Set(samples.map(({ panelLeft }) => Math.round(panelLeft))).size
    ).toBeGreaterThan(3);
    for (const { scrollLeft, panelLeft, expanded } of samples) {
      expect(expanded).toBe(false);
      expect(scrollLeft).toBeGreaterThan(0);
      expect(panelLeft).toBeCloseTo(-scrollLeft, 0);
    }
  });

  it("tracks the horizontal scroll offset and commits dismissal on scrollend", async () => {
    const f = await setup();
    f.container.style.width = "360px";
    await click("Open chat list");
    const dialog = page.getByRole("dialog", { name: "Chat list" });
    const overlay = dialog.element();
    const list = page.getByRole("listbox", { name: "Chats" }).element();
    await Promise.all(overlay.getAnimations().map((a) => a.finished));
    const origin = list.getBoundingClientRect().left;
    const width = overlay.scrollWidth - overlay.clientWidth;
    expect(width).toBeCloseTo(overlay.clientWidth * 0.8, 0);
    const move = (x: number) => {
      overlay.scrollLeft = x;
      overlay.dispatchEvent(new Event("scroll"));
      expect(list.getBoundingClientRect().left).toBeCloseTo(origin - x, 0);
    };
    move(width);
    move(20);
    // Let Chromium deliver scrollend and finish restoring after the reversal.
    await vi.waitFor(() => {
      expect(overlay.scrollLeft).toBe(0);
      expect(overlay.hasAttribute("data-swipe-settling")).toBe(false);
      expect(list.getBoundingClientRect().left).toBeCloseTo(origin, 0);
    });
    // A fresh scroll past the threshold dismisses without focusing the trigger.
    const trigger = page
      .getByRole("button", { name: "Open chat list" })
      .element();
    const focus = vi.fn<() => void>();
    trigger.addEventListener("focus", focus);
    overlay.scrollLeft = Math.round(width * 0.6);
    await expect.element(dialog).not.toBeInTheDocument();
    await new Promise(requestAnimationFrame);
    expect(focus).not.toHaveBeenCalled();
  });

  it("catches a closing chat list with a second wheel gesture", async () => {
    const f = await setup();
    f.container.style.width = "360px";
    await click("Open chat list");
    const dialog = page.getByRole("dialog", { name: "Chat list" }).element();
    await Promise.all(dialog.getAnimations().map((a) => a.finished));
    const closing = new Promise<CSSTransition>((resolve) => {
      dialog.addEventListener(
        "transitionrun",
        () => {
          const transition = dialog
            .getAnimations()
            .find((a) => a instanceof CSSTransition)!;
          transition.pause();
          transition.currentTime = 60;
          resolve(transition);
        },
        { once: true }
      );
    });
    const width = dialog.scrollWidth - dialog.clientWidth;
    const distance = Math.round(width * 0.6);
    dialog.scrollLeft = distance;
    const transition = await closing;
    const displayed =
      Number(
        getComputedStyle(dialog).getPropertyValue("--chat-list-swipe-progress")
      ) * width;
    expect(displayed).toBeGreaterThan(distance);
    dialog.dispatchEvent(
      new WheelEvent("wheel", { deltaX: -80, bubbles: true })
    );
    expect(dialog.scrollLeft).toBeCloseTo(displayed, 0);
    // Chromium can deliver a scrollend for the programmatic rebase first.
    dialog.dispatchEvent(new Event("scroll"));
    dialog.dispatchEvent(new Event("scrollend"));
    expect(dialog.dataset.swipeSettling).toBeUndefined();
    // Apply the scroll offset that the reverse gesture reaches on release.
    dialog.scrollLeft = 0;
    await vi.waitFor(() => {
      expect(transition.playState).toBe("idle");
      expect(dialog.scrollLeft).toBe(0);
      expect(dialog.dataset.swipeSettling).toBeUndefined();
      expect(dialog.dataset.state).toBe("open");
    });
  });

  it("dismisses with a drag from the empty edge and leaves vertical drags alone", async () => {
    const f = await setup();
    f.container.style.width = "360px";
    await click("Open chat list");
    const dialog = page.getByRole("dialog", { name: "Chat list" });
    const overlay = dialog.element();
    await Promise.all(
      overlay.getAnimations().map((animation) => animation.finished)
    );
    const list = dialog.getByRole("listbox", { name: "Chats" });
    const bounds = list.element().getBoundingClientRect();
    const gutter = page.elementLocator(
      document.elementFromPoint(bounds.right - 8, bounds.top + 60)!
    );
    const sourcePosition = { x: 35, y: 60 };

    await act(async () =>
      userEvent.dragAndDrop(gutter, dialog, {
        sourcePosition,
        targetPosition: { x: 340, y: 200 },
      })
    );
    expect(overlay.getAttribute("data-state")).toBe("open");

    await act(async () =>
      userEvent.dragAndDrop(gutter, dialog, {
        sourcePosition,
        targetPosition: { x: 130, y: 100 },
      })
    );
    await expect.element(dialog).not.toBeInTheDocument();
  });
});

async function archiveChat() {
  await click("Chat options");
  await act(async () =>
    page.getByRole("menuitem", { name: "Archive", exact: true }).click()
  );
}

async function setupArchiveUndo() {
  const undoArchive = vi.fn<NonNullable<DesktopNativeChat["undoArchive"]>>();
  const f = await setup({ undoArchive });
  const receipt = "archive-receipt";
  f.organize.mockImplementationOnce(async (sessionId, change) => {
    const saved = { ...change, sessionId, revision: 1 };
    f.entries.set(sessionId, saved);
    return { ...saved, archiveUndo: receipt };
  });
  const restore = async () => {
    const entry = f.entries.get(f.first)!;
    f.entries.set(f.first, { ...entry, archived: false, revision: 2 });
  };
  undoArchive.mockImplementation(restore);
  return { ...f, undoArchive, receipt, restore };
}

describe("Native chat archive navigation", () => {
  it("opens a focused new draft after confirmation without creating a session and keeps the archived draft", async () => {
    const draftReady = Promise.withResolvers<void>();
    const f = await setup({
      selection: async (target) => {
        if ("draftId" in target) await draftReady.promise;
        return {
          target,
          revision: 0,
          available: true,
          selection: {
            profileId: null,
            modelId: "test-model",
            effort: "medium",
          },
        };
      },
    });
    await act(async () =>
      userEvent.fill(f.composer, "Keep my archived chat draft")
    );
    await archiveChat();
    await expect
      .element(page.getByText("Chat archived", { exact: true }))
      .toBeVisible();
    await act(async () => draftReady.resolve());
    await expectComposerFocus(f.composer, "");
    await expect
      .element(page.getByText("First saved request", { exact: true }))
      .not.toBeInTheDocument();
    expect(f.entries.get(f.first)?.archived).toBe(true);
    expect(f.bridge.create).not.toHaveBeenCalled();
    expect(f.bridge.createFromDraft).not.toHaveBeenCalled();
    expect(f.bridge.submit).not.toHaveBeenCalled();

    await f.render(f.second);
    await expect
      .element(page.getByText("Second saved request", { exact: true }))
      .toBeVisible();
    // The toast still targets the archived chat after opening another chat.
    await click("View");
    await expect
      .element(page.getByText("First saved request", { exact: true }))
      .toBeVisible();
    await expectComposerFocus(f.composer, "Keep my archived chat draft");
  });

  it("reopens the chat Undo restored from an empty replacement draft", async () => {
    const f = await setupArchiveUndo();

    await archiveChat();
    await expectComposerFocus(f.composer, "");
    await expect
      .element(page.getByRole("button", { name: "View" }))
      .toBeVisible();
    const view = page
      .getByRole("button", { name: "View", exact: true })
      .element();
    const undo = page
      .getByRole("button", { name: "Undo", exact: true })
      .element();
    const gap =
      undo.getBoundingClientRect().left - view.getBoundingClientRect().right;
    expect(gap).toBeGreaterThan(0);
    expect(gap).toBeLessThanOrEqual(8);
    await click("Undo");

    expect(f.undoArchive).toHaveBeenCalledExactlyOnceWith(f.receipt);
    expect(f.entries.get(f.first)?.archived).toBe(false);
    await expect
      .element(page.getByText("First saved request", { exact: true }))
      .toBeVisible();
    expect(f.bridge.create).not.toHaveBeenCalled();
    expect(f.bridge.submit).not.toHaveBeenCalled();
  });

  it("restores the archive without interrupting a new draft with text", async () => {
    const f = await setupArchiveUndo();
    await archiveChat();
    await expectComposerFocus(f.composer, "");
    await act(async () => userEvent.fill(f.composer, "Keep the new draft"));
    await click("Undo");

    expect(f.entries.get(f.first)?.archived).toBe(false);
    expect(f.composer.textContent).toBe("Keep the new draft");
    await expect
      .element(page.getByText("First saved request", { exact: true }))
      .not.toBeInTheDocument();
    await act(async () => userEvent.fill(f.composer, ""));
  });

  it("restores the archive without interrupting a chat opened while Undo is in flight", async () => {
    const f = await setupArchiveUndo();
    const response = Promise.withResolvers<void>();
    f.undoArchive.mockImplementationOnce(async () => {
      await response.promise;
      await f.restore();
    });
    await archiveChat();
    await click("Undo");
    await f.render(f.second);
    await expect
      .element(page.getByText("Second saved request", { exact: true }))
      .toBeVisible();

    await act(async () => response.resolve());

    expect(f.undoArchive).toHaveBeenCalledExactlyOnceWith(f.receipt);
    expect(f.entries.get(f.first)?.archived).toBe(false);
    await expect
      .element(page.getByText("Second saved request", { exact: true }))
      .toBeVisible();
  });

  it("keeps the current chat and shows no success toast when archive is refused", async () => {
    const f = await setup();
    f.organize.mockRejectedValueOnce(new Error("archive_refused"));
    await archiveChat();
    await expect
      .element(
        page.getByText("Couldn't confirm the change. Try again.", {
          exact: true,
        })
      )
      .toBeVisible();
    await expect
      .element(page.getByText("First saved request", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByText("Chat archived", { exact: true }))
      .not.toBeInTheDocument();
    expect(f.entries.get(f.first)?.archived).toBe(false);
    expect(f.bridge.create).not.toHaveBeenCalled();
    expect(f.bridge.createFromDraft).not.toHaveBeenCalled();
  });

  it("does not redirect a different chat when an old archive response arrives", async () => {
    const f = await setup();
    const pending = Promise.withResolvers<NativeChatCatalogEntry>();
    f.organize.mockImplementationOnce(() => pending.promise);
    await archiveChat();
    // Another navigation can select a chat while its archive request is pending.
    await f.render(f.second);
    await expect
      .element(page.getByText("Second saved request", { exact: true }))
      .toBeVisible();
    await expectComposerFocus(f.composer, "");
    await act(async () => userEvent.fill(f.composer, "Keep working here"));
    await act(async () =>
      pending.resolve({
        ...f.entries.get(f.first)!,
        archived: true,
        revision: 1,
      })
    );
    await expect
      .element(page.getByText("Second saved request", { exact: true }))
      .toBeVisible();
    expect(f.composer.textContent).toBe("Keep working here");
    await expect
      .element(page.getByText("Chat archived", { exact: true }))
      .not.toBeInTheDocument();
    expect(f.bridge.create).not.toHaveBeenCalled();
    expect(f.bridge.createFromDraft).not.toHaveBeenCalled();
  });
});

describe("Find in chat", () => {
  const modifier = /Mac/.test(navigator.platform) ? "Meta" : "Control";
  const shortcut = () =>
    act(async () => userEvent.keyboard(`{${modifier}>}f{/${modifier}}`));
  const bar = page.getByRole("search", { name: "Find in chat" });
  const input = bar.getByRole("textbox", { name: "Find in chat" });
  const current = () =>
    Array.from(CSS.highlights.get("grida-chat-current") ?? [], String);

  const highlighted = () =>
    Array.from(CSS.highlights.get("grida-chat-current") ?? [])[0] as
      | Range
      | undefined;

  it("jumps across nine pages without mounting skipped messages or reading them twice", async () => {
    let invalidate!: () => void;
    const receipt = vi.fn<NonNullable<DesktopNativeChat["setReadState"]>>();
    const read = vi.fn<NonNullable<DesktopNativeChat["transcriptPage"]>>(
      async (_, before) => {
        const n = Number(before ?? "0");
        return {
          view: 1,
          older: n < 8 ? String(n + 1) : null,
          messages: Array.from({ length: 32 }, (_, i) => ({
            role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
            text:
              n === 0 && i === 0
                ? "First saved request"
                : n === 8 && i === 0
                  ? "Earliest annotation"
                  : "A **message** about design, under revision " +
                    (n * 32 + i),
            messageId: String(n * 32 + i),
          })),
        };
      }
    );
    const f = await setup({
      transcriptPage: read,
      observeCatalog: async (notify) => {
        invalidate = notify;
        return () => {};
      },
      setReadState: receipt,
    });
    await act(async () => f.composer.focus());
    await shortcut();
    await act(async () => input.fill("unknown"));
    await expect
      .element(bar.getByRole("status"), { timeout: 5000 })
      .toHaveTextContent("No matches");
    const rendered = () =>
      f.container.querySelectorAll("[data-transcript-text]").length;
    expect(rendered()).toBe(32);
    expect(read).toHaveBeenCalledTimes(9);
    await act(async () => input.fill("Earliest"));
    await expect.poll(current, { timeout: 6000 }).toEqual(["Earliest"]);
    // Allow extra groups to enter the viewport on taller screens.
    expect(rendered()).toBeLessThan(96);
    expect(
      f.container.querySelector('[data-transcript-text="120"]')
    ).toBeNull();
    // A newer reply becomes unread while the reader is in older history.
    // Neither searching nor restoring focus should acknowledge it offscreen.
    await act(async () => {
      f.entries.set(f.first, {
        ...f.entries.get(f.first)!,
        readState: { replyId: "31", unread: true, revision: 2 },
      });
      invalidate();
    });
    await act(async () => input.fill("revision 120"));
    await expect.poll(current).toEqual(["revision 120"]);
    const view = f.container.querySelector<HTMLElement>(
      '[role="log"] [data-slot="scroll-area-viewport"]'
    )!;
    await expect
      .poll(() => {
        const range = highlighted()!.getBoundingClientRect();
        return (
          range.top >= bar.element().getBoundingClientRect().bottom &&
          range.bottom <= view.getBoundingClientRect().bottom
        );
      })
      .toBe(true);
    await act(async () => userEvent.keyboard("{Escape}"));
    expect(
      f.container.querySelector('[data-transcript-text="120"]')
    ).not.toBeNull();
    // Ordinary scrolling can read through the gap after closing Find.
    const count = rendered();
    await act(async () => {
      view.scrollTop = view.scrollHeight * 0.75;
    });
    await expect.poll(rendered).toBeGreaterThan(count);
    expect(read).toHaveBeenCalledTimes(9);
    expect(receipt).not.toHaveBeenCalled();
  }, 15000);

  it("keeps a long paste searchable without creating a live range for every occurrence", async () => {
    const f = await setup(
      {
        transcript: async () => [
          { messageId: "paste", role: "user", text: "word ".repeat(10000) },
        ],
      },
      { waitForHistory: false }
    );
    await expect
      .element(page.getByRole("button", { name: "Show more" }))
      .toBeVisible();
    await act(async () => f.composer.focus());
    await shortcut();
    await act(async () => input.fill("word"));
    await expect.poll(current).toEqual(["word"]);
    const count = bar.getByRole("status");
    await expect.element(count).toHaveTextContent("1 / 10000 results");
    await act(async () => userEvent.keyboard("{Shift>}{Enter}{/Shift}"));
    await expect.element(count).toHaveTextContent("10000 / 10000 results");
    await expect.poll(() => highlighted()?.startOffset).toBe(49995);
    expect(CSS.highlights.get("grida-chat-find")!.size).toBeLessThan(2000);
  });

  it("distinguishes failed history from a miss and honors Previous while retrying", async () => {
    const response = Promise.withResolvers<void>();
    const read = vi.fn<NonNullable<DesktopNativeChat["transcriptPage"]>>();
    read
      .mockResolvedValueOnce({
        view: 1,
        older: "cursor",
        messages: [
          { messageId: "request", role: "user", text: "First saved request" },
          {
            messageId: "notes",
            role: "assistant",
            text: "Line.\n\n".repeat(60) + "Recent match.",
          },
        ],
      })
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => {
        await response.promise;
        return {
          view: 1,
          older: null,
          messages: [
            { messageId: "old", role: "user", text: "Earlier MATCH." },
          ],
        };
      });
    const f = await setup({ transcriptPage: read });
    await act(async () => f.composer.focus());
    await shortcut();
    await act(async () => input.fill("missing"));
    const status = bar.getByRole("status");
    await expect.element(status).toHaveTextContent("Search incomplete");
    await act(async () => input.fill("match"));
    await expect.element(status).toHaveTextContent("1 / 1 · Incomplete");
    await act(async () => bar.getByRole("button", { name: "Retry" }).click());
    await expect.element(input).toHaveFocus();
    await expect.element(status).toHaveTextContent("Searching");
    await click("Previous match");
    await act(async () => response.resolve());
    await expect.element(status).toHaveTextContent("1 / 2 results");
    await expect.poll(current).toEqual(["MATCH"]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("scans older messages without mounting misses and reveals a distant hit under Worked", async () => {
    const earlier = Promise.withResolvers<void>();
    const read = vi.fn<NonNullable<DesktopNativeChat["transcriptPage"]>>(
      async (_, before) => {
        if (!before)
          return {
            view: 1,
            older: "earlier",
            messages: [
              {
                messageId: "recent",
                role: "user",
                text: "First saved request",
              },
              {
                messageId: "notes",
                role: "assistant",
                text: Array.from({ length: 60 }, (_, i) => "Note " + i).join(
                  "\n\n"
                ),
              },
            ],
          };
        await earlier.promise;
        return {
          view: 1,
          older: null,
          turns: [
            {
              turnId: "past",
              status: "succeeded",
              startedAtMs: 1000,
              settledAtMs: 4000,
            },
          ],
          messages: [
            {
              messageId: "old",
              role: "user",
              turnId: "past",
              text: "Older request",
            },
            {
              messageId: "hidden",
              role: "assistant",
              turnId: "past",
              phase: "progress",
              text: "Visit the **museum** today.",
            },
            {
              messageId: "answer",
              role: "assistant",
              turnId: "past",
              phase: "answer",
              text: "Finished.",
            },
          ],
        };
      }
    );
    const f = await setup({ transcriptPage: read });
    const view = f.container.querySelector<HTMLElement>(
      '[role="log"] [data-slot="scroll-area-viewport"]'
    )!;
    await expect.poll(() => view.scrollTop).toBeGreaterThan(700);
    await act(async () => f.composer.focus());
    await shortcut();
    await act(async () => input.fill("absent"));
    const status = bar.getByRole("status");
    await expect
      .element(status)
      .toHaveTextContent("Searching earlier messages");
    await expect.poll(() => read.mock.calls.length).toBe(2);
    const top = view.scrollTop;
    await act(async () => earlier.resolve());
    await expect.element(status).toHaveTextContent("No matches");
    expect(view.scrollTop).toBe(top);
    expect(view.querySelectorAll("[data-transcript-text]")).toHaveLength(2);
    await act(async () => input.fill("museum"));
    await expect.poll(current).toEqual(["museum"]);
    await expect.element(status).toHaveTextContent("1 / 1 result");
    await expect
      .poll(() => highlighted()!.getBoundingClientRect().top)
      .toBeGreaterThanOrEqual(view.getBoundingClientRect().top);
    expect(highlighted()!.getBoundingClientRect().bottom).toBeLessThan(
      view.getBoundingClientRect().bottom
    );
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => userEvent.keyboard("{Escape}"));
    await expect
      .element(page.getByRole("button", { name: /Worked for/ }))
      .toHaveAttribute("aria-expanded", "false");
    expect(f.bridge.submit).not.toHaveBeenCalled();
  });

  it("keeps the sender above the message and clear of the transcript fade when scrolled into view", async () => {
    const f = await setup(
      {
        transcript: async () => [
          {
            messageId: "prior",
            role: "assistant",
            text: "Earlier. ".repeat(90),
          },
          {
            messageId: "relayed",
            role: "user",
            text: "Keep the sky cobalt. ".repeat(15),
            delivery: {
              workspace: "/film",
              owner: "local",
              session: "source",
              label: "Film master",
              delivery: "request",
              temporary: false,
            },
          },
          {
            messageId: "reply",
            role: "assistant",
            text: "Revised. ".repeat(90),
          },
        ],
        resolveChatReference: async () => ({
          workspaceId: "film",
          sessionId: "source",
          title: "Film master",
        }),
        openChatReference: async () => true,
      },
      { waitForHistory: false }
    );
    f.container.style.width = "360px";
    f.container.style.height = "360px";
    const link = page.getByRole("button", { name: "Film master" });
    await expect.element(link).toBeVisible();
    const view = f.container.querySelector<HTMLElement>(
      '[role="log"] [data-slot="scroll-area-viewport"]'
    )!;
    const more = page.getByRole("button", { name: "Show more" });
    await expect.element(more).toBeVisible();
    await expect.poll(() => view.scrollTop).toBeGreaterThan(0);
    link.element().scrollIntoView({ block: "start", behavior: "instant" });
    const caption = link.element().getBoundingClientRect();
    expect(
      caption.top - view.getBoundingClientRect().top
    ).toBeGreaterThanOrEqual(16);
    expect(caption.bottom).toBeLessThan(
      more.element().getBoundingClientRect().top
    );
    expect(view.scrollWidth).toBeLessThanOrEqual(view.clientWidth);
  });

  it("reveals a relayed message for Find, verifies the renamed source on open and preserves the draft", async () => {
    const source = { workspace: "/film", owner: "local", session: "source" };
    const resolve = vi.fn<
      NonNullable<DesktopNativeChat["resolveChatReference"]>
    >(async () => ({
      workspaceId: "film",
      sessionId: source.session,
      title: "Film master",
    }));
    const open = vi.fn<NonNullable<DesktopNativeChat["openChatReference"]>>(
      async () => false
    );
    const text =
      "Keep the blue hour sky. Use the lighter clouds from the first pass.\n\nRemember the cobalt reflection in the water.";
    const f = await setup(
      {
        transcript: async () => [
          {
            messageId: "relayed",
            role: "user",
            text,
            delivery: {
              ...source,
              delivery: "request",
              label: "Previous name",
              temporary: false,
            },
          },
          {
            messageId: "reply",
            role: "assistant",
            text: "I’ll keep the sky blue.",
          },
        ],
        resolveChatReference: resolve,
        openChatReference: open,
      },
      { waitForHistory: false }
    );
    f.container.style.width = "320px";
    const link = page.getByRole("button", { name: "Film master" });
    const more = page.getByRole("button", { name: "Show more" });
    const less = page.getByRole("button", { name: "Show less" });
    await expect.element(link).toBeVisible();
    await expect.element(more).toBeVisible();
    const body = f.container.querySelector<HTMLElement>(
      '[data-transcript-text="relayed"]'
    )!;
    expect(body.textContent).toBe(text);
    expect(getComputedStyle(body.firstElementChild!).whiteSpace).toBe("normal");
    expect(body.clientHeight).toBeCloseTo(
      parseFloat(getComputedStyle(body).lineHeight) * 2,
      0
    );
    expect(f.container.textContent).toContain("Sent by Grida from");
    expect(f.container.textContent).not.toContain("Previous name");
    expect(resolve).toHaveBeenCalledWith(source);
    expect(open).not.toHaveBeenCalled();
    await page.screenshot({
      path: "../../../../output/playwright/chat-coordination/received.png",
      element: f.container,
    });
    await act(async () => more.click());
    expect(getComputedStyle(body.firstElementChild!).whiteSpace).toBe(
      "pre-wrap"
    );
    expect(body.clientHeight).toBe(body.scrollHeight);
    await act(async () => less.click());
    await act(async () => userEvent.fill(f.composer, "Continue here"));
    await shortcut();
    await act(async () => input.fill("cobalt reflection"));
    await expect.poll(current).toEqual(["cobalt reflection"]);
    expect(body.clientHeight).toBe(body.scrollHeight);
    await page.screenshot({
      path: "../../../../output/playwright/chat-coordination/revealed.png",
      element: f.container,
    });
    await act(async () => userEvent.keyboard("{Escape}"));
    await expect.element(more).toBeVisible();
    await act(async () => {
      (link.element() as HTMLButtonElement).focus();
      await userEvent.keyboard("{Enter}");
    });
    await expect
      .element(page.getByText("Chat unavailable", { exact: true }))
      .toBeVisible();
    expect(open).toHaveBeenCalledExactlyOnceWith(source);
    expect(f.composer.textContent).toContain("Continue here");
    expect(f.bridge.submit).not.toHaveBeenCalled();
    expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
  });

  it("keeps inaccessible senders and closed sides unlinked without leaking the captured label", async () => {
    const origin = {
      workspace: "/film",
      owner: "local",
      session: "lost",
      delivery: "input",
      label: "Private title",
      temporary: false,
    };
    const resolve = vi.fn<
      NonNullable<DesktopNativeChat["resolveChatReference"]>
    >(async () => null);
    const f = await setup(
      {
        transcript: async () => [
          {
            messageId: "lost",
            role: "user",
            text: "Received",
            delivery: origin,
          },
          {
            messageId: "closed",
            role: "user",
            text: "Side recap",
            delivery: {
              ...origin,
              session: "side",
              delivery: "side-1",
              temporary: true,
            },
          },
          {
            messageId: "mine",
            role: "user",
            text: "Sent by Grida from Film master",
          },
        ],
        resolveChatReference: resolve,
        openChatReference: vi.fn<
          NonNullable<DesktopNativeChat["openChatReference"]>
        >(async () => true),
      },
      { waitForHistory: false }
    );
    await expect.element(page.getByText("a closed side chat")).toBeVisible();
    await expect.element(page.getByText("another chat")).toBeVisible();
    expect(resolve).toHaveBeenCalledExactlyOnceWith({
      workspace: "/film",
      owner: "local",
      session: "lost",
    });
    expect(f.container.textContent).not.toContain("Private title");
    expect(
      f.container.querySelector('[data-transcript-text="mine"]')!.textContent
    ).toBe("Sent by Grida from Film master");
    expect(
      f.container.querySelector('[data-transcript-request="mine"] bdi')
    ).toBeNull();
    await expect
      .element(page.getByRole("button", { name: "Show more" }))
      .not.toBeInTheDocument();
  });

  it("waits for a delayed disclosure before scrolling to the matching line", async () => {
    const viewport = document.createElement("div");
    viewport.style.cssText = "width:220px;height:160px;overflow:auto";
    const panel = document.createElement("div");
    const target = document.createElement("div");
    const text = "A line of the request. ".repeat(60) + "Final phrase";
    target.dataset.transcriptText = "request";
    target.dataset.transcriptOverflow = "collapsed";
    target.style.cssText = "max-height:60px;overflow:hidden";
    target.textContent = text;
    viewport.append(target);
    document.body.append(panel, viewport);

    const find = new TranscriptFind();
    const message: NativeChatMessage = {
      messageId: "request",
      role: "user",
      text,
    };
    find.update("Final phrase", turn_activity.group([message], [], null), []);
    find.select(0);
    const reveal = vi.fn<(id?: string) => void>();
    const highlights = new TranscriptHighlights(viewport, panel, find, reveal);
    try {
      highlights.update(true);
      await expect.poll(() => reveal.mock.lastCall?.[0]).toBe("request");
      // The host acknowledges expansion later than the next paint.
      await new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done()))
      );
      expect(viewport.scrollTop).toBe(0);
      target.style.maxHeight = "none";
      target.dataset.transcriptOverflow = "expanded";
      await expect.poll(() => viewport.scrollTop).toBeGreaterThan(0);
      expect(highlighted()!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        viewport.getBoundingClientRect().bottom
      );
    } finally {
      highlights.dispose();
    }
  });

  it("reveals the clipped part of a long request and keeps the overlay clear on a narrow pane", async () => {
    const f = await setup(
      {
        transcript: async () => [
          {
            messageId: "paste",
            role: "user",
            text:
              "Start here. " +
              "This is a long line. ".repeat(140) +
              "Final phrase.",
          },
          {
            messageId: "reply",
            role: "assistant",
            text: "\u0060\u0060\u0060ts\nconst example = 42;\n\u0060\u0060\u0060",
          },
        ],
      },
      { waitForHistory: false }
    );
    f.container.style.width = "320px";
    await expect
      .element(page.getByRole("button", { name: "Show more" }))
      .toBeVisible();
    await act(async () => f.composer.focus());
    await shortcut();
    await act(async () => input.fill("Final phrase"));
    await expect.poll(current).toEqual(["Final phrase"]);
    await expect
      .element(page.getByRole("button", { name: "Show more" }))
      .not.toBeInTheDocument();
    const panel = bar.element().getBoundingClientRect();
    expect(panel.width).toBeLessThanOrEqual(320);
    expect(panel.left).toBeGreaterThanOrEqual(
      f.container.getBoundingClientRect().left
    );
    const view = f.container.querySelector<HTMLElement>(
      '[role="log"] [data-slot="scroll-area-viewport"]'
    )!;
    await expect
      .poll(() => highlighted()!.getBoundingClientRect().bottom)
      .toBeLessThanOrEqual(view.getBoundingClientRect().bottom);
    await act(async () => input.fill("Start here"));
    await expect.poll(current).toEqual(["Start here"]);
    await expect
      .poll(() => {
        const box = bar.element().getBoundingClientRect();
        const rect = highlighted()!.getBoundingClientRect();
        return rect.top >= box.bottom || rect.bottom <= box.top;
      })
      .toBe(true);
    await act(async () => input.fill("const example"));
    await expect.poll(current).toEqual(["const example"]);
    await act(async () => userEvent.keyboard("{Escape}"));
    await expect
      .element(page.getByRole("button", { name: "Show more" }))
      .toBeVisible();
  });

  it("wraps between a request and formatted reply and returns to the unsent draft's caret", async () => {
    const { composer, bridge } = await setup(
      {
        transcript: async () => [
          { messageId: "request", role: "user", text: "Please find the file." },
          {
            messageId: "reply",
            role: "assistant",
            text: "**Fi**nd it<br/>here.",
          },
        ],
      },
      { waitForHistory: false }
    );
    await expect.element(page.getByText("Please find the file.")).toBeVisible();
    // A third occurrence in the draft must stay outside the search.
    const draft = "Unsent find!";
    await act(async () => {
      await userEvent.fill(composer, draft);
      await userEvent.keyboard("{ArrowLeft}");
    });
    await expect
      .poll(() => window.getSelection()?.focusOffset)
      .toBe(draft.length - 1);
    await shortcut();
    await expect.element(input).toHaveFocus();
    await act(async () => input.fill("find"));
    const count = bar.getByRole("status");
    await expect.element(count).toHaveTextContent("1 / 2 results");
    await expect.poll(current).toEqual(["find"]);
    await expect
      .poll(() => CSS.highlights.get("grida-chat-find")?.size)
      .toBe(2);

    // The workbench accents stay bright in both themes. A CSS module
    // must target the global dark class to keep their text legible.
    const body = highlighted()!.startContainer.parentElement!;
    const style = (name: string) =>
      getComputedStyle(body, "::highlight(" + name + ")");
    const foreground = getComputedStyle(body)
      .getPropertyValue("--foreground")
      .trim();
    const active = style("grida-chat-current").backgroundColor;
    const normal = style("grida-chat-find").backgroundColor;
    expect(active).not.toBe(normal);
    const pane = bar.element().parentElement!;
    pane.classList.add("dark");
    expect(style("grida-chat-current").color).toBe(foreground);
    expect(style("grida-chat-find").color).toBe(foreground);
    pane.classList.remove("dark");

    await act(async () => userEvent.keyboard("{Enter}"));
    await expect.element(count).toHaveTextContent("2 / 2 results");
    await expect.poll(current).toEqual(["Find"]);
    await act(async () => userEvent.keyboard("{Enter}"));
    await expect.poll(current).toEqual(["find"]);
    await act(async () => userEvent.keyboard("{Shift>}{Enter}{/Shift}"));
    await expect.poll(current).toEqual(["Find"]);
    await click("Next match");
    await expect.poll(current).toEqual(["find"]);
    await click("Previous match");
    await expect.poll(current).toEqual(["Find"]);

    await shortcut();
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("find");
    await act(async () => input.fill("it here"));
    await expect.element(count).toHaveTextContent("1 / 1 result");
    await expect
      .poll(() => highlighted()?.cloneContents().querySelector("br"))
      .toBeTruthy();
    await act(async () => userEvent.keyboard("{Escape}"));
    await expect.element(bar).not.toBeInTheDocument();
    await expect.element(composer).toHaveFocus();
    expect(composer.textContent).toBe(draft);
    expect(window.getSelection()?.focusOffset).toBe(draft.length - 1);
    expect(current()).toEqual([]);
    expect(CSS.highlights.has("grida-chat-find")).toBe(false);
    expect(bridge.submit).not.toHaveBeenCalled();
    expect(bridge.control).not.toHaveBeenCalled();
  });

  it("opens from Chat options and drops highlights when switching chats", async () => {
    const f = await setup();
    await click("Chat options");
    await act(async () =>
      page.getByRole("menuitem", { name: "Find in chat" }).click()
    );
    await expect.element(input).toHaveFocus();
    await act(async () => input.fill("First"));
    await expect.poll(current).toEqual(["First"]);
    await f.render(f.second);
    await expect.element(page.getByText("Second saved request")).toBeVisible();
    await expect.element(bar).not.toBeInTheDocument();
    expect(current()).toEqual([]);
    await expectComposerFocus(f.composer, "");
    await shortcut();
    await expect.element(input).toHaveValue("");
    await click("Close find");
    await expect.element(bar).not.toBeInTheDocument();
    await expectComposerFocus(f.composer, "");
    expect(f.bridge.submit).not.toHaveBeenCalled();
  });

  it("closes Find when a mounted side chat is hidden", async () => {
    const f = await setup({}, { sideChat: true });
    await act(async () => f.composer.focus());
    await shortcut();
    await expect.element(input).toHaveFocus();
    await act(async () => input.fill("First"));
    await expect.poll(current).toEqual(["First"]);
    await f.render(f.first, false);
    expect(current()).toEqual([]);
    await f.render(f.first, true);
    await expect.element(bar).not.toBeInTheDocument();
  });
});

describe("Conversation navigator", () => {
  function messages(from: number, count: number): NativeChatMessage[] {
    return Array.from({ length: count }, (_, i) => {
      const turn = from + i;
      return [
        {
          role: "user" as const,
          messageId: "q" + turn,
          text: turn === 1000 ? "First saved request" : "Request " + turn,
        },
        {
          role: "assistant" as const,
          messageId: "a" + turn,
          text: "Answer " + turn,
        },
      ];
    }).flat();
  }

  it("scrolls 1,000 request marks independently, seeks only on selection, then reads forward", async () => {
    const read = vi.fn<NonNullable<DesktopNativeChat["transcriptPage"]>>(
      async (_, before) => {
        if (!before)
          return { view: 4, messages: messages(985, 16), older: "recent" };
        if (before === "at1")
          return {
            view: 4,
            messages: messages(1, 16),
            older: null,
            newer: "next",
          };
        if (before === "next")
          return {
            view: 4,
            messages: messages(17, 16),
            older: "previous",
            newer: "more",
          };
        throw new Error("Unexpected page " + before);
      }
    );
    const outline = vi.fn<NonNullable<DesktopNativeChat["transcriptOutline"]>>(
      async (_, before) => {
        const end = Number(before ?? 1000);
        const start = Math.max(0, end - 64);
        return {
          view: 4,
          older: start ? String(start) : null,
          entries: Array.from({ length: end - start }, (_, i) => {
            const turn = start + i + 1;
            return {
              messageId: "q" + turn,
              prompt: "Request " + turn,
              answer: "Answer " + turn,
              anchor: "at" + turn,
            };
          }),
        };
      }
    );
    const f = await setup({ transcriptPage: read, transcriptOutline: outline });
    const rail = page.getByRole("slider", { name: "Conversation navigator" });
    // A narrow pane must not reserve room for the rail or read its index.
    await expect.element(rail).not.toBeInTheDocument();
    expect(outline).not.toHaveBeenCalled();
    await page.viewport(1024, 800);
    f.container.style.width = "960px";
    await expect.element(rail).toHaveAttribute("aria-valuemax", "1000");
    await act(async () => userEvent.fill(f.composer, "Unsent draft"));
    const viewport = f.container.querySelector<HTMLElement>(
      '[role="log"] [data-slot="scroll-area-viewport"]'
    )!;
    const track = () => rail.element() as HTMLElement;
    const remaining = (element: HTMLElement) =>
      element.scrollHeight - element.scrollTop - element.clientHeight;
    await expect.poll(() => remaining(viewport)).toBeLessThan(20);
    await expect.poll(() => track().scrollHeight).toBe(1000 * 10);
    await expect.poll(() => remaining(track())).toBeLessThan(2);
    expect(track().clientHeight).toBeLessThanOrEqual(64 * 10);
    const transcriptTop = viewport.scrollTop;
    const atTop = { position: { x: 10, y: 4 } };
    const firstVisible =
      Math.floor((track().scrollTop + atTop.position.y) / 10) + 1;
    expect(firstVisible).toBeGreaterThan(1000 - 64);
    await act(async () => userEvent.hover(rail, atTop));
    const nav = f.container.querySelector(
      '[data-testid="conversation-navigator"]'
    )!;
    await expect
      .poll(() => nav.textContent)
      .toContain("Answer " + firstVisible);
    // A stationary pointer previews the mark that scrolls beneath it.
    await act(async () => {
      track().scrollTop = 0;
      track().dispatchEvent(new Event("scroll"));
    });
    await expect.element(rail).toHaveAttribute("aria-valuenow", "1");
    await expect.poll(() => nav.textContent).toMatch(/Answer 1\b/);
    expect(viewport.scrollTop).toBe(transcriptTop);
    expect(read).toHaveBeenCalledTimes(1);
    expect(outline).toHaveBeenCalledTimes(16);
    expect(viewport.querySelector('[data-transcript-request="q1"]')).toBeNull();
    await act(async () => userEvent.click(rail, atTop));
    await expect
      .poll(() => {
        const target = viewport.querySelector('[data-transcript-request="q1"]');
        return (
          target &&
          Math.round(
            target.getBoundingClientRect().top -
              viewport.getBoundingClientRect().top
          )
        );
      })
      .toBeGreaterThanOrEqual(0);
    await expect.element(rail).toHaveAttribute("aria-valuenow", "1");
    expect(viewport.scrollTop).toBeLessThan(32);
    expect(read.mock.calls.map((args) => args[1])).toEqual([undefined, "at1"]);
    expect(viewport.querySelectorAll("[data-transcript-request]").length).toBe(
      32
    );
    expect(f.composer.textContent).toBe("Unsent draft");
    expect(f.bridge.submit).not.toHaveBeenCalled();
    const near = viewport.querySelector('[data-transcript-request="q16"]')!;
    await act(async () => near.scrollIntoView({ block: "center" }));
    await expect
      .poll(() => viewport.querySelector('[data-transcript-request="q17"]'))
      .not.toBeNull();
    expect(read.mock.calls.map((args) => args[1])).toEqual([
      undefined,
      "at1",
      "next",
    ]);
    await act(async () => track().focus());
    await act(async () => userEvent.keyboard("{End}"));
    await expect.element(rail).toHaveAttribute("aria-valuenow", "1000");
    await expect.poll(() => remaining(track())).toBeLessThan(2);
    expect(remaining(viewport)).toBeGreaterThan(3);
    await act(async () => userEvent.keyboard("{Enter}"));
    await expect.poll(() => remaining(viewport)).toBeLessThan(3);
    await expect.poll(() => remaining(track())).toBeLessThan(2);
    f.container.style.width = "450px";
    await expect.element(rail).not.toBeInTheDocument();
    f.container.style.width = "960px";
    await expect.element(rail).toHaveAttribute("aria-valuemax", "1000");
    await expect.poll(() => remaining(track())).toBeLessThan(2);
    expect(outline).toHaveBeenCalledTimes(16);
    expect(f.composer.textContent).toBe("Unsent draft");
  });

  it("uses local messages for short chats and follows the scroll position", async () => {
    const outline =
      vi.fn<NonNullable<DesktopNativeChat["transcriptOutline"]>>();
    const f = await setup({
      transcriptPage: async () => ({
        view: 1,
        older: null,
        messages: messages(981, 20),
      }),
      transcriptOutline: outline,
    });
    const rail = page.getByRole("slider", { name: "Conversation navigator" });
    const content = f.container.querySelector<HTMLElement>(
      "." + layout.transcript
    )!;
    const width = () =>
      content.clientWidth -
      parseFloat(getComputedStyle(content).paddingLeft) -
      parseFloat(getComputedStyle(content).paddingRight);
    const initial = width();
    await expect.element(rail).not.toBeInTheDocument();
    await page.viewport(1024, 800);
    f.container.style.width = "960px";
    await expect.element(rail).toHaveAttribute("aria-valuenow", "20");
    expect(width()).toBeCloseTo(initial, 0);
    const view = f.container.querySelector<HTMLElement>(
      '[role="log"] [data-slot="scroll-area-viewport"]'
    )!;
    await act(async () => {
      view.scrollTop = 0;
    });
    await expect.element(rail).toHaveAttribute("aria-valuenow", "1");
    f.container.style.width = "820px";
    await expect.element(rail).not.toBeInTheDocument();
    expect(width()).toBeCloseTo(initial, 0);
    expect(outline).not.toHaveBeenCalled();
  });
});
