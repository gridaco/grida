import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { beforeEach, expect, it, vi } from "vitest";
import type { VideoCoverPicture } from "../bridge/video-comment";
import { VideoProjectCovers } from "./video-project-covers";

const sdk = vi.hoisted(() => ({
  realpath: vi.fn<(path: string) => Promise<string>>(),
  findProjectCover: vi.fn<(project: string) => Promise<string | null>>(),
  openScene: vi.fn<(path: string) => Promise<unknown>>(),
  close: vi.fn<() => Promise<void>>(),
}));

vi.mock("node:fs/promises", () => ({ realpath: sdk.realpath }));
vi.mock("@nothing-sdk/editor/client", () => ({
  findProjectCover: sdk.findProjectCover,
  SceneRenderClient: class {
    openScene = sdk.openScene;
    close = sdk.close;
  },
}));

const picture = { width: 1, height: 1, rgba: Uint8Array.of(0, 128, 0, 255) };
const route = () => new AbortController().signal;
const owner = () => new EventEmitter() as unknown as WebContents;
const admitted = () => {};

function fixture() {
  const renderFrame =
    vi.fn<
      (
        frame: number,
        size: readonly [number, number],
        options: { signal: AbortSignal }
      ) => Promise<VideoCoverPicture>
    >();
  sdk.openScene.mockResolvedValue({
    renderFrame,
    frameRate: [24, 1],
    frameCount: 2,
  });
  sdk.findProjectCover.mockResolvedValue("/project/thumbnail.nothing");
  const covers = new VideoProjectCovers("fixed-nothing-host", async (id) =>
    id === "recent" ? "/project" : undefined
  );
  return { covers, renderFrame };
}

beforeEach(() => {
  vi.resetAllMocks();
  sdk.realpath.mockImplementation(async (path) => path);
  sdk.close.mockResolvedValue(undefined);
});

it("checks for a cover without opening it or requesting pixels", async () => {
  const { covers, renderFrame } = fixture();
  sdk.findProjectCover
    .mockResolvedValueOnce("/project/thumbnail.nothing")
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error("Could not read the cover"));

  expect(await covers.hasCover("unknown")).toBe(false);
  expect(sdk.findProjectCover).not.toHaveBeenCalled();
  expect(await covers.hasCover("recent")).toBe(true);
  expect(await covers.hasCover("recent")).toBe(false);
  expect(await covers.hasCover("recent")).toBe(false);
  expect(sdk.openScene).not.toHaveBeenCalled();
  expect(renderFrame).not.toHaveBeenCalled();
});

it("opens only a resolved recent and accepts frames only for its owner", async () => {
  const { covers, renderFrame } = fixture();
  const contents = owner();
  try {
    expect(
      await covers.load(contents, "unknown", route(), admitted)
    ).toBeNull();
    expect(
      await covers.frame(contents, "recent", 1, route(), admitted)
    ).toBeNull();
    expect(sdk.findProjectCover).not.toHaveBeenCalled();
    renderFrame.mockResolvedValue(picture);
    expect(
      await covers.load(contents, "recent", route(), admitted)
    ).toMatchObject({
      picture,
      frameCount: 2,
    });
    expect(sdk.findProjectCover).toHaveBeenCalledExactlyOnceWith("/project");
    expect(
      await covers.frame(owner(), "recent", 1, route(), admitted)
    ).toBeNull();
    expect(renderFrame).toHaveBeenCalledTimes(1);
  } finally {
    covers.close();
  }
});

it.each([
  ["the saved project", "/project", "/elsewhere"],
  ["the cover scene", "/project/thumbnail.nothing", "/elsewhere/scene.nothing"],
])(
  "skips a cover when %s resolves outside the saved path",
  async (_name, from, to) => {
    const { covers } = fixture();
    sdk.realpath.mockImplementation(async (path) =>
      path === from ? to : path
    );
    try {
      expect(await covers.hasCover("recent")).toBe(false);
      expect(
        await covers.load(owner(), "recent", route(), admitted)
      ).toBeNull();
      expect(sdk.openScene).not.toHaveBeenCalled();
    } finally {
      covers.close();
    }
  }
);

it("returns the fallback result for an invalid authored cover", async () => {
  const { covers } = fixture();
  sdk.openScene.mockRejectedValueOnce(new Error("Invalid cover scene"));
  try {
    expect(await covers.load(owner(), "recent", route(), admitted)).toBeNull();
  } finally {
    covers.close();
  }
});

it("rechecks the entry before opening a delayed cover", async () => {
  const { covers } = fixture();
  const lookup = Promise.withResolvers<string>();
  sdk.findProjectCover.mockReturnValueOnce(lookup.promise);
  let allowed = true;
  const check = () => {
    if (!allowed) throw new Error("Entry changed");
  };
  try {
    const loading = covers.load(owner(), "recent", route(), check);
    await vi.waitFor(() =>
      expect(sdk.findProjectCover).toHaveBeenCalledWith("/project")
    );
    allowed = false;
    lookup.resolve("/project/thumbnail.nothing");
    expect(await loading).toBeNull();
    expect(sdk.openScene).not.toHaveBeenCalled();
  } finally {
    covers.close();
  }
});

it("discards a late sample after leaving Videos and closes the client", async () => {
  const { covers, renderFrame } = fixture();
  const contents = owner();
  try {
    renderFrame.mockResolvedValueOnce(picture);
    await covers.load(contents, "recent", route(), admitted);
    const started = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<VideoCoverPicture>();
    renderFrame.mockImplementationOnce((_frame, _size, { signal }) => {
      started.resolve(signal);
      return late.promise;
    });
    const preview = covers.frame(contents, "recent", 1, route(), admitted);
    const signal = await started.promise;
    (contents as unknown as EventEmitter).emit(
      "did-navigate-in-page",
      {},
      "grida-app://desktop/desktop/welcome",
      true
    );
    expect(signal.aborted).toBe(true);
    expect(sdk.close).toHaveBeenCalledOnce();
    late.resolve(picture);
    expect(await preview).toBeNull();
  } finally {
    covers.close();
  }
});
