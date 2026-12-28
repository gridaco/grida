import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { AcpDesktopTools } from "./acp-desktop-tools";
import type { DesktopBrowserToolLease } from "./desktop-browser-tools";
import type { AcpSelectionHost } from "./acp-selection-host";
import type { DesktopSelectedSvgSelection } from "./desktop-selected-svg-selection";

function fixture(restriction?: "plan" | "read-only") {
  const lease = {
    ready: vi.fn<() => boolean>(() => true),
    close: vi.fn<() => void>(),
    reviewPage: vi.fn<NonNullable<DesktopBrowserToolLease["reviewPage"]>>(
      () => ({
        origin: "https://example.org",
        current: () => true,
        release: () => {},
      })
    ),
    invoke: vi.fn<DesktopBrowserToolLease["invoke"]>(async () => ({
      disposition: "dispatched_verified",
      data: { title: "Example" },
    })),
  };
  const review = vi.fn<
    (title: string, signal: AbortSignal) => Promise<boolean>
  >(async () => true);
  const check = vi.fn<() => Promise<void>>(async () => {});
  const controller = new AbortController();
  const tools = new AcpDesktopTools(
    {
      root: "/workspace",
      browser: () => lease,
      selection: {} as AcpSelectionHost,
      check,
    },
    undefined,
    review
  );
  const targetId = randomUUID();
  const deliver = vi.fn<DesktopSelectedSvgSelection.Delivery>(async () => ({
    kind: "applied",
    path: "/item.svg",
    saved: false,
  }));
  const capture = {
    targetId,
    subject: { kind: "svg" as const, path: "/item.svg" },
    label: "Rectangle",
    deliver,
  };
  tools.begin(controller.signal, restriction, capture);
  const call = (name: string, args: Record<string, unknown> = {}) =>
    tools.call(name, args, new AbortController().signal);
  return { tools, lease, review, controller, call, targetId, deliver, check };
}

describe("Desktop tools for local chat", () => {
  it.each([
    "slides/title.svg",
    "./slides/title.svg",
    "/slides/title.svg",
    "/workspace/slides/title.svg",
  ])("reveals %s inside the same mounted project", async (path) => {
    const { call, lease } = fixture();
    await call("workbench_show", { target: { kind: "file", path } });
    expect(lease.invoke).toHaveBeenCalledWith(
      "surface_open",
      { target: { kind: "file", path: "/slides/title.svg" } },
      expect.anything(),
      expect.any(Number)
    );
  });
  it("lists the file tab inventory and forwards its exact target to the attached workbench", async () => {
    const { call, lease } = fixture();
    const tabId = randomUUID();
    const tab = { kind: "file", path: "/slides/title.svg", tabId };
    lease.invoke.mockResolvedValueOnce({
      disposition: "not_dispatched",
      data: { tabs: [tab], activeTabId: tabId, truncated: false },
    });
    expect(await call("workbench_list_tabs")).toMatchObject({
      structuredContent: { tabs: [tab], activeTabId: tabId },
    });
    await call("workbench_show", { target: { kind: "tab", tabId } });
    expect(lease.invoke).toHaveBeenLastCalledWith(
      "surface_open",
      { target: { kind: "tab", tabId } },
      expect.anything(),
      expect.any(Number)
    );
  });
  it("exposes inspection alone for a whole SVG pin, and never redirects an edit to its source", async () => {
    const { tools, call, review, deliver, targetId } = fixture();
    tools.end();
    tools.begin(new AbortController().signal, undefined, {
      targetId,
      deliver,
      label: "Card",
      subject: {
        kind: "document",
        path: "/deck.canvas/card.svg",
        placement: { boardPath: "/deck.canvas", pinId: "card" },
      },
    });
    expect(
      (
        await call("svg_set_selection_opacity", {
          revision: targetId,
          opacity: 0.25,
        })
      ).isError
    ).toBe(true);
    expect(
      (await call("svg_read_selected_text", { revision: targetId })).isError
    ).toBe(true);
    expect(review).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    deliver.mockResolvedValueOnce({
      kind: "inspection",
      mode: "document",
      path: "/deck.canvas/card.svg",
      revision: targetId,
      total: 1,
      nextCursor: null,
      targets: [
        {
          kind: "document",
          placement: { boardPath: "/deck.canvas", pinId: "card", layout: null },
        },
      ],
    });
    expect(await call("svg_inspect_selection")).toMatchObject({
      structuredContent: { mode: "document", path: "/deck.canvas/card.svg" },
    });
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("advertises only Grida tools and returns structured data and text without private metadata", async () => {
    const { tools, lease, call, review } = fixture();
    const names = tools.tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("svg_read_selected_text");
    expect(names).toContain("workbench_show");
    expect(names).not.toContain("shell");
    const result = await call("workbench_show", {
      target: { kind: "file", path: "welcome.md" },
    });
    expect(review).not.toHaveBeenCalled();
    expect(lease.invoke).toHaveBeenCalledWith(
      "surface_open",
      { target: { kind: "file", path: "/welcome.md" } },
      expect.anything(),
      expect.any(Number)
    );
    expect(result).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("Example") }],
      structuredContent: { title: "Example" },
    });
    expect(result).not.toHaveProperty("_meta");
    expect(
      (
        await call("workbench_show", {
          target: { kind: "file", path: "../other" },
        })
      ).isError
    ).toBe(true);
    expect(lease.invoke).toHaveBeenCalledTimes(1);
  });
  it("reviews focus changes and the actual navigation destination", async () => {
    const { call, review, lease } = fixture();
    review.mockResolvedValue(false);
    await call("workbench_show", {
      target: { kind: "file", path: "readme.md" },
      presentation: "focus",
    });
    expect(review.mock.calls[0][0]).toContain("bring Grida to the front");
    await call("browser_navigate", {
      target: { kind: "background", pageId: randomUUID() },
      action: { kind: "goto", url: "https://example.com/private?token=hidden" },
    });
    expect(review.mock.calls[1][0]).toBe(
      "Navigate the page at https://example.org to https://example.com?"
    );
    expect(lease.invoke).not.toHaveBeenCalled();
  });
  it("withdraws approval if the document changes before dispatch", async () => {
    const { call, review, lease } = fixture();
    const release = vi.fn<() => void>();
    lease.reviewPage.mockReturnValueOnce({
      origin: "https://example.org",
      current: () => false,
      release,
    });
    expect(
      (
        await call("browser_snapshot", {
          target: { kind: "workbench", tabId: randomUUID() },
        })
      ).isError
    ).toBe(true);
    expect(review).toHaveBeenCalledOnce();
    expect(lease.invoke).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it("rechecks the workspace after review and withholds a result on revocation", async () => {
    const { lease, call, review } = fixture();
    review.mockImplementationOnce(async () => {
      lease.ready.mockReturnValue(false);
      return true;
    });
    expect((await call("browser_snapshot")).isError).toBe(true);
    expect(lease.invoke).not.toHaveBeenCalled();
    lease.ready.mockReturnValue(true);
    lease.invoke.mockImplementationOnce(async () => {
      lease.ready.mockReturnValue(false);
      return { disposition: "dispatched_verified", data: { text: "private" } };
    });
    const result = await call("browser_snapshot");
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private");
  });
  it("ties reviews and calls to the initiating turn and releases the lease", async () => {
    const { tools, lease, call, review, controller } = fixture();
    review.mockImplementationOnce(async (_title, signal) => {
      controller.abort();
      expect(signal.aborted).toBe(true);
      return true;
    });
    expect(
      (await call("workbench_close_browser_tab", { tabId: randomUUID() }))
        .isError
    ).toBe(true);
    expect(review).toHaveBeenCalledOnce();
    expect(lease.reviewPage).toHaveBeenCalledOnce();
    tools.close();
    expect(lease.close).toHaveBeenCalledOnce();
    expect((await call("browser_help")).isError).toBe(true);
    expect(lease.invoke).not.toHaveBeenCalled();
  });
  it("withdraws view tools on a chat switch without stopping the peer's turn", async () => {
    const { tools, lease, call, review, controller, deliver, targetId } =
      fixture();
    review.mockImplementationOnce(async (_title, signal) => {
      tools.detachView();
      expect(signal.aborted).toBe(true);
      return true;
    });
    expect(
      (await call("workbench_close_browser_tab", { tabId: randomUUID() }))
        .isError
    ).toBe(true);
    expect(lease.reviewPage).toHaveBeenCalledOnce();
    expect(review.mock.calls[0][0]).toBe(
      "Close the page at https://example.org?"
    );
    expect(controller.signal.aborted).toBe(false);
    expect(lease.close).toHaveBeenCalledOnce();
    expect(
      (
        await call("svg_set_selection_opacity", {
          revision: targetId,
          opacity: 0.25,
        })
      ).isError
    ).toBe(true);
    expect(
      (
        await call("workbench_show", {
          target: { kind: "file", path: "readme.md" },
        })
      ).isError
    ).toBe(true);
    expect(review).toHaveBeenCalledOnce();
    expect(lease.invoke).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    tools.end();
    // A queued turn in a background chat cannot bind the new visible chat.
    tools.begin(new AbortController().signal, undefined, undefined, false);
    expect((await call("browser_help")).isError).toBe(true);
    tools.close();
    expect(lease.close).toHaveBeenCalledOnce();
  });
  it("only edits the selection captured on Send with approval and its matching revision", async () => {
    const { tools, call, review, deliver, targetId } = fixture();
    const name = "svg_set_selection_opacity";
    const args = { revision: targetId, opacity: 0.45 };
    review.mockResolvedValueOnce(false);
    expect((await call(name, args)).isError).toBe(true);
    expect(
      (await call(name, { ...args, revision: randomUUID() })).isError
    ).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
    expect(await call(name, args)).toMatchObject({
      structuredContent: { kind: "applied", saved: false },
    });
    expect(deliver).toHaveBeenCalledOnce();
    tools.end();
    tools.begin(new AbortController().signal);
    expect((await call(name, args)).isError).toBe(true);
    expect(deliver).toHaveBeenCalledOnce();
  });
  it("revokes an in-flight tool on a mode change until the next turn", async () => {
    const { tools, review, call, deliver, targetId } = fixture();
    review.mockImplementationOnce(async (_title, signal) => {
      tools.restrict("plan");
      expect(signal.aborted).toBe(true);
      return true;
    });
    const edit = () =>
      call("svg_set_selection_opacity", { revision: targetId, opacity: 0.5 });
    expect((await edit()).isError).toBe(true);
    expect((await edit()).isError).toBe(true);
    expect(review).toHaveBeenCalledOnce();
    expect(deliver).not.toHaveBeenCalled();
    expect((await call("browser_help")).isError).toBe(false);
    tools.end();
    tools.begin(new AbortController().signal);
    expect(
      (
        await call("workbench_show", {
          target: { kind: "file", path: "welcome.md" },
        })
      ).isError
    ).toBe(false);
  });

  it.each(["plan", "read-only"] as const)(
    "blocks mutations in %s without ever prompting",
    async (mode) => {
      const { review, lease, call, deliver, targetId } = fixture(mode);
      expect(
        (
          await call("svg_replace_selected_text", {
            text: "replacement",
            revision: targetId,
          })
        ).isError
      ).toBe(true);
      expect(
        (await call("browser_open", { url: "https://example.org" })).isError
      ).toBe(true);
      expect(review).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
      expect(lease.invoke).not.toHaveBeenCalled();
    }
  );
});
