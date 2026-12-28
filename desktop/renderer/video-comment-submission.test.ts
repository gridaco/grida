import { expect, it, vi } from "vitest";
import { VideoCommentDeliveryError } from "./video-comment-delivery";
import { VideoCommentSubmission } from "./video-comment-submission";

const target = {
  projectId: "film",
  workspaceId: "workspace",
  window: null,
  target: "chat-scope",
};
const comment = { text: "", label: "Frame 7", context: "Captured target" };
type Destination = ReturnType<
  ConstructorParameters<typeof VideoCommentSubmission>[0]
>;

function fixture() {
  let destination: Destination = target;
  const deliver =
    vi.fn<ConstructorParameters<typeof VideoCommentSubmission>[1]>();
  const submission = new VideoCommentSubmission(() => destination, deliver);
  return {
    submission,
    deliver,
    setDestination(next?: Destination) {
      destination = next;
      submission.refreshDestination();
    },
  };
}

it("uses the original turn and the final note when dictation finishes", async () => {
  const { submission, deliver, setDestination } = fixture();
  const original = { ...target, turnId: "original" };
  setDestination(original);
  const submit = submission.captureSubmit();
  setDestination({ ...target, turnId: "next" });
  const dictated = { ...comment, text: "Trim this frame" };
  deliver
    .mockRejectedValueOnce(new Error("Send failed"))
    .mockResolvedValueOnce();

  expect(submit(dictated)).toBeUndefined();
  await Promise.resolve();
  const { id } = submission.read()!;
  submission.retry(id);
  await Promise.resolve();
  expect(deliver).toHaveBeenCalledTimes(2);
  for (const [payload, requestId, destination] of deliver.mock.calls) {
    expect(payload).toEqual(dictated);
    expect(requestId).toBe(id);
    expect(destination).toEqual(original);
  }
});

it.each([
  { ...target, projectId: "other-film" },
  { ...target, workspaceId: "other-workspace" },
  { ...target, window: "pop-out" },
  { ...target, target: "other-chat" },
  undefined,
])("refuses to redirect dictation when the destination becomes %o", (next) => {
  const { submission, deliver, setDestination } = fixture();
  const submit = submission.captureSubmit();
  setDestination(next);
  expect(submit(comment)).toMatch("Chat changed");
  expect(deliver).not.toHaveBeenCalled();
  expect(submission.read()).toBeNull();
});

it("does not send dictation to a chat that appeared after Send", () => {
  const { submission, deliver, setDestination } = fixture();
  setDestination();
  const submit = submission.captureSubmit();
  setDestination(target);
  expect(submit(comment)).toMatch("Chat is not ready");
  expect(deliver).not.toHaveBeenCalled();
  expect(submission.read()).toBeNull();
});

it("takes ownership synchronously and frees the slot on acceptance", async () => {
  const { submission, deliver } = fixture();
  const pending = Promise.withResolvers<void>();
  deliver.mockReturnValueOnce(pending.promise);
  const changed = vi.fn<() => void>();
  const unsubscribe = submission.subscribe(changed);

  expect(submission.trySubmit(comment)).toBeUndefined();
  const entry = submission.read()!;
  expect(entry).toMatchObject({ label: "Frame 7", status: "sending" });
  expect(changed).toHaveBeenCalledOnce();
  submission.dismiss(entry.id);
  submission.retry(entry.id);
  expect(submission.trySubmit({ ...comment, text: "Another draft" })).toMatch(
    "previous comment"
  );
  expect(deliver).toHaveBeenCalledOnce();

  pending.resolve();
  await pending.promise;
  expect(submission.read()).toBeNull();
  expect(changed).toHaveBeenCalledTimes(2);
  unsubscribe();
});

it("retries the same captured input and ID after the authoring surface is gone", async () => {
  const { submission, deliver } = fixture();
  const image = new File(["frame"], "frame.jpg");
  const draft = { ...comment, text: "Keep this note", image };
  deliver.mockRejectedValueOnce(new Error("Send failed"));

  expect(submission.trySubmit(draft)).toBeUndefined();
  draft.text = "New draft text";
  await Promise.resolve();
  const failed = submission.read()!;
  expect(failed).toMatchObject({
    status: "failed",
    text: "Keep this note",
    message: "Send failed",
    canRetry: true,
  });
  expect(submission.trySubmit(draft)).toMatch("previous comment");

  deliver.mockResolvedValueOnce();
  submission.retry(failed.id);
  expect(submission.read()?.status).toBe("retrying");
  submission.retry(failed.id);
  await Promise.resolve();
  expect(deliver).toHaveBeenCalledTimes(2);
  for (const [payload, id, destination] of deliver.mock.calls) {
    expect(payload).toEqual({ ...comment, text: "Keep this note", image });
    expect(payload.image).toBe(image);
    expect(id).toBe(failed.id);
    expect(destination).toEqual(target);
  }
  expect(submission.read()).toBeNull();
});

it("keeps an ambiguous send unconfirmed through a failed verification retry", async () => {
  const { submission, deliver } = fixture();
  deliver
    .mockRejectedValueOnce(new VideoCommentDeliveryError("Reply lost", true))
    .mockRejectedValueOnce(new Error("Chat is busy"))
    .mockResolvedValueOnce();

  submission.trySubmit(comment);
  await Promise.resolve();
  const { id } = submission.read()!;
  expect(submission.read()).toMatchObject({ status: "unconfirmed" });
  submission.retry(id);
  await Promise.resolve();
  expect(submission.read()).toMatchObject({ id, status: "unconfirmed" });
  submission.retry(id);
  await Promise.resolve();
  expect(deliver.mock.calls.map(([, id]) => id)).toEqual([id, id, id]);
  expect(submission.read()).toBeNull();
});

it("refuses unknown destinations and fences retry against a different scope", async () => {
  const { submission, deliver, setDestination } = fixture();
  setDestination();
  expect(submission.trySubmit(comment)).toMatch("Chat is not ready");
  expect(submission.read()).toBeNull();

  setDestination(target);
  expect(submission.trySubmit({ ...comment, context: "" })).toMatch("target");
  expect(submission.read()).toBeNull();
  expect(deliver).not.toHaveBeenCalled();
  deliver.mockRejectedValueOnce(new Error("Send failed"));
  submission.trySubmit(comment);
  await Promise.resolve();
  const { id } = submission.read()!;
  setDestination({ ...target, target: "different-chat" });
  expect(submission.read()?.canRetry).toBe(false);
  submission.retry(id);
  expect(deliver).toHaveBeenCalledOnce();
  setDestination(target);
  expect(submission.read()?.canRetry).toBe(true);
  submission.dismiss(id);
  expect(submission.read()).toBeNull();
});

it("ignores late results and actions after the owning project resets", async () => {
  const { submission, deliver } = fixture();
  const oldSend = Promise.withResolvers<void>();
  const newSend = Promise.withResolvers<void>();
  deliver
    .mockReturnValueOnce(oldSend.promise)
    .mockReturnValueOnce(newSend.promise);
  submission.trySubmit(comment);
  const oldId = submission.read()!.id;
  submission.reset();
  expect(deliver.mock.calls[0]?.[3].aborted).toBe(true);
  submission.trySubmit({ ...comment, label: "New target" });
  submission.dismiss(oldId);
  submission.retry(oldId);
  oldSend.reject(new Error("Old reply"));
  await Promise.resolve();
  expect(submission.read()).toMatchObject({
    label: "New target",
    status: "sending",
  });
  newSend.resolve();
  await newSend.promise;
  expect(submission.read()).toBeNull();
});
