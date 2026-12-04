import { expect, it, vi } from "vitest";
import type { NativeChatController } from "@/lib/agent-chat/native-chat-controller";
import type { VideoHostState } from "../src/bridge/video-comment";
import { VideoWorkspaceController } from "./video-workspace-controller";

const workspace = {
  id: "video-workspace",
  root: "/fixture/video-workspace",
  name: "Video Workspace",
  opened_at: 0,
  pinned: false,
};
const note = { text: "Tighten this cut", context: "Frame 7" };

async function setup(initialScope: number | null) {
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
    read: () => ({ selected: scope === null ? null : `chat-${scope}` }),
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
    bind: () => video.bindChat(workspace.id, chat),
    openAnotherVideo: () =>
      publish({ chatOpen: true, projectId: "another-project", workspace }),
    select: (next: number) => {
      scope = next;
      listener();
    },
  };
}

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
    expect(video.read().needsCommentChat).toBe(false);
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
        modelText: "Video comment context\nFrame 7",
        displayParts: [],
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

it("requests an attachment only while sending and can retry the same saved chat after reattaching", async () => {
  const { video, submit, bind, select } = await setup(null);
  submit.mockRejectedValueOnce(new Error("Send failed"));
  const first = video.submitComment(note, "note-one");
  expect(video.read().needsCommentChat).toBe(true);
  const unbind = bind();
  expect(submit).not.toHaveBeenCalled();
  select(1);
  await expect(first).rejects.toThrow("Send failed");
  expect(video.read().needsCommentChat).toBe(false);
  unbind();

  const retry = video.submitComment(note, "note-one");
  expect(video.read().needsCommentChat).toBe(true);
  bind();
  await retry;
  expect(video.read().needsCommentChat).toBe(false);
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
  expect(video.read().needsCommentChat).toBe(false);
});
