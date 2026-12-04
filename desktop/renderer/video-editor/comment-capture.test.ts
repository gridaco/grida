import { afterEach, expect, it, vi } from "vitest";
import { captureVideoComment } from "./comment-capture.mjs";

vi.mock("@nothing-sdk/n4-editor/preview", () => ({
  imageData: (picture: unknown) => picture,
}));

afterEach(() => vi.unstubAllGlobals());

it("keeps the authored comment region and crops the fitted raster", async () => {
  vi.stubGlobal(
    "DOMRect",
    class {
      right: number;
      bottom: number;
      constructor(
        readonly left: number,
        readonly top: number,
        width: number,
        height: number
      ) {
        this.right = left + width;
        this.bottom = top + height;
      }
    }
  );
  const bitmap = { close: vi.fn<() => void>() };
  const decode = vi
    .fn<() => Promise<typeof bitmap>>()
    .mockResolvedValue(bitmap);
  vi.stubGlobal("createImageBitmap", decode);
  vi.stubGlobal("document", {
    createElement: () => ({
      getContext: () => ({ drawImage: vi.fn<() => void>() }),
      toBlob: (callback: BlobCallback) =>
        callback(new Blob(["frame"], { type: "image/jpeg" })),
    }),
  });
  const preview = {
    picture: { width: 480, height: 270 },
    pictureSize: [1920, 1080],
    bounds: new DOMRect(0, 0, 480, 270),
    toPicture: ([x, y]: number[]) => [x * 4, y * 4],
    frame: 17,
  };
  const capture = await captureVideoComment({
    preview,
    inspect: { isCurrent: () => true },
    timeline: undefined,
    media: undefined,
    project: "Film",
    surface: "preview",
    start: [350, 200],
    end: [440, 240],
  });

  expect(capture?.anchor).toMatchObject({
    pictureSize: [1920, 1080],
    point: [1400, 800],
    region: [1400, 800, 360, 160],
  });
  expect(decode).toHaveBeenCalledExactlyOnceWith(
    preview.picture,
    350,
    200,
    90,
    40,
    { resizeWidth: 90, resizeHeight: 40 }
  );
  expect(capture?.image?.type).toBe("image/jpeg");
});
