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
