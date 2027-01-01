import { afterEach, expect, it, vi } from "vitest";
import type {
  Placement,
  TimelineController,
} from "@nothing-sdk/editor/timeline";
import type { EditorTarget, Picture } from "@nothing-sdk/editor/types";
import type {
  EditorPreviewSnapshot,
  EditorViewInspection,
  EditorViewSnapshot,
} from "@nothing-sdk/editor/viewer";
import { FilmChatContext } from "../../../editor/lib/desktop/film-chat-context";
import { captureVideoComment, timelineCommentAt } from "./comment-capture";
import type { CommentPoint } from "./comment-geometry";

vi.mock("@nothing-sdk/editor/preview", () => ({
  imageData: (picture: unknown) => picture,
}));

afterEach(() => vi.unstubAllGlobals());

const snapshot: EditorViewSnapshot = {
  sessionId: "film-session",
  revision: 3,
  scope: "root",
  frame: 17,
  fps: [24, 1],
  selections: [],
};

const emptyTimeline = { describeTarget: () => undefined };

function picture(width: number, height: number): Picture {
  return {
    width,
    height,
    rgba: new Uint8Array(),
    generation: 1,
    frame: snapshot.frame,
    revision: snapshot.revision,
  };
}

function inspection(
  methods: Partial<EditorViewInspection> = {}
): EditorViewInspection {
  return {
    document: () => undefined,
    preview: () => undefined,
    timelineAt: () => undefined,
    hitPreview: async () => undefined,
    isCurrent: () => true,
    ...methods,
  };
}

function mockPictureCapture() {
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
      getContext: () => ({
        drawImage: vi.fn<CanvasRenderingContext2D["drawImage"]>(),
        fillRect: vi.fn<CanvasRenderingContext2D["fillRect"]>(),
        strokeRect: vi.fn<CanvasRenderingContext2D["strokeRect"]>(),
      }),
      toBlob: (callback: BlobCallback) =>
        callback(new Blob(["frame"], { type: "image/jpeg" })),
    }),
  });
  return decode;
}

it("keeps the authored comment region and crops the fitted raster", async () => {
  const decode = mockPictureCapture();
  const preview: EditorPreviewSnapshot = {
    ...snapshot,
    picture: picture(480, 270),
    pictureSize: [1920, 1080],
    bounds: new DOMRect(0, 0, 480, 270),
    toPicture: ([x, y]) => [x * 4, y * 4],
    pixel: 4,
  };
  const capture = await captureVideoComment({
    preview,
    inspect: inspection(),
    timeline: emptyTimeline,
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
    sessionId: "film-session",
    revision: 3,
    scope: "root",
    projectFrame: 17,
    fps: [24, 1],
    pictureSize: [1920, 1080],
    region: [1400, 800, 360, 160],
    targets: [],
  });
});

it("captures the whole displayed frame from the preview margin without picking a target", async () => {
  const decode = mockPictureCapture();
  const hitPreview = vi.fn<EditorViewInspection["hitPreview"]>();
  const toPicture = vi.fn<(point: [number, number]) => [number, number]>();
  const preview: EditorPreviewSnapshot = {
    ...snapshot,
    frame: 42,
    picture: picture(480, 270),
    pictureSize: [1920, 1080],
    bounds: new DOMRect(50, 20, 480, 270),
    selections: [{ kind: "track", scope: snapshot.scope, track: "V1" }],
    toPicture,
    pixel: 4,
  };
  const options: Parameters<typeof captureVideoComment>[0] = {
    inspect: inspection({ hitPreview }),
    timeline: emptyTimeline,
    project: "Film",
    surface: "preview",
    start: [20, 100],
    end: undefined,
    preview,
  };
  expect(
    await captureVideoComment({ ...options, end: [50, 120] })
  ).toBeUndefined();
  const capture = await captureVideoComment(options);

  expect(capture?.label).toBe("Frame 42");
  expect(capture?.anchor).toEqual({ at: [20, 100] });
  expect(capture?.image?.type).toBe("image/jpeg");
  expect(JSON.parse(capture!.context)).toEqual({
    version: 1,
    project: "Film",
    surface: "preview",
    sessionId: "film-session",
    revision: 3,
    scope: "root",
    projectFrame: 42,
    fps: [24, 1],
    pictureSize: [1920, 1080],
    targets: [],
  });
  expect(decode).toHaveBeenCalledExactlyOnceWith(
    preview.picture,
    0,
    0,
    480,
    270,
    {
      resizeWidth: 480,
      resizeHeight: 270,
    }
  );
  expect(toPicture).not.toHaveBeenCalled();
  expect(hitPreview).not.toHaveBeenCalled();
});

it("keeps the signed region and drag direction when the selection crosses the stage edge", async () => {
  const decode = mockPictureCapture();
  const hitPreview = vi.fn<EditorViewInspection["hitPreview"]>();
  const preview: EditorPreviewSnapshot = {
    ...snapshot,
    picture: picture(480, 270),
    pictureSize: [1920, 1080],
    bounds: new DOMRect(50, 20, 480, 270),
    toPicture: ([x, y]) => [(x - 50) * 4, (y - 20) * 4],
    pixel: 4,
  };
  const capture = await captureVideoComment({
    inspect: inspection({ hitPreview }),
    timeline: emptyTimeline,
    project: "Film",
    surface: "preview",
    preview,
    viewport: new DOMRect(0, 0, 560, 310),
    start: [120, 100],
    end: [-10, 40],
  });

  expect(capture?.anchor).toMatchObject({
    point: [280, 320],
    end: [-200, 80],
    region: [-200, 80, 480, 240],
  });
  expect(capture?.image?.type).toBe("image/jpeg");
  expect(JSON.parse(capture!.context)).toMatchObject({
    projectFrame: 17,
    pictureSize: [1920, 1080],
    region: [-200, 80, 480, 240],
    targets: [],
  });
  expect(decode).toHaveBeenCalledExactlyOnceWith(
    preview.picture,
    0,
    20,
    70,
    60,
    {
      resizeWidth: 70,
      resizeHeight: 60,
    }
  );
  expect(hitPreview).not.toHaveBeenCalled();
});

it("sends a nested clip's authored target and the clicked film frame", async () => {
  const target: NonNullable<ReturnType<TimelineController["describeTarget"]>> =
    {
      kind: "placement",
      occurrence: "cut/2",
      name: "Forest",
      track: "Video 1",
      project: [20, 52],
      inpoint: 9,
    };
  const capture = await captureVideoComment({
    inspect: inspection({
      timelineAt: () => ({
        document: { ...snapshot, scope: "cut" },
        frame: 28,
        hit: {
          kind: "clip",
          clip: {
            placement: placement(target.occurrence, "forest"),
            x: 0,
            right: 52,
            changedRanges: [],
          },
        },
      }),
    }),
    timeline: { describeTarget: () => target },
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
    inspect: inspection({
      timelineAt: () => ({
        document: { ...snapshot, frame: 107 },
        frame: 19,
        hit: { kind: "time", frame: 19 },
      }),
    }),
    timeline: emptyTimeline,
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

it.each([false, true])(
  "sends only the project interval when dragging across a selected clip (backward: %s)",
  async (backward) => {
    const occurrence = "cut/2";
    const document: EditorViewSnapshot = {
      ...snapshot,
      scope: "cut",
      selections: [{ kind: "placement", occurrence }],
    };
    const timelineRange = { startFrame: 48, endFrameExclusive: 120 };
    const start: CommentPoint = [backward ? 840 : 360, 80];
    const end: CommentPoint = [backward ? 360 : 840, 120];
    const describeTarget = vi.fn<TimelineController["describeTarget"]>();
    const capture = await captureVideoComment({
      inspect: inspection(),
      timeline: { describeTarget },
      project: "Film",
      surface: "timeline",
      start,
      end,
      timelineTarget: {
        document,
        frame: backward ? 119 : 48,
        hit: {
          kind: "clip",
          clip: {
            placement: {
              ...placement(occurrence, "forest"),
              project: [40, 128],
            },
            x: 300,
            right: 860,
            changedRanges: [],
          },
        },
      },
      timelineRange,
    });
    expect(describeTarget).not.toHaveBeenCalled();
    expect(capture?.anchor).toEqual({ at: end, timelineRange, backward });
    expect(capture?.image).toBeUndefined();
    expect(JSON.parse(capture!.context)).toEqual({
      version: 1,
      project: "Film",
      surface: "timeline",
      sessionId: "film-session",
      revision: 3,
      scope: "cut",
      fps: [24, 1],
      timelineRange,
      targets: [],
    });
    expect(FilmChatContext.comment(capture!)).toMatchObject({
      modelText: `Nothing editor context captured with this comment\n${capture!.context}`,
      displayParts: [
        {
          kind: "film.comment",
          version: 1,
          data: { label: "Timeline · Frames 48–119" },
        },
      ],
    });
  }
);

it("rejects a range when the document captured at pointer down has changed", async () => {
  const isCurrent = vi.fn<EditorViewInspection["isCurrent"]>(() => false);
  const capture = await captureVideoComment({
    inspect: inspection({ isCurrent }),
    timeline: emptyTimeline,
    surface: "timeline",
    start: [10, 20],
    end: [40, 20],
    timelineTarget: {
      document: snapshot,
      frame: 0,
      hit: { kind: "time", frame: 0 },
    },
    timelineRange: { startFrame: 0, endFrameExclusive: 6 },
  });
  expect(isCurrent).toHaveBeenCalledWith(snapshot);
  expect(capture).toBeUndefined();
});

const timelineSidebar: Omit<
  Parameters<typeof captureVideoComment>[0],
  "inspect"
> = {
  surface: "timeline",
  start: [10, 100],
  end: undefined,
  preview: undefined,
  project: "Film",
  projectEntry: "composition.timeline",
  timeline: emptyTimeline,
  timelineSidebar: true,
};

it("cannot attach a time range to a track header or timeline file", async () => {
  const inspect = inspection({ document: () => snapshot });
  const row = {
    label: "V1",
    target: { kind: "track", scope: "root", track: "V1" },
  } as const;
  for (const sidebarRow of [row, undefined]) {
    const capture = await captureVideoComment({
      ...timelineSidebar,
      inspect,
      timelineTarget: timelineCommentAt(
        inspect,
        timelineSidebar.start,
        true,
        sidebarRow
      ),
      timelineRange: { startFrame: 0, endFrameExclusive: 6 },
    });
    expect(capture).toBeUndefined();
  }
});

function placement(
  path: string,
  definition: string,
  children?: Placement[]
): Placement {
  return {
    path,
    name: definition,
    definition,
    children,
    track: "V1",
    local: [0, 24],
    project: [0, 24],
  };
}

it("captures the clicked track header using its authored track identity", async () => {
  const target: EditorTarget = { kind: "track", scope: "V1/cut", track: "A2" };
  const inspect = inspection({
    document: () => ({ ...snapshot, scope: target.scope }),
  });
  const capture = await captureVideoComment({
    ...timelineSidebar,
    inspection: {
      placements: [placement("V1", "sequence", [placement("V1/cut", "cut")])],
      definitions: {
        cut: { file: "sequences/cut/composition.timeline", layers: [] },
      },
    },
    inspect,
    timelineTarget: timelineCommentAt(inspect, timelineSidebar.start, true, {
      label: "A2",
      target,
    }),
  });
  expect(capture?.label).toBe("A2");
  const context = JSON.parse(capture!.context);
  expect(context).toMatchObject({
    scope: target.scope,
    targets: [
      { ...target, name: "A2", file: "sequences/cut/composition.timeline" },
    ],
  });
  expect(context).not.toHaveProperty("timelineFrame");
});

it("keeps the same timeline hit from the original pointer position through capture", async () => {
  const at: NonNullable<ReturnType<EditorViewInspection["timelineAt"]>> = {
    document: snapshot,
    hit: { kind: "time", frame: 18 },
    frame: 18,
  };
  const timelineAt = vi.fn<EditorViewInspection["timelineAt"]>(() => at);
  const inspect = inspection({ timelineAt });
  const start: CommentPoint = [500, 30];
  const timelineTarget = timelineCommentAt(inspect, start, false);
  const capture = await captureVideoComment({
    ...timelineSidebar,
    start,
    inspect,
    timelineSidebar: false,
    timelineTarget,
  });
  expect(timelineAt).toHaveBeenCalledExactlyOnceWith(start);
  expect(capture?.label).toBe("Timeline · Frame 18");
});

it("rejects timeline controls as comment targets even inside the sidebar", () => {
  const document = vi.fn<() => typeof snapshot>(() => snapshot);
  const inspect = inspection({
    document,
    timelineAt: () => ({ document: snapshot, frame: 0, hit: { kind: "fit" } }),
  });
  expect(timelineCommentAt(inspect, [10, 20], true)).toBeUndefined();
  expect(document).not.toHaveBeenCalled();
});

it("targets the authored timeline file from empty sidebar space only", async () => {
  const inspect = inspection({ document: () => snapshot });
  expect(
    await captureVideoComment({
      ...timelineSidebar,
      inspect,
      timelineSidebar: false,
    })
  ).toBeUndefined();
  const root = await captureVideoComment({ ...timelineSidebar, inspect });
  expect(root?.label).toBe("composition.timeline");
  expect(JSON.parse(root!.context).targets).toEqual([
    {
      kind: "timeline",
      name: "composition.timeline",
      file: "composition.timeline",
    },
  ]);
  const nested = await captureVideoComment({
    ...timelineSidebar,
    inspect: { ...inspect, document: () => ({ ...snapshot, scope: "cut" }) },
    inspection: {
      placements: [placement("cut", "cut")],
      definitions: { cut: { file: "scenes/intro.timeline", layers: [] } },
    },
  });
  expect(nested?.label).toBe("intro.timeline");
  expect(JSON.parse(nested!.context)).toMatchObject({
    scope: "cut",
    targets: [
      {
        kind: "timeline",
        name: "intro.timeline",
        file: "scenes/intro.timeline",
      },
    ],
  });
});

it("sends a skimmed media source frame with a separate visible label", async () => {
  const capture = await captureVideoComment({
    inspect: inspection({ document: () => snapshot }),
    timeline: emptyTimeline,
    mediaTargets: [
      {
        item: { name: "Forest", source: "media/forest.mp4", kind: "movie" },
        sourceFrame: 11,
      },
    ],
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
        mediaKind: "movie",
        sourceFrame: 11,
      },
    ],
  });
  expect(messageContext?.modelText).toBe(
    `Nothing editor context captured with this comment\n${capture!.context}`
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

it.each([
  { name: "B-Roll", source: "assets/B-Roll", contextSource: "assets/B-Roll" },
  { name: "Project folder", source: "", contextSource: "." },
])(
  "sends $name as Media directory context",
  async ({ name, source, contextSource }) => {
    const capture = await captureVideoComment({
      inspect: inspection({ document: () => snapshot }),
      timeline: emptyTimeline,
      mediaTargets: [{ item: { kind: "folder", name, source } }],
      project: "Film",
      surface: "media",
      start: [10, 10],
      end: undefined,
      preview: undefined,
    });
    expect(capture?.label).toBe(name);
    expect(capture?.image).toBeUndefined();
    const messageContext = FilmChatContext.comment(capture!);
    expect(messageContext?.modelText).toContain(
      `"targets":${JSON.stringify([{ kind: "folder", source: contextSource, name }])}`
    );
  }
);

it("attaches all selected Media folders and assets to one comment", async () => {
  const capture = await captureVideoComment({
    inspect: inspection({ document: () => snapshot }),
    timeline: emptyTimeline,
    mediaTargets: [
      { item: { kind: "folder", name: "B-Roll", source: "assets/B-Roll" } },
      {
        item: { kind: "movie", name: "Forest", source: "assets/forest.mp4" },
        sourceFrame: 11,
      },
    ],
    project: "Film",
    surface: "media",
    start: [10, 10],
    end: undefined,
    preview: undefined,
  });
  expect(capture?.label).toBe("2 selected items");
  expect(JSON.parse(capture!.context).targets).toEqual([
    { kind: "folder", name: "B-Roll", source: "assets/B-Roll" },
    {
      kind: "media",
      mediaKind: "movie",
      name: "Forest",
      source: "assets/forest.mp4",
      sourceFrame: 11,
    },
  ]);
});

it("keeps the preview point and complete targets that fit the Chat context", async () => {
  const occurrence = "shot/1";
  const large = {
    kind: "layer" as const,
    occurrence,
    layers: [1],
    name: "Ground",
    file: "森".repeat(4096),
  };
  const small = {
    kind: "layer" as const,
    occurrence,
    layers: [2],
    name: "Sky",
  };
  const capture = await captureVideoComment({
    inspect: inspection({
      hitPreview: async () => ({ hits: [large], indeterminate: false }),
    }),
    timeline: {
      describeTarget: (target) =>
        target.kind === "layer"
          ? target.layers[0] === 1
            ? large
            : { ...small, file: undefined }
          : undefined,
    },
    project: "Film",
    surface: "preview",
    start: [10, 20],
    end: undefined,
    preview: {
      ...snapshot,
      selections: [large, small],
      picture: picture(100, 100),
      bounds: {
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        toJSON: () => ({}),
      },
      pictureSize: [100, 100],
      pixel: 1,
      toPicture: (point) => point,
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
      inspect: inspection({ document: () => snapshot }),
      timeline: emptyTimeline,
      mediaTargets: [
        {
          item: { name: "Forest", source: "森".repeat(4096), kind: "movie" },
          sourceFrame: 11,
        },
      ],
      project: "Film",
      surface: "media",
      start: [10, 10],
      end: undefined,
      preview: undefined,
    })
  ).rejects.toThrow("This media target is too large to attach to Chat.");
});
