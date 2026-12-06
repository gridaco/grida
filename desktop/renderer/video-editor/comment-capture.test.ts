import { afterEach, expect, it, vi } from "vitest";
import { FilmChatContext } from "../../../editor/lib/desktop/film-chat-context";
import { captureVideoComment } from "./comment-capture.mjs";

vi.mock("@nothing-sdk/n4-editor/preview", () => ({
  imageData: (picture: unknown) => picture,
}));

afterEach(() => vi.unstubAllGlobals());

const snapshot = {
  sessionId: "n4-session",
  revision: 3,
  scope: "root",
  frame: 17,
  fps: [24, 1],
  selections: [],
};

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
    ...snapshot,
    picture: { width: 480, height: 270 },
    pictureSize: [1920, 1080],
    bounds: new DOMRect(0, 0, 480, 270),
    toPicture: ([x, y]: number[]) => [x * 4, y * 4],
  };
  const capture = await captureVideoComment({
    preview,
    inspect: { isCurrent: () => true },
    timeline: undefined,
    mediaItem: undefined,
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
  expect(capture?.label).toBe("Picture region · Frame 17");
  expect(JSON.parse(capture!.context)).toEqual({
    version: 1,
    project: "Film",
    surface: "preview",
    sessionId: "n4-session",
    revision: 3,
    scope: "root",
    projectFrame: 17,
    fps: [24, 1],
    pictureSize: [1920, 1080],
    region: [1400, 800, 360, 160],
    targets: [],
  });
});

it("sends a nested clip's authored target and the clicked film frame", async () => {
  const target = {
    kind: "placement",
    occurrence: "cut/2",
    name: "Forest",
    track: "Video 1",
    project: [20, 52],
    inpoint: 9,
  };
  const capture = await captureVideoComment({
    inspect: {
      isCurrent: () => true,
      timelineAt: () => ({
        document: { ...snapshot, scope: "cut" },
        frame: 28,
        hit: { kind: "clip", clip: { placement: { path: target.occurrence } } },
      }),
    },
    timeline: { describeTarget: () => target },
    mediaItem: undefined,
    project: "Film",
    surface: "timeline",
    start: [10, 10],
    end: undefined,
    preview: undefined,
  });
  expect(capture?.label).toBe("Forest · Frame 28");
  const context = JSON.parse(capture!.context);
  expect(context).toMatchObject({
    scope: "cut",
    timelineFrame: 28,
    targets: [target],
  });
  expect(context).not.toHaveProperty("projectFrame");
  expect(capture?.image).toBeUndefined();
});

it("sends only the clicked frame for a timeline ruler comment", async () => {
  const capture = await captureVideoComment({
    inspect: {
      isCurrent: () => true,
      timelineAt: () => ({
        document: { ...snapshot, frame: 107 },
        frame: 19,
        hit: { kind: "time", frame: 19 },
      }),
    },
    timeline: undefined,
    mediaItem: undefined,
    project: "Film",
    surface: "timeline",
    start: [10, 10],
    end: undefined,
    preview: undefined,
  });
  const messageContext = FilmChatContext.comment(capture!);
  expect(messageContext?.modelText).toContain('"timelineFrame":19');
  expect(messageContext?.modelText).not.toContain('"projectFrame"');
  expect(capture?.snapshot.frame).toBe(107);
  expect(capture?.label).toBe("Timeline · Frame 19");
});

it("sends a skimmed media source frame with a separate visible label", async () => {
  const capture = await captureVideoComment({
    inspect: { isCurrent: () => true, document: () => snapshot },
    timeline: undefined,
    mediaItem: {
      item: { name: "Forest", source: "media/forest.mp4", kind: "video" },
      sourceFrame: 11,
    },
    project: "Film",
    surface: "media",
    start: [10, 10],
    end: undefined,
    preview: undefined,
  });
  const messageContext = FilmChatContext.comment(capture!);
  expect(JSON.parse(capture!.context)).toMatchObject({
    targets: [
      {
        kind: "media",
        name: "Forest",
        source: "media/forest.mp4",
        mediaKind: "video",
        sourceFrame: 11,
      },
    ],
  });
  expect(messageContext?.modelText).toBe(
    `N4 editor context captured with this comment\n${capture!.context}`
  );
  expect(messageContext?.modelText).not.toContain('"projectFrame"');
  expect(messageContext?.displayParts).toEqual([
    {
      kind: "film.comment",
      version: 1,
      data: { label: "Forest · Source frame 11" },
    },
  ]);
  expect(capture?.image).toBeUndefined();
});

it("keeps the preview point and complete targets that fit the Chat context", async () => {
  const occurrence = "shot/1";
  const large = {
    kind: "layer",
    occurrence,
    layers: [1],
    file: "森".repeat(4096),
  };
  const small = { kind: "layer", occurrence, layers: [2], name: "Sky" };
  const capture = await captureVideoComment({
    inspect: {
      isCurrent: () => true,
      hitPreview: async () => ({ hits: [large] }),
    },
    timeline: { describeTarget: (target: typeof large) => target },
    mediaItem: undefined,
    project: "Film",
    surface: "preview",
    start: [10, 20],
    end: undefined,
    preview: {
      ...snapshot,
      selections: [large, small],
      picture: { width: 100, height: 100 },
      bounds: { left: 0, top: 0, right: 100, bottom: 100 },
      toPicture: (point: number[]) => point,
    },
  });

  expect(FilmChatContext.comment(capture!)).not.toBeNull();
  expect(capture?.label).toBe("Sky · Frame 17");
  expect(JSON.parse(capture!.context)).toMatchObject({
    point: [10, 20],
    targets: [small],
    omittedTargets: 1,
  });
});

it("refuses a media comment when its source cannot fit in Chat context", async () => {
  await expect(
    captureVideoComment({
      inspect: { isCurrent: () => true, document: () => snapshot },
      timeline: undefined,
      mediaItem: {
        item: { name: "Forest", source: "森".repeat(4096), kind: "video" },
        sourceFrame: 11,
      },
      project: "Film",
      surface: "media",
      start: [10, 10],
      end: undefined,
      preview: undefined,
    })
  ).rejects.toThrow("This media target is too large to attach to Chat.");
});
