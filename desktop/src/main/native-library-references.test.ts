// GRIDA-SEC-004 — the reverse read accepts catalog identities and stages only hosted bytes.
import { describe, expect, it, vi } from "vitest";
import { NativeLibraryReferences } from "./native-library-references";
import type { NativeSelectedImages } from "./native-selected-images";

const id = "2869f043-e4ee-41bd-8965-1d5b739e0542";
const reference = {
  id,
  title: "Paper",
  mime: "image/png",
  href: `https://grida.test/library/o/${id}`,
};
const request = {
  sessionId: "chat",
  requestId: "inspect-1",
  id,
  sha256: "a".repeat(64),
};
const descriptor: NativeSelectedImages.Descriptor = {
  path: "/fixture/.private/selection.image",
  name: "Paper",
  sha256: Array(32).fill(170),
  source: "snapshot",
};

function setup() {
  const libraryReferences = vi
    .fn<NativeLibraryReferences.Service["libraryReferences"]>()
    .mockResolvedValue({ references: [reference], unavailable: [] });
  const openLibraryReference =
    vi.fn<NativeLibraryReferences.Service["openLibraryReference"]>();
  const capture = vi
    .fn<NativeSelectedImages["capture"]>()
    .mockResolvedValue(descriptor);
  const complete = vi
    .fn<NativeSelectedImages["complete"]>()
    .mockResolvedValue(undefined);
  const library = new NativeLibraryReferences(
    { libraryReferences, openLibraryReference },
    { capture, complete }
  );
  return {
    library,
    libraryReferences,
    openLibraryReference,
    capture,
    complete,
  };
}

describe("NativeLibraryReferences", () => {
  it("resolves metadata by catalog ID without opening the original", async () => {
    const { library, openLibraryReference, libraryReferences } = setup();
    await expect(
      library.canonical([{ ...reference, title: "Unverified title" }])
    ).resolves.toEqual([reference]);
    expect(libraryReferences).toHaveBeenCalledExactlyOnceWith(
      [id],
      expect.any(AbortSignal)
    );
    expect(openLibraryReference).not.toHaveBeenCalled();
  });

  it("requires reselection when a Library item changed before send", async () => {
    const { library, libraryReferences, openLibraryReference } = setup();
    libraryReferences.mockResolvedValue({
      references: [{ ...reference, sha256: "b".repeat(64) }],
      unavailable: [],
    });
    await expect(
      library.canonical([{ ...reference, sha256: request.sha256 }])
    ).rejects.toThrow(`library_reference_unavailable:${id}`);
    expect(openLibraryReference).not.toHaveBeenCalled();
  });

  it("stages only the bounded service result and releases only the exact read", async () => {
    const { library, openLibraryReference, capture, complete } = setup();
    const bytes = new ArrayBuffer(4);
    openLibraryReference.mockResolvedValue({
      kind: "ok",
      mime: "image/png",
      bytes,
    });
    const signal = new AbortController().signal;
    await expect(
      library.read({ ...request, url: reference.href }, signal)
    ).resolves.toEqual({ error: "unavailable" });
    expect(openLibraryReference).not.toHaveBeenCalled();
    await expect(library.read(request, signal)).resolves.toEqual({
      selectedImage: descriptor,
    });
    expect(openLibraryReference).toHaveBeenCalledExactlyOnceWith(
      id,
      expect.any(AbortSignal),
      request.sha256
    );
    expect(capture).toHaveBeenCalledWith(
      "chat",
      expect.any(String),
      expect.objectContaining({ bytes })
    );
    await library.release({ ...request, sessionId: "different" });
    expect(complete).not.toHaveBeenCalled();
    await library.release(request);
    expect(complete).toHaveBeenCalledExactlyOnceWith(
      "chat",
      capture.mock.calls[0]?.[1]
    );
  });

  it("returns bounded SVG as text and reports Library version changes", async () => {
    const { library, openLibraryReference, capture } = setup();
    const svg = "<svg/>";
    openLibraryReference
      .mockResolvedValueOnce({
        kind: "ok",
        mime: "image/svg+xml",
        bytes: new TextEncoder().encode(svg).buffer,
      })
      .mockResolvedValueOnce({ kind: "changed" });
    const signal = new AbortController().signal;
    await expect(library.read(request, signal)).resolves.toEqual({
      mime: "image/svg+xml",
      text: svg,
    });
    await expect(library.read(request, signal)).resolves.toEqual({
      error: "changed",
    });
    expect(capture).not.toHaveBeenCalled();
  });

  it("does not stage bytes that arrive after native release", async () => {
    const { library, openLibraryReference, capture } = setup();
    const opened =
      Promise.withResolvers<
        Awaited<
          ReturnType<NativeLibraryReferences.Service["openLibraryReference"]>
        >
      >();
    openLibraryReference.mockReturnValueOnce(opened.promise);
    const reading = library.read(request, new AbortController().signal);
    await library.release(request);
    opened.resolve({
      kind: "ok",
      mime: "image/png",
      bytes: new ArrayBuffer(4),
    });
    await expect(reading).resolves.toEqual({ error: "unavailable" });
    expect(capture).not.toHaveBeenCalled();
  });
});
