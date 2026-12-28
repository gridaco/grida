import { expect, it, vi } from "vitest";
import { VideoCommentChat } from "./video-comment-chat";
import { VideoCommentWindow } from "./video-comment-window";

const comment = { text: "", context: "Frame 7", label: "Frame 7" };

function chatFixture(scope: number, selected: string | null, ready = true) {
  const listeners = new Set<() => void>();
  const chat = new VideoCommentChat();
  const submit = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const unbind = chat.bind({
    get capturedInputScope() {
      return ready ? scope : null;
    },
    read: () => ({ scope, selected }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    submitCapturedInput: submit,
  });
  return {
    chat,
    submit,
    unbind,
    select(nextScope: number, nextSelected: string | null, nextReady = true) {
      scope = nextScope;
      selected = nextSelected;
      ready = nextReady;
      for (const listener of listeners) listener();
    },
  };
}

it("refuses a captured destination that changes while Chat is loading", async () => {
  const { chat, select, submit, unbind } = chatFixture(1, "chat-a", false);
  try {
    const target = chat.readTarget()!;
    expect(target).toBeDefined();
    const sending = chat.submit(
      comment,
      "comment-a",
      AbortSignal.timeout(1_000),
      target
    );
    select(2, "chat-b");
    await expect(sending).rejects.toThrow(
      "The original chat is no longer selected"
    );
    expect(submit).not.toHaveBeenCalled();
  } finally {
    unbind();
  }
});

it("keeps a destination as its new draft becomes a saved chat", async () => {
  const { chat, select, submit, unbind } = chatFixture(1, null);
  try {
    const target = chat.readTarget()!;
    expect(target).toBeDefined();
    submit.mockImplementationOnce(async () => select(1, "saved-chat"));
    await chat.submit(comment, "comment-a", AbortSignal.timeout(1_000), target);
    expect(chat.readTarget()).toBe(target);
    await chat.submit(comment, "comment-a", AbortSignal.timeout(1_000), target);
    expect(submit).toHaveBeenCalledOnce();
  } finally {
    unbind();
  }
});

it("advertises the paired window's scope and rejects a stale target", async () => {
  const { chat, select, submit, unbind } = chatFixture(1, "chat-a");
  const channel = crypto.randomUUID();
  const seen = vi.fn<(target: string | undefined) => void>();
  const unwatch = VideoCommentWindow.watchTarget(channel, seen);
  const close = VideoCommentWindow.listen(channel, chat);
  try {
    const oldTarget = chat.readTarget()!;
    expect(oldTarget).toBeDefined();
    await vi.waitFor(() =>
      expect(seen).toHaveBeenLastCalledWith(oldTarget, undefined)
    );
    select(2, "chat-b");
    const target = chat.readTarget()!;
    expect(target).toBeDefined();
    expect(target).not.toBe(oldTarget);
    await vi.waitFor(() =>
      expect(seen).toHaveBeenLastCalledWith(target, undefined)
    );

    await expect(
      VideoCommentWindow.submit(
        channel,
        comment,
        "stale-comment",
        AbortSignal.timeout(1_000),
        oldTarget
      )
    ).rejects.toThrow("The original chat is no longer selected");
    expect(submit).not.toHaveBeenCalled();

    await VideoCommentWindow.submit(
      channel,
      comment,
      "current-comment",
      AbortSignal.timeout(1_000),
      target
    );
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requestId: "current-comment" }),
      2
    );
  } finally {
    unwatch();
    close();
    unbind();
  }
});

it("reports cancellation after dispatch as an unconfirmed send", async () => {
  const { chat, submit, unbind } = chatFixture(1, "chat-a");
  const started = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<void>();
  submit.mockImplementationOnce(() => {
    started.resolve();
    return accepted.promise;
  });
  const channel = crypto.randomUUID();
  const close = VideoCommentWindow.listen(channel, chat);
  try {
    const abort = new AbortController();
    const target = chat.readTarget()!;
    expect(target).toBeDefined();
    const sending = VideoCommentWindow.submit(
      channel,
      comment,
      "comment-a",
      abort.signal,
      target
    );
    await Promise.all([
      expect(sending).rejects.toMatchObject({ unconfirmed: true }),
      started.promise.then(() =>
        abort.abort(new Error("The chat window changed."))
      ),
    ]);
    expect(submit).toHaveBeenCalledOnce();
  } finally {
    close();
    unbind();
    accepted.resolve();
  }
});
