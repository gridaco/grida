import { expect, it, vi } from "vitest";
import type { NativeChatController } from "@/lib/agent-chat/native-chat-controller";
import type { VideoHostState } from "../src/bridge/video-comment";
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

it("waits for the window route before allowing an inline send", async () => {
  const { video, submit, bind } = await setup(1, { windowKnown: false });
  bind();
  await expect(video.submitComment(note, "note-one")).rejects.toThrow(
    "Chat is not ready"
  );
  expect(submit).not.toHaveBeenCalled();
  video.setCommentWindow(false);
  await video.submitComment(note, "note-one");
  expect(submit).toHaveBeenCalledOnce();
});

it("leaves a comment unsent when the selected chat is unavailable", async () => {
  const { video, submit, select, bind } = await setup(null);
  bind();
  vi.useFakeTimers();
  try {
    await Promise.all([
      expect(video.submitComment(note, "note-one")).rejects.toThrow(
        "Chat is not ready"
      ),
      vi.runAllTimersAsync(),
    ]);
    select(2);
    expect(submit).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("passes the capture directly and fences retries to the original chat", async () => {
  const { video, submit, select, bind } = await setup(1);
  bind();
  const image = new File(["image"], "Video frame.jpg", { type: "image/jpeg" });

  submit.mockRejectedValueOnce(new Error("Send failed"));
  await expect(
    video.submitComment({ ...note, image }, "note-one")
  ).rejects.toThrow("Send failed");
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    {
      requestId: "note-one",
      text: note.text,
      messageContext: {
        modelText: "N4 editor context captured with this comment\nFrame 7",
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
  await expect(video.submitComment(note, "note-one")).rejects.toThrow(
    "The chat changed"
  );
  expect(submit).toHaveBeenCalledTimes(1);
  await video.submitComment({ ...note, text: "Edited note" }, "note-two");
  expect(submit).toHaveBeenLastCalledWith(
    expect.objectContaining({ requestId: "note-two" }),
    2
  );
});

it("waits for its attachment and can retry the same saved chat after reattaching", async () => {
  const { video, submit, bind, select } = await setup(null);
  submit.mockRejectedValueOnce(new Error("Send failed"));
  const first = video.submitComment(note, "note-one");
  const unbind = bind();
  expect(submit).not.toHaveBeenCalled();
  select(1);
  await expect(first).rejects.toThrow("Send failed");
  unbind();

  const retry = video.submitComment(note, "note-one");
  bind();
  await retry;
  expect(submit).toHaveBeenCalledTimes(2);
  await video.submitComment(note, "note-one");
  expect(submit).toHaveBeenCalledTimes(2);
});

it("cancels a waiting comment when the window changes video projects", async () => {
  const { video, submit, bind, openAnotherVideo } = await setup(1);
  const sending = video.submitComment(note, "note-one");
  openAnotherVideo();
  bind();
  await expect(sending).rejects.toThrow("The video project changed");
  expect(submit).not.toHaveBeenCalled();
});

it("keeps a comment unsent if the visible thread changes while it is loading", async () => {
  const { video, submit, bind, select } = await setup(null, {
    selectedScope: 1,
  });
  bind();
  const sending = video.submitComment(note, "loading-chat");
  select(2);
  await expect(sending).rejects.toThrow("The chat changed");
  expect(submit).not.toHaveBeenCalled();
});

it("pauses new popup comments while returning a draft and lets an accepted send settle", async () => {
  const popup = new VideoCommentChat();
  const { submit, bind } = await setup(1);
  bind(popup);
  const accepted = Promise.withResolvers<void>();
  submit.mockReturnValueOnce(accepted.promise);
  const { signal } = new AbortController();

  const sending = popup.submit(note, "first", signal);
  await Promise.resolve();
  expect(submit).toHaveBeenCalledOnce();
  popup.setReturning(true);
  accepted.resolve();
  await sending;

  await expect(popup.submit(note, "second", signal)).rejects.toThrow(
    "Wait for Chat to finish returning"
  );
  expect(submit).toHaveBeenCalledOnce();
  popup.setReturning(false);
  await popup.submit(note, "second", signal);
  expect(submit).toHaveBeenCalledTimes(2);
});

it("sends to the selected pop-out chat and fences retries when the pop-out closes", async () => {
  const { video, submit: inline, bind } = await setup(1);
  bind();
  const popup = new VideoCommentChat();
  const { submit: detached, bind: bindDetached, select } = await setup(3);
  bindDetached(popup);
  const channel = crypto.randomUUID();
  video.setCommentWindow(true, channel);
  select(4);
  detached.mockRejectedValueOnce(new Error("Send failed"));
  const sending = video.submitComment(note, "in-popup");
  // Simulate a pop-out which attaches after the first probe was sent.
  const close = VideoCommentWindow.listen(channel, popup);
  try {
    await expect(sending).rejects.toThrow("Send failed");
    expect(detached).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requestId: "in-popup", text: note.text }),
      4
    );
    expect(inline).not.toHaveBeenCalled();

    video.setCommentWindow(false);
    await expect(video.submitComment(note, "in-popup")).rejects.toThrow(
      "The chat window changed"
    );
    expect(inline).not.toHaveBeenCalled();
    await video.submitComment(note, "back-inline");
    expect(inline).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requestId: "back-inline" }),
      1
    );
  } finally {
    close();
  }
});
