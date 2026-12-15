import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { TooltipProvider } from "@app/ui/components/tooltip";
import { DESKTOP_BRIDGE_PROTOCOL } from "@grida/desktop-bridge";
import { ComposerContent, ComposerProvider } from "@/kits/composer";
import { welcome_message } from "@/lib/desktop/welcome-message";
import { AgentPane } from "./agent-pane";
import { EditorGroup } from "./editor-group";
import { bindChatFindShortcut } from "./native-chat-find-shortcuts";
import { WorkbenchPanels } from "./workbench-panels";
import { WorkbenchTab } from "./workbench-tab";
import { WorkspaceBrowserTabs } from "./workspace-browser-tabs";
import { WorkspaceWorkbench } from "./workspace-workbench";
import "@/app/ui.css";

const { useSearchParams } = vi.hoisted(() => ({
  useSearchParams: vi.fn<() => URLSearchParams>(),
}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({}),
  useSearchParams,
}));
vi.mock("@/app/(library)/library/attachment", () => ({
  readLibraryAttachment: async () => null,
}));
vi.mock("../shared/agent-library-attachment-picker", () => ({
  AgentLibraryAttachmentPicker: () => null,
}));

// Keep the document viewers out of this keyboard interaction fixture.
vi.mock("./editor-pane-tab", () => ({ EditorPaneTab: () => null }));
vi.mock("./editor-tab-preview", () => ({ EditorTabPreview: () => null }));
vi.mock("./editor-pane", () => ({
  EditorPane: ({ titleBarLeading }: { titleBarLeading?: React.ReactNode }) => (
    <div>
      {titleBarLeading}
      <div>Workspace document</div>
    </div>
  ),
}));

vi.mock("./agent-pane", () => ({
  AgentPane: vi.fn<typeof AgentPane>(({ showMainChat = true }) =>
    showMainChat ? (
      <ComposerProvider catalog={{ commands: [], mentions: [] }}>
        <ComposerContent />
      </ComposerProvider>
    ) : (
      <></>
    )
  ),
}));

it("lets the composer claim Bold before the workspace toggles the file tree", async () => {
  useSearchParams.mockReturnValue(
    new URLSearchParams("id=workspace-shortcuts")
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <TooltipProvider>
          <WorkspaceWorkbench
            workspace={{
              id: "workspace-shortcuts",
              root: "/fixture/workspace",
              name: "Workspace shortcuts",
              opened_at: 0,
              pinned: false,
            }}
          />
        </TooltipProvider>
      );
    });
    const composer = container.querySelector<HTMLElement>(
      "[data-composer-editor]"
    )!;
    const bold = /Mac/.test(navigator.platform) ? "Meta" : "Control";
    const tree = page.getByRole("button", { name: "Hide file tree pane" });
    await expect.element(tree).not.toBeInTheDocument();

    await act(async () => {
      composer.focus();
      await userEvent.keyboard(`{${bold}>}b{/${bold}}Bold`);
    });
    expect(composer.querySelector("strong")?.textContent).toBe("Bold");
    await expect.element(tree).not.toBeInTheDocument();

    await act(async () => {
      composer.blur();
      await userEvent.keyboard(`{${bold}>}b{/${bold}}`);
    });
    await expect.element(tree).toBeVisible();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

// Exercise the real browser-tab shortcut listener only in the Find fixture.
const { EditorPane } =
  await vi.importActual<typeof import("./editor-pane")>("./editor-pane");

it("routes Find to the focused chat before the active browser tab", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const group = new EditorGroup();
  const tab = WorkbenchTab.browser("website");
  group.open(tab);
  const browsers = new WorkspaceBrowserTabs("workspace", group);
  const browserFind = vi.spyOn(browsers, "findActive").mockReturnValue(true);
  const chatFind = vi.fn<() => void>();
  const modifier = /Mac/.test(navigator.platform) ? "Meta" : "Control";
  const find = () => userEvent.keyboard(`{${modifier}>}f{/${modifier}}`);
  const noop = () => {};
  try {
    await act(async () => {
      root.render(
        <TooltipProvider>
          <section
            ref={(node) =>
              node ? bindChatFindShortcut(node, chatFind) : undefined
            }
          >
            <p>Plain transcript text</p>
            <ComposerProvider catalog={{ commands: [], mentions: [] }}>
              <ComposerContent />
            </ComposerProvider>
          </section>
          <EditorPane
            workspace={{
              id: "workspace",
              name: "Workspace",
              root: "/workspace",
              opened_at: 0,
              pinned: false,
            }}
            panels={new WorkbenchPanels(group)}
            browsers={browsers}
            openTabs={[tab]}
            activeTab={tab}
            dirtyPaths={new Set()}
            onTabDirtyChange={noop}
            onSelectTab={noop}
            onMoveTab={noop}
            onCloseTab={noop}
            onReopenClosedTab={noop}
            showStart={false}
            onOpenFileExplorer={noop}
            onCreateCanvas={async () => {}}
            treeVisible={false}
            onToggleTree={noop}
          />
        </TooltipProvider>
      );
    });
    await act(async () => {
      container.querySelector<HTMLElement>("[data-composer-editor]")!.focus();
      await find();
      await page.getByText("Plain transcript text").click();
      await find();
    });
    expect(chatFind).toHaveBeenCalledTimes(2);
    expect(browserFind).not.toHaveBeenCalled();

    await act(async () => {
      page.getByRole("button", { name: "New tab" }).element().focus();
      await find();
    });
    expect(chatFind).toHaveBeenCalledTimes(2);
    expect(browserFind).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("leaves Find to the last active transcript and defers to composition and dialogs", () => {
  const main = document.createElement("section");
  const side = document.createElement("section");
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  side.append(dialog);
  document.body.append(main, side);
  const openMain = vi.fn<() => void>();
  const openSide = vi.fn<() => void>();
  const detachMain = bindChatFindShortcut(main, openMain);
  const detachSide = bindChatFindShortcut(side, openSide);
  const touch = (target: HTMLElement) =>
    target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  const find = (options: KeyboardEventInit = {}) =>
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "f",
        code: "KeyF",
        ...(/Mac/.test(navigator.platform)
          ? { metaKey: true }
          : { ctrlKey: true }),
        ...options,
      })
    );
  try {
    touch(main);
    touch(side);
    expect(find({ isComposing: true })).toBe(true);
    expect(find({ shiftKey: true })).toBe(true);
    side.inert = true;
    expect(find()).toBe(true);
    side.inert = false;
    side.setAttribute("aria-hidden", "true");
    expect(find()).toBe(true);
    side.removeAttribute("aria-hidden");
    expect(find()).toBe(false);
    touch(dialog);
    expect(find()).toBe(true);
    touch(document.body);
    expect(find()).toBe(true);
    expect(openMain).not.toHaveBeenCalled();
    expect(openSide).toHaveBeenCalledOnce();
  } finally {
    detachMain();
    detachSide();
    main.remove();
    side.remove();
  }
});

it("unmounts the docked chat while popped out and recreates it on return", async () => {
  const workspace = {
    id: "workspace-pop-out",
    root: "/fixture/workspace",
    name: "Workspace chat",
    opened_at: 0,
    pinned: false,
  };
  const docked = { poppedOut: false, canReturn: false };
  const initialState = Promise.withResolvers<typeof docked>();
  let publish = (_state: typeof docked) => {};
  useSearchParams.mockReturnValue(new URLSearchParams({ id: workspace.id }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("grida", {
    protocol: DESKTOP_BRIDGE_PROTOCOL,
    caps: { native: {} },
    window: { set_document_edited: async () => {} },
    workspaces: {},
    nativeChat: {
      getWindowState: () => initialState.promise,
      onWindowStateChange: (listener: typeof publish) => {
        publish = listener;
        return () => {};
      },
    },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <TooltipProvider>
          <WorkspaceWorkbench workspace={workspace} />
        </TooltipProvider>
      );
    });
    const composer = container.querySelector<HTMLElement>(
      "[data-composer-editor]"
    )!;
    const chat = composer.closest<HTMLElement>("[data-panel]")!;
    const content = chat.parentElement!.lastElementChild!;
    const dockedWidth = chat.getBoundingClientRect().width;
    const separator = page.getByRole("separator", {
      name: "Resize chat and document",
    });
    expect(dockedWidth).toBeGreaterThan(0);
    await expect.element(separator).toBeVisible();

    await act(async () => {
      publish({ poppedOut: true, canReturn: false });
      initialState.resolve(docked);
    });
    expect(chat.getBoundingClientRect().width).toBe(0);
    expect(composer.isConnected).toBe(false);
    expect(content.getBoundingClientRect().width).toBeCloseTo(
      chat.parentElement!.getBoundingClientRect().width
    );
    await expect.element(separator).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Home" }))
      .toBeVisible();

    await act(async () => publish(docked));
    expect(chat.getBoundingClientRect().width).toBeCloseTo(dockedWidth);
    await expect.element(separator).toBeVisible();
    const returned = container.querySelector<HTMLElement>(
      "[data-composer-editor]"
    );
    expect(returned).not.toBeNull();
    expect(returned).not.toBe(composer);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("waits for the matching workspace before opening a saved chat or handing over Home input", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const workspace = {
    id: crypto.randomUUID(),
    root: "/fixture/workspace",
    name: "Workspace chat",
    opened_at: 0,
    pinned: false,
  };
  const profileId = "a".repeat(64);
  const sessionId = crypto.randomUUID();
  const file = new File(["notes"], "notes.txt", { type: "text/plain" });
  const request = {
    text: "Read these notes",
    profileId: null,
    attachment: { kind: "file" as const, file },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const pane = vi.mocked(AgentPane);
  const originalHref = window.location.href;
  const render = (id: string, session?: string) => {
    const params = new URLSearchParams({ id });
    if (session) params.set("session", session);
    useSearchParams.mockReturnValue(params);
    return act(async () => {
      root.render(
        <TooltipProvider>
          <WorkspaceWorkbench workspace={workspace} />
        </TooltipProvider>
      );
    });
  };
  try {
    expect(welcome_message.stash(workspace.id, request)).toBe(true);
    window.history.replaceState(
      window.history.state,
      "",
      `#chat-profile=${profileId}`
    );
    pane.mockClear();
    await render("previous-workspace", sessionId);
    expect(pane).not.toHaveBeenCalled();

    await render(workspace.id, sessionId);
    const saved = pane.mock.lastCall?.[0];
    expect(saved?.initialSession).toBe(sessionId);
    expect(saved?.initialProfileId).toBe(profileId);
    expect(saved?.allowChatWindow).toBe(true);
    expect(saved?.firstMessage).toBeUndefined();
    expect(welcome_message.peek(workspace.id)?.text).toBe(request.text);

    await render(workspace.id);
    const fresh = pane.mock.lastCall?.[0];
    expect(fresh?.initialSession).toBeNull();
    expect(fresh?.initialProfileId).toBeUndefined();
    expect(fresh?.firstMessage?.composer?.attachment?.file).toBe(file);
    const claimed = fresh?.firstMessage?.take();
    expect(claimed?.text).toBe(request.text);
    claimed?.commit?.();
    expect(fresh?.firstMessage?.take()).toBeNull();
  } finally {
    welcome_message.takeMessage(workspace.id);
    window.history.replaceState(window.history.state, "", originalHref);
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
