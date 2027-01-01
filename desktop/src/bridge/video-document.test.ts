// GRIDA-SEC-004 — the viewer adapter preserves the SDK's granted document.
import { expect, it, vi } from "vitest";
import { VideoDocument } from "./video-document";

it("transfers scene definitions as one string and leaves binary pictures intact", async () => {
  const snapshot = { name: "Title", definitions: { scene: { layers: [] } } };
  const parked = { rgba: new Uint8Array([1, 2, 3, 4]) };
  const document = { snapshot, revision: 7 };
  const reopened = { ...document, parked };
  const inspect = VideoDocument.pack("nothing.viewer.inspect", document);
  const current = VideoDocument.pack("nothing.viewer.inspectCurrent", document);
  const reopen = VideoDocument.pack("nothing.viewer.reopen", reopened);
  for (const reply of [inspect, current, reopen]) {
    expect(reply).toMatchObject({ snapshot: JSON.stringify(snapshot) });
  }
  type Wire = VideoDocument.Wire;
  const wire: Wire = {
    inspect: async () => inspect as Awaited<ReturnType<Wire["inspect"]>>,
    inspectCurrent: async () => current as Awaited<ReturnType<Wire["inspect"]>>,
    reopen: vi
      .fn<Wire["reopen"]>()
      .mockResolvedValue(reopen as Awaited<ReturnType<Wire["reopen"]>>),
    seek: vi.fn<Wire["seek"]>(),
    pause: vi.fn<Wire["pause"]>(),
    play: vi.fn<Wire["play"]>(),
    next: vi.fn<Wire["next"]>(),
    thumbnail: vi.fn<Wire["thumbnail"]>(),
    presented: vi.fn<Wire["presented"]>(),
  };
  const viewer = VideoDocument.connect(wire);
  expect(await viewer.inspect()).toEqual(document);
  expect(await viewer.inspectCurrent?.()).toEqual(document);
  const result = await viewer.reopen(3);
  expect(wire.reopen).toHaveBeenCalledWith(3);
  expect(result).toEqual(reopened);
  expect(result.parked.rgba).toBe(parked.rgba);
  expect(viewer.seek).toBe(wire.seek);
});

it("preserves SDK failures, absent documents and unrelated replies", () => {
  const failure = { renderFailure: { message: "failed", diagnostics: [] } };
  const other = { snapshot: { name: "Unrelated" } };
  expect(VideoDocument.pack("nothing.viewer.inspect", failure)).toBe(failure);
  expect(
    VideoDocument.pack("nothing.viewer.inspectCurrent", undefined)
  ).toBeUndefined();
  expect(VideoDocument.pack("nothing.viewer.editor", other)).toBe(other);
});
