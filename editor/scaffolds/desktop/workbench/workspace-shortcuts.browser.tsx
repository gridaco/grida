import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { TooltipProvider } from "@app/ui/components/tooltip";
import { ComposerContent, ComposerProvider } from "@/kits/composer";
import { welcome_message } from "@/lib/desktop/welcome-message";
import { AgentPane } from "./agent-pane";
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
vi.mock("./editor-pane", () => ({
  EditorPane: () => <div>Workspace document</div>,
  WorkspaceExplorerToggleButton: () => <div>File tree controls</div>,
}));

vi.mock("./agent-pane", () => ({
  AgentPane: vi.fn<typeof AgentPane>(() => (
    <ComposerProvider catalog={{ commands: [], mentions: [] }}>
      <ComposerContent />
    </ComposerProvider>
  )),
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
    const tree = page.getByText("File tree controls", { exact: true });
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
