import { expect, it, vi } from "vitest";
import type { NativeChatController } from "@/lib/agent-chat/native-chat-controller";
import type { AcpBridge, AcpView } from "../src/acp-contract";
import type { VideoHostState } from "../src/bridge/video-comment";
import { AcpVideoInput } from "./acp-video-input";
import { VideoCommentChat } from "./video-comment-chat";
import { VideoCommentWindow } from "./video-comment-window";
import { VideoWorkspaceController } from "./video-workspace-controller";

const workspace = {
  id: "video-workspace",
  root: "/fixture/video-workspace",
  name: "Video Workspace",
  opened_at: 0,
  pinned: false,
};
const note = { text: "Tighten this cut", context: "Frame 7", label: "Frame 7" };

function localChat(agent: AcpView["agent"]) {
  const film = { projectId: "video-project", channel: crypto.randomUUID() };
  const view: AcpView = {
    workspace: workspace.name,
    film,
    agent,
    chatId: "film-chat",
    chats: [],
    agents: [{ agent, available: true }],
    draft: "Keep this for later",
    status: "idle",
    messages: [],
    permissions: [],
  };
  const listeners = new Set<() => void>();
  const controller = {
    read: () => ({ view }),
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
  };
  const dispatch = vi.fn<AcpBridge["dispatch"]>().mockResolvedValue(undefined);
  return {
    controller,
    dispatch,
    film,
    view,
    publish(change: Partial<AcpView>) {
      Object.assign(view, change);
      for (const notify of listeners) notify();
    },
  };
}

async function setup(
  initialScope: number | null,
  { selectedScope = initialScope, windowKnown = true } = {}
) {
  let publish = (_state: VideoHostState) => {};
  const video = new VideoWorkspaceController({
    read: async () => ({
      chatOpen: true,
      projectId: "video-project",
      workspace,
    }),
    subscribe: (listener) => {
      publish = listener;
      return () => {};
    },
  });
  video.mount();
  if (windowKnown) video.setCommentWindow(false);
  await Promise.resolve();

  let scope = initialScope;
  let listener = () => {};
  const submit = vi
    .fn<NativeChatController["submitCapturedInput"]>()
    .mockResolvedValue(undefined);
  const chat = {
    get capturedInputScope() {
      return scope;
    },
    read: () => ({
      scope: selectedScope ?? 0,
      selected: selectedScope === null ? null : `chat-${selectedScope}`,
    }),
    subscribe: (notify: () => void) => {
      listener = notify;
      return () => {
        listener = () => {};
      };
    },
    submitCapturedInput: submit,
  };
  return {
    video,
    submit,
    bind: (target = video.commentChat) => target.bind(chat),
    openAnotherVideo: () =>
      publish({ chatOpen: true, projectId: "another-project", workspace }),
    select: (next: number) => {
      selectedScope = next;
      scope = next;
      listener();
    },
  };
}

it("requires a known window route and chat before taking ownership", async () => {
  const { video, submit, bind } = await setup(1, { windowKnown: false });
  expect(video.trySubmitComment(note)).toMatch("Chat is not ready");
  video.setCommentWindow(false);
  expect(video.trySubmitComment(note)).toMatch("Chat is not ready");
  bind();

  expect(video.trySubmitComment(note)).toBeUndefined();
  await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(video.commentSubmission.read()).toBeNull();
});

it.each(["codex", "claude"] as const)(
  "delivers a follow-up frame to the running %s chat without touching its draft",
  async (agent) => {
    const { video } = await setup(1);
    const chat = localChat(agent);
    const unbind = video.commentChat.bind(
      new AcpVideoInput(chat.controller, chat)
    );
    try {
      expect(video.trySubmitComment(note)).toBeUndefined();
      const first = video.commentSubmission.read()!.id;
      await vi.waitFor(() => expect(video.commentSubmission.read()).toBeNull());
      chat.publish({ status: "running", turnId: "turn-1" });
      const frame = new Uint8Array([255, 216, 255, 217]);
      const image = new File([frame], "frame.jpg", { type: "image/jpeg" });
      const next = { label: "Frame 15", context: "Frame 15", text: "", image };
      expect(video.trySubmitComment(next)).toBeUndefined();
      chat.publish({ turnId: "turn-2" });
      const second = video.commentSubmission.read()!.id;
      expect(second).not.toBe(first);
      await vi.waitFor(() => expect(video.commentSubmission.read()).toBeNull());
      expect(chat.dispatch).toHaveBeenCalledTimes(2);
      expect(chat.dispatch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "capturedInput",
          requestId: second,
          agent,
          turnId: "turn-1",
          chatId: chat.view.chatId,
          projectId: chat.film.projectId,
          text: "",
          frame,
          messageContext: expect.objectContaining({
            modelText: expect.stringContaining("Frame 15"),
          }),
        })
      );
      expect(chat.view.draft).toBe("Keep this for later");
    } finally {
      unbind();
    }
  }
);

it("keeps a failed detached clip comment retryable with its original identity", async () => {
  const { video } = await setup(1);
  const chat = localChat("claude");
  chat.publish({ status: "running", turnId: "turn-1" });
  chat.dispatch.mockRejectedValueOnce(
    new Error(
      "Error invoking remote method 'acp:dispatch': Error: Lost the receipt."
    )
  );
  const close = AcpVideoInput.popup(chat)(chat.controller);
  video.setCommentWindow(true, chat.film.channel);
  try {
    const clip = { ...note, label: "Opening clip", context: "Clip 1" };
    await vi.waitFor(() =>
      expect(video.trySubmitComment(clip)).toBeUndefined()
    );
    // The popup will answer its readiness probe on a later event loop turn.
    chat.publish({ turnId: "turn-2" });
    const { id } = video.commentSubmission.read()!;
    await vi.waitFor(() =>
      expect(video.commentSubmission.read()).toMatchObject({
        id,
        status: "unconfirmed",
        message: "Lost the receipt.",
        label: clip.label,
        text: clip.text,
        canRetry: true,
      })
    );
    chat.publish({ turnId: "turn-3" });
    video.commentSubmission.retry(id);
    await vi.waitFor(() => expect(video.commentSubmission.read()).toBeNull());
    expect(chat.dispatch).toHaveBeenCalledTimes(2);
    expect(chat.dispatch.mock.calls[1]?.[0]).toMatchObject({
      turnId: "turn-1",
    });
    expect(chat.dispatch.mock.calls[1]).toEqual(chat.dispatch.mock.calls[0]);
  } finally {
    video.setCommentWindow(false);
    close();
  }
});

it("never redirects a frame to a different chat while reading its bytes", async () => {
  const { video } = await setup(1);
  const chat = localChat("codex");
  const unbind = video.commentChat.bind(
    new AcpVideoInput(chat.controller, chat)
  );
  try {
    const image = new File(["frame"], "frame.jpg", { type: "image/jpeg" });
    const pending = Promise.withResolvers<ArrayBuffer>();
    const read = vi
      .spyOn(image, "arrayBuffer")
      .mockReturnValueOnce(pending.promise);
    expect(video.trySubmitComment({ ...note, image })).toBeUndefined();
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    chat.publish({ chatId: "another-chat" });
    pending.resolve(new ArrayBuffer(5));
    await vi.waitFor(() =>
      expect(video.commentSubmission.read()).toMatchObject({
        status: "failed",
        text: note.text,
        canRetry: false,
      })
    );
    expect(chat.dispatch).not.toHaveBeenCalled();
    chat.publish({ chatId: "film-chat" });
    expect(video.commentSubmission.read()?.canRetry).toBe(true);
  } finally {
    unbind();
  }
});

it("passes the capture directly and fences retries to the original chat", async () => {
  const { video, submit, select, bind } = await setup(1);
  bind();
  const image = new File(["image"], "Video frame.jpg", { type: "image/jpeg" });

  submit.mockRejectedValueOnce(new Error("Send failed"));
  expect(video.trySubmitComment({ ...note, image })).toBeUndefined();
  const { id } = video.commentSubmission.read()!;
  await vi.waitFor(() =>
    expect(video.commentSubmission.read()).toMatchObject({
      message: "Send failed",
      canRetry: true,
    })
  );
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    {
      requestId: id,
      text: note.text,
      messageContext: {
        modelText: "Nothing editor context captured with this comment\nFrame 7",
        displayParts: [
          { kind: "film.comment", version: 1, data: { label: note.label } },
        ],
      },
      image,
    },
    1
  );
  expect(submit.mock.calls[0]?.[0].image).toBe(image);
  select(2);
  expect(video.commentSubmission.read()?.canRetry).toBe(false);
  video.commentSubmission.retry(id);
  expect(submit).toHaveBeenCalledTimes(1);

  video.commentSubmission.dismiss(id);
  expect(
    video.trySubmitComment({ ...note, text: "Edited note" })
  ).toBeUndefined();
  await vi.waitFor(() =>
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: "Edited note" }),
      2
    )
  );
});

it("can retry when the same saved chat reattaches to the Film window", async () => {
  const { video, submit, bind } = await setup(1);
  const unbind = bind();
  submit.mockRejectedValueOnce(new Error("Send failed"));
  expect(video.trySubmitComment(note)).toBeUndefined();
  const { id } = video.commentSubmission.read()!;
  await vi.waitFor(() =>
    expect(video.commentSubmission.read()).toMatchObject({
      id,
      message: "Send failed",
      canRetry: true,
    })
  );
  unbind();
  expect(video.commentSubmission.read()?.canRetry).toBe(false);

  bind();
  expect(video.commentSubmission.read()?.canRetry).toBe(true);
  video.commentSubmission.retry(id);
  await vi.waitFor(() => expect(video.commentSubmission.read()).toBeNull());
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
});

it("clears a waiting submission when the window changes video projects", async () => {
  const { video, submit, bind, select, openAnotherVideo } = await setup(null, {
    selectedScope: 1,
  });
  bind();
  expect(video.trySubmitComment(note)).toBeUndefined();
  openAnotherVideo();
  select(1);

  await Promise.resolve();
  expect(video.commentSubmission.read()).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

it("keeps a comment unsent if the selected thread changes while it is loading", async () => {
  const { video, submit, bind, select } = await setup(null, {
    selectedScope: 1,
  });
  bind();
  expect(video.trySubmitComment(note)).toBeUndefined();
  select(2);
  await vi.waitFor(() =>
    expect(video.commentSubmission.read()).toMatchObject({
      status: "failed",
      canRetry: false,
    })
  );
  expect(submit).not.toHaveBeenCalled();
});

it("pauses new popup comments while returning a draft and lets an accepted send settle", async () => {
  const popup = new VideoCommentChat();
  const { submit, bind } = await setup(1);
  bind(popup);
  const accepted = Promise.withResolvers<void>();
  submit.mockReturnValueOnce(accepted.promise);
  const { signal } = new AbortController();
  const target = popup.readTarget()!;

  const sending = popup.submit(note, "first", signal, target);
  await Promise.resolve();
  expect(submit).toHaveBeenCalledOnce();
  popup.setReturning(true);
  accepted.resolve();
  await sending;

  await expect(popup.submit(note, "second", signal, target)).rejects.toThrow(
    "Wait for Chat to finish returning"
  );
  expect(submit).toHaveBeenCalledOnce();
  popup.setReturning(false);
  await popup.submit(note, "second", signal, target);
  expect(submit).toHaveBeenCalledTimes(2);
});

it("sends to the selected pop-out chat and fences retry when it closes", async () => {
  const { video, submit: inline, bind } = await setup(1);
  bind();
  const popup = new VideoCommentChat();
  const { submit: detached, bind: bindDetached, select } = await setup(3);
  bindDetached(popup);
  const channel = crypto.randomUUID();
  video.setCommentWindow(true, channel);
  expect(video.trySubmitComment(note)).toMatch("Chat is not ready");

  select(4);
  detached.mockRejectedValueOnce(new Error("Send failed"));
  const close = VideoCommentWindow.listen(channel, popup);
  try {
    // The popup must advertise the selected scope before Film takes the draft.
    await vi.waitFor(() =>
      expect(video.trySubmitComment(note)).toBeUndefined()
    );
    const { id } = video.commentSubmission.read()!;
    await vi.waitFor(() =>
      expect(video.commentSubmission.read()).toMatchObject({
        message: "Send failed",
        canRetry: true,
      })
    );
    expect(detached).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requestId: id, text: note.text }),
      4
    );
    expect(inline).not.toHaveBeenCalled();

    video.setCommentWindow(false);
    expect(video.commentSubmission.read()?.canRetry).toBe(false);
    video.commentSubmission.retry(id);
    expect(inline).not.toHaveBeenCalled();
    video.commentSubmission.dismiss(id);
    expect(video.trySubmitComment(note)).toBeUndefined();
    await vi.waitFor(() =>
      expect(inline).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: note.text }),
        1
      )
    );
  } finally {
    video.setCommentWindow(false);
    close();
  }
});
