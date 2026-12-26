import { randomUUID } from "node:crypto";
import type { WebContents, WebFrameMain } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpSelectionHost } from "./acp-selection-host";

const url = "file:///fixture/workspace.html";
const subject = { kind: "svg", path: "/page.svg" } as const;
const targetId = randomUUID();
const selection = { subject, targetId };
const text = {
  kind: "text",
  path: subject.path,
  revision: targetId,
  text: "Title",
} as const;
const read = () => ({
  targetId,
  callId: randomUUID(),
  operation: { kind: "read-text" } as const,
  expiresAtMs: Date.now() + 5000,
});

function setup() {
  const send =
    vi.fn<
      (channel: string, id: string, command: string, payload?: unknown) => void
    >();
  const frame = { url, send } as unknown as WebFrameMain;
  const other = {
    url,
    send: vi.fn<WebFrameMain["send"]>(),
  } as unknown as WebFrameMain;
  const contents = {
    mainFrame: frame,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
  };
  const changed = vi.fn<() => void>();
  const host = new AcpSelectionHost(
    contents as unknown as WebContents,
    url,
    () => true,
    changed
  );
  const scope = new AbortController();
  const call = new AbortController();
  const lastId = () => send.mock.calls.at(-1)![1];
  const capture = async (value: unknown = selection) => {
    const waiting = host.capture(scope.signal);
    expect(send).toHaveBeenLastCalledWith(
      "acp:editor",
      expect.any(String),
      "capture",
      null
    );
    host.reply(frame, lastId(), value);
    const captured = await waiting;
    if (!captured) throw new Error("Expected a current capture");
    return captured;
  };
  host.publish(frame, "Title");
  return {
    host,
    frame,
    other,
    contents,
    send,
    changed,
    scope,
    call,
    lastId,
    capture,
  };
}

afterEach(() => vi.useRealTimers());

describe("AcpSelectionHost", () => {
  it("correlates captures and replies to the current project frame and exact target", async () => {
    const p = setup();
    p.host.publish(p.other, "Foreign");
    expect(p.host.label).toBe("Title");
    const waiting = p.host.capture(p.scope.signal);
    p.host.reply(p.other, p.lastId(), { targetId: randomUUID(), subject });
    p.host.reply(p.frame, "wrong-id", null);
    p.host.reply(p.frame, p.lastId(), selection);
    const captured = await waiting;
    expect(captured).toMatchObject({ ...selection, label: "Title" });
    const address = read();
    const result = captured!.deliver(address, p.call.signal);
    expect(p.send).toHaveBeenLastCalledWith(
      "acp:editor",
      p.lastId(),
      "invoke",
      {
        subject,
        targetId,
        operation: address.operation,
        expiresAtMs: expect.any(Number),
      }
    );
    p.host.reply(p.other, p.lastId(), { ...text, text: "Foreign" });
    p.host.reply(p.frame, p.lastId(), text);
    await expect(result).resolves.toEqual(text);
  });

  it("refuses a replaced frame or publication while a capture is pending", async () => {
    const p = setup();
    const waiting = p.host.capture(p.scope.signal);
    p.host.publish(p.frame, "Another");
    p.host.reply(p.frame, p.lastId(), selection);
    await expect(waiting).resolves.toBeUndefined();
    const captured = await p.capture();
    p.contents.mainFrame = p.other;
    expect(p.host.label).toBeUndefined();
    await expect(captured.deliver(read(), p.call.signal)).resolves.toEqual({
      kind: "stale",
    });
    await expect(p.host.capture(p.scope.signal)).resolves.toBeUndefined();
    expect(p.send).toHaveBeenCalledTimes(2);
  });

  it("checks both sides of a selection request, including path and revision", async () => {
    const p = setup();
    const captured = await p.capture();
    for (const stale of [
      { ...read(), targetId: randomUUID() },
      { ...read(), path: "/other.svg" },
      { ...read(), subject: { ...subject, path: "/other.svg" } },
    ])
      await expect(captured.deliver(stale, p.call.signal)).resolves.toEqual({
        kind: "stale",
      });
    expect(p.send).toHaveBeenCalledTimes(1);
    for (const stale of [
      { ...text, path: "/other.svg" },
      { ...text, revision: randomUUID() },
    ]) {
      const result = captured.deliver(read(), p.call.signal);
      p.host.reply(p.frame, p.lastId(), stale);
      await expect(result).resolves.toEqual({ kind: "stale" });
    }
  });

  it("does not accept another pin of the same SVG as the captured document", async () => {
    const p = setup();
    const placement = { boardPath: "/board.canvas", pinId: "first" };
    const document = {
      kind: "document",
      path: "/board.canvas/page.svg",
      placement,
    };
    const captured = await p.capture({ subject: document, targetId });
    const result = captured.deliver(
      { ...read(), operation: { kind: "inspect" } },
      p.call.signal
    );
    p.host.reply(p.frame, p.lastId(), {
      kind: "inspection",
      mode: "document",
      revision: targetId,
      path: document.path,
      total: 1,
      nextCursor: null,
      targets: [
        {
          kind: "document",
          placement: { ...placement, pinId: "second", layout: null },
        },
      ],
    });
    await expect(result).resolves.toEqual({ kind: "stale" });
  });

  it("lets a completed text edit update its label but never reuses the old capture", async () => {
    const p = setup();
    const captured = await p.capture();
    const edit = captured.deliver(
      {
        ...read(),
        operation: { kind: "replace-text", revision: targetId, text: "After" },
      },
      p.call.signal
    );
    p.host.publish(p.frame, "After");
    const receipt = { kind: "applied", path: subject.path, saved: false };
    p.host.reply(p.frame, p.lastId(), receipt);
    await expect(edit).resolves.toEqual(receipt);
    await expect(captured.deliver(read(), p.call.signal)).resolves.toEqual({
      kind: "stale",
    });
    expect(p.send).toHaveBeenCalledTimes(2);
  });

  it("cancels captures and individual tool calls without reusing a late reply", async () => {
    const p = setup();
    const captureSignal = new AbortController();
    const waiting = p.host.capture(captureSignal.signal);
    captureSignal.abort();
    await expect(waiting).resolves.toBeUndefined();
    const captured = await p.capture();
    const result = captured.deliver(read(), p.call.signal);
    const previous = p.lastId();
    p.call.abort();
    await expect(result).resolves.toEqual({ kind: "stale" });
    const next = captured.deliver(read(), new AbortController().signal);
    p.host.reply(p.frame, previous, text);
    p.scope.abort();
    await expect(next).resolves.toEqual({ kind: "stale" });
  });

  it("does not send expired edits or wait beyond the original tool deadline", async () => {
    vi.useFakeTimers();
    const p = setup();
    const captured = await p.capture();
    const expired = {
      ...read(),
      expiresAtMs: Date.now(),
      operation: {
        kind: "set-opacity" as const,
        revision: targetId,
        opacity: 0.5,
      },
    };
    await expect(captured.deliver(expired, p.call.signal)).resolves.toEqual({
      kind: "unavailable",
    });
    expect(p.send).toHaveBeenCalledTimes(1);
    const waiting = captured.deliver(
      { ...read(), expiresAtMs: Date.now() + 10 },
      p.call.signal
    );
    await vi.advanceTimersByTimeAsync(10);
    await expect(waiting).resolves.toEqual({ kind: "unavailable" });
  });

  it("revokes pending and future access immediately on clear, even on the same frame", async () => {
    const p = setup();
    const captured = await p.capture();
    const reading = captured.deliver(read(), p.call.signal);
    const previous = p.lastId();
    p.host.clear();
    expect(p.send).toHaveBeenLastCalledWith(
      "acp:editor",
      expect.any(String),
      "clear"
    );
    expect(p.host.label).toBeUndefined();
    expect(p.changed).toHaveBeenCalledTimes(2);
    p.host.publish(p.frame, "Title");
    p.host.reply(p.frame, previous, text);
    await expect(reading).resolves.toEqual({ kind: "stale" });
    await expect(captured.deliver(read(), p.call.signal)).resolves.toEqual({
      kind: "stale",
    });
    p.host.reset();
    p.host.clear();
    expect(p.send).toHaveBeenCalledTimes(3);
  });

  it("drops an invalid capture, tolerates a frame closing during clear and bounds requests", async () => {
    const p = setup();
    const malformed = p.host.capture(p.scope.signal);
    p.host.reply(p.frame, p.lastId(), {
      targetId,
      subject: { ...subject, path: "../invalid.svg" },
    });
    await expect(malformed).resolves.toBeUndefined();
    const waiting = Array.from({ length: 8 }, () =>
      p.host.capture(p.scope.signal)
    );
    await expect(p.host.capture(p.scope.signal)).resolves.toBeUndefined();
    expect(p.send).toHaveBeenCalledTimes(9);
    p.send.mockImplementationOnce(() => {
      throw new Error("Closed");
    });
    expect(() => p.host.clear()).not.toThrow();
    await expect(Promise.all(waiting)).resolves.toEqual(
      Array(8).fill(undefined)
    );
    expect(p.host.label).toBeUndefined();
  });
});

describe("Workbench ownership", () => {
  it("holds a cold link until the original project has mounted and restored this chat", async () => {
    const p = setup();
    const tabs = p.host.workbench;
    tabs.bind(() => "one");
    // The first did-start-navigation retires the frame after admission.
    const stale = tabs.open("one", "/stale.md");
    p.host.reset();
    expect(await stale).toBe(false);
    const opened = tabs.open("one", "/alpha.md");
    expect(p.send).not.toHaveBeenCalled();
    p.host.reply(p.frame, "workbench-ready", null);
    await Promise.resolve();
    expect(p.send).toHaveBeenCalledExactlyOnceWith(
      "acp:editor",
      expect.any(String),
      "workbench",
      { type: "activate", id: "one" }
    );
    p.host.reply(p.frame, p.lastId(), true);
    await vi.waitFor(() =>
      expect(p.send).toHaveBeenLastCalledWith(
        "acp:editor",
        expect.any(String),
        "workbench",
        expect.objectContaining({ type: "open", id: "one", path: "/alpha.md" })
      )
    );
    p.host.reply(p.frame, p.lastId(), true);
    expect(await opened).toBe(true);
  });

  it("does not forward a cold request across a replaced frame or project", async () => {
    const p = setup();
    const tabs = p.host.workbench;
    tabs.bind(() => "one");
    const opened = tabs.open("one", "/alpha.md");
    p.contents.mainFrame = p.other;
    p.host.reply(p.other, "workbench-ready", null);
    expect(await opened).toBe(false);
    expect(p.send).not.toHaveBeenCalled();
    expect(p.other.send).toHaveBeenCalledExactlyOnceWith(
      "acp:editor",
      expect.any(String),
      "workbench",
      { type: "activate", id: "one" }
    );
    p.host.reset();
    const next = setup();
    next.host.workbench.bind(() => "one");
    const cancelled = next.host.workbench.open("one", "/alpha.md");
    next.host.reset();
    expect(await cancelled).toBe(false);
  });

  it("restores only in the project frame and rejects stale links and traversal", async () => {
    const p = setup();
    let current = "one";
    const tabs = p.host.workbench;
    tabs.bind(() => current);
    p.host.reply(p.other, "workbench-ready", null);
    expect(p.send).not.toHaveBeenCalled();
    p.host.reply(p.frame, "workbench-ready", null);
    expect(p.send).toHaveBeenLastCalledWith(
      "acp:editor",
      expect.any(String),
      "workbench",
      { type: "activate", id: "one" }
    );
    p.host.publish(p.frame, undefined);
    p.host.reply(p.frame, p.lastId(), true);
    expect(await tabs.ready("one")).toBe(true);
    expect(await tabs.open("one", "/../outside")).toBe(false);
    expect(await tabs.open("other", "/valid.svg")).toBe(false);
    expect(p.send).toHaveBeenCalledOnce();
    const prepared = tabs.prepare("one", "two");
    await vi.waitFor(() => expect(p.send).toHaveBeenCalledTimes(2));
    p.host.reply(p.frame, p.lastId(), true);
    expect(await prepared).toBe(true);
    current = "two";
    const opening = tabs.activate(current);
    p.host.reply(p.frame, p.lastId(), true);
    expect(await opening).toBe(true);
    expect(await tabs.open("one", "/valid.svg")).toBe(false);
    const pending = tabs.open("two", "/valid.svg");
    await vi.waitFor(() =>
      expect(p.send).toHaveBeenLastCalledWith(
        "acp:editor",
        expect.any(String),
        "workbench",
        {
          type: "open",
          id: "two",
          path: "/valid.svg",
          expiresAtMs: expect.any(Number),
        }
      )
    );
    p.host.reset();
    p.host.reply(p.frame, p.lastId(), true);
    expect(await pending).toBe(false);
    const restored = tabs.ready("two");
    p.host.reset();
    expect(await restored).toBe(false);
  });
});
