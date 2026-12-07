import { afterEach, expect, it, vi } from "vitest";
import { captureCommentImage } from "./comment-image.mjs";

vi.mock("@nothing-sdk/n4-editor/preview", () => ({
  imageData: (picture: unknown) => picture,
}));

afterEach(() => vi.unstubAllGlobals());

function canvasFixture(blob = new Blob(["frame"], { type: "image/jpeg" })) {
  const bitmap = { close: vi.fn<() => void>() };
  const decode = vi
    .fn<
      (...args: Parameters<typeof createImageBitmap>) => Promise<typeof bitmap>
    >()
    .mockResolvedValue(bitmap);
  const graphics = {
    fillStyle: "",
    strokeStyle: "",
    drawImage: vi.fn<CanvasRenderingContext2D["drawImage"]>(),
    fillRect: vi.fn<CanvasRenderingContext2D["fillRect"]>(),
    strokeRect: vi.fn<CanvasRenderingContext2D["strokeRect"]>(),
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => graphics,
    toBlob: (callback: BlobCallback) => callback(blob),
  };
  const createElement = vi.fn<(tag: string) => typeof canvas>(() => canvas);
  vi.stubGlobal("createImageBitmap", decode);
  vi.stubGlobal("document", { createElement });
  return { bitmap, decode, graphics, canvas, createElement };
}

const picture = { width: 480, height: 270, rgba: new Uint8Array() };
const pictureSize = [1920, 1080] as const;

it("pads a mixed region and places the stage crop and outline within it", async () => {
  const { bitmap, canvas, decode, graphics } = canvasFixture();
  const capture = await captureCommentImage(picture, {
    pictureSize,
    region: [-160, -80, 520, 400],
    background: "#333333",
    outline: "#dddddd",
  });
  expect([canvas.width, canvas.height]).toEqual([130, 100]);
  expect(graphics.fillStyle).toBe("#333333");
  expect(graphics.fillRect).toHaveBeenCalledExactlyOnceWith(0, 0, 130, 100);
  expect(decode).toHaveBeenCalledExactlyOnceWith(picture, 0, 0, 90, 80, {
    resizeWidth: 90,
    resizeHeight: 80,
  });
  expect(graphics.drawImage).toHaveBeenCalledExactlyOnceWith(
    bitmap,
    40,
    20,
    90,
    80
  );
  expect(graphics.strokeStyle).toBe("#dddddd");
  expect(graphics.strokeRect).toHaveBeenCalledExactlyOnceWith(40, 20, 480, 270);
  expect(bitmap.close).toHaveBeenCalledOnce();
  expect(capture?.type).toBe("image/jpeg");
});

it("caps the padded JPEG dimensions and retains the right and bottom overflow", async () => {
  const { bitmap, canvas, decode, graphics } = canvasFixture();
  const image = { width: 1920, height: 1080, rgba: new Uint8Array() };
  await captureCommentImage(image, { region: [1280, 760, 1280, 640] });
  expect([canvas.width, canvas.height]).toEqual([640, 320]);
  expect(decode).toHaveBeenCalledExactlyOnceWith(image, 1280, 760, 640, 320, {
    resizeWidth: 320,
    resizeHeight: 160,
  });
  expect(graphics.drawImage).toHaveBeenCalledExactlyOnceWith(
    bitmap,
    0,
    0,
    320,
    160
  );
  expect(graphics.strokeRect).toHaveBeenCalledExactlyOnceWith(
    -640,
    -380,
    960,
    540
  );
});

it("rejects regions that only touch a stage edge or never reach it", async () => {
  const { createElement, decode } = canvasFixture();
  expect(
    await captureCommentImage(picture, {
      pictureSize,
      region: [-80, 10, 80, 70],
    })
  ).toBeUndefined();
  expect(
    await captureCommentImage(picture, {
      pictureSize,
      region: [2000, 10, 80, 70],
    })
  ).toBeUndefined();
  expect(createElement).not.toHaveBeenCalled();
  expect(decode).not.toHaveBeenCalled();
});
