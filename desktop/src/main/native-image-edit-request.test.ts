import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { NativeImageEditRequest } from "./native-image-edit-request";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPQiFoARAwQCgAd5gSJoVLBMgAAAABJRU5ErkJggg==";
const sha256 = createHash("sha256")
  .update(Buffer.from(png, "base64"))
  .digest("hex");
const scope = {
  sessionId: "chat",
  turnId: "turn",
  callId: "native-operation",
  toolCallId: "source-tool-call",
  imageBinding: "a".repeat(64),
};
const start = {
  ...scope,
  proof: "12345678-1234-4abc-8def-123456789abc",
  prompt: "Make the teal circle magenta.",
  model: "gpt-image-2@chatgpt-subscription",
  background: "opaque",
  reference: { kind: "attachment", id: "input/attachment", png, sha256 },
};

it("normalizes native operation authority and keeps the exact source digest in the witness", () => {
  const parsed = NativeImageEditRequest.parse(start);
  expect(parsed?.request).toMatchObject({ scope, reference: start.reference });
  expect(parsed?.witness).toMatchObject({
    scope,
    proof: start.proof,
    reference: { kind: "attachment", id: "input/attachment", sha256 },
  });
  expect(parsed?.witness.reference).not.toHaveProperty("png");
});

it("preserves the normalized Library marker without allowing it on other sources", () => {
  const reference = {
    kind: "library",
    id: "12345678-1234-4abc-8def-123456789abc",
    png,
    sha256,
    originalPng: false,
  };
  const parsed = NativeImageEditRequest.parse({ ...start, reference });
  expect(parsed?.witness.reference).toMatchObject({ originalPng: false });
  expect(
    NativeImageEditRequest.parse({
      ...start,
      reference: { ...start.reference, originalPng: false },
    })
  ).toBeUndefined();
});

it("refuses mutated bytes, workspace traversal, extra input and a recovery with a reference", () => {
  expect(
    NativeImageEditRequest.parse({
      ...start,
      reference: { ...start.reference, sha256: "f".repeat(64) },
    })
  ).toBeUndefined();
  expect(
    NativeImageEditRequest.parse({
      ...start,
      reference: {
        ...start.reference,
        kind: "workspace",
        path: "../outside.png",
      },
    })
  ).toBeUndefined();
  expect(
    NativeImageEditRequest.parse({ ...start, routeUrl: "https://example.test" })
  ).toBeUndefined();
  expect(NativeImageEditRequest.recovery(scope)).toEqual(scope);
  expect(
    NativeImageEditRequest.recovery({ ...scope, reference: start.reference })
  ).toBeUndefined();
});
