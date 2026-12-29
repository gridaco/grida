import {
  TimelineController,
  type Inspection,
} from "@nothing-sdk/editor/timeline";
import { afterEach, expect, test, vi } from "vitest";
import { VideoCommentSubmission } from "../video-comment-submission";
import { mountCommentOverlay } from "./comment-overlay";
import { mountVideoComments, type OverlayCommentDraft } from "./comments";
import {
  VideoContextDismissal,
  type VideoContextRetarget,
} from "./context-dismissal";
import { SkimHold } from "./skim-hold";

vi.mock("./comment-overlay", () => ({
  mountCommentOverlay: vi.fn<typeof mountCommentOverlay>(),
}));

afterEach(() => vi.unstubAllGlobals());

class ElementFixture extends EventTarget {
  hidden = true;
  value = "";
  textContent = "";
  readonly setAttribute = vi.fn<Element["setAttribute"]>();
  readonly toggleAttribute = vi.fn<Element["toggleAttribute"]>();
  readonly focus = vi.fn<HTMLElement["focus"]>();
  private capturedPointer?: number;
  onCaptureChange?: () => void;

  setPointerCapture(id: number) {
    this.capturedPointer = id;
    this.onCaptureChange?.();
  }

  releasePointerCapture(id: number) {
    if (!this.hasPointerCapture(id)) return;
    this.capturedPointer = undefined;
    this.onCaptureChange?.();
  }

  getBoundingClientRect() {
    return new DOMRect(0, 0, 560, 310);
  }

  hasPointerCapture(id: number) {
    return this.capturedPointer === id;
  }

  contains(target: EventTarget) {
    return this === target;
  }

  readonly closest = vi.fn<(selector: string) => ElementFixture | null>(
    () => null
  );
}

function editor({
  mediaSkimming = false,
  captureSubmit = vi.fn<VideoCommentSubmission["captureSubmit"]>(),
}: {
  mediaSkimming?: boolean;
  captureSubmit?: VideoCommentSubmission["captureSubmit"];
} = {}) {
  const elements = Object.fromEntries(
    [
      "comment-tools",
      "select-tool",
      "comment-tool",
      "comment-composer",
      "comment-text",
      "viewport",
      "timeline",
      "timeline-plot",
      "media",
    ].map((role) => [role, new ElementFixture()])
  );
  const form = elements["comment-composer"];
  const timeline = elements.timeline;
  const plot = elements["timeline-plot"];
  timeline.contains = (target) => target === timeline || target === plot;
  const shell = Object.assign(new ElementFixture(), {
    querySelector: (selector: string) =>
      elements[selector.split('"')[1]] ?? null,
  });
  const document = Object.assign(new EventTarget(), {
    activeElement: timeline,
  });
  const window = new EventTarget();
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  vi.stubGlobal("Node", ElementFixture);
  vi.stubGlobal("Element", ElementFixture);
  vi.stubGlobal("HTMLElement", ElementFixture);
  vi.stubGlobal(
    "DOMRect",
    class {
      readonly right: number;
      readonly bottom: number;
      constructor(
        readonly left: number,
        readonly top: number,
        readonly width: number,
        readonly height: number
      ) {
        this.right = left + width;
        this.bottom = top + height;
      }
    }
  );

  // The plot starts after the host's sidebar. Only plot-local x maps to time.
  const bounds = new DOMRect(72, 0, 488, 310);
  plot.getBoundingClientRect = () => bounds;
  const snapshot: Inspection = {
    name: "Example",
    duration: 96,
    fps: [24, 1],
    placements: [
      {
        path: "shot",
        name: "Shot",
        definition: "shot",
        track: "V1",
        project: [30, 90],
        local: [30, 90],
      },
    ],
    definitions: { shot: { file: "shot.timeline", layers: [], duration: 110 } },
    fontReport: { missingFamilies: [] },
  };
  const seek = vi.fn<ConstructorParameters<typeof TimelineController>[1]>();
  const controller = new TimelineController(snapshot, seek);
  controller.usePlotLayout();
  controller.resize(bounds.width, bounds.height);
  controller.fit();
  const at = (frame: number, y = 10) => [
    bounds.left + controller.frameToX(frame + 0.5),
    y,
  ];
  const view = () => ({
    sessionId: "test",
    revision: 1,
    scope: controller.shownScope,
    fps: snapshot.fps,
    frame: 17,
    selections: [],
  });
  const showDraft = vi.fn<(draft: unknown) => void>((draft) => {
    form.hidden = !draft;
  });
  const drawRegion =
    vi.fn<ReturnType<typeof mountCommentOverlay>["drawRegion"]>();
  const drawTimelineRange =
    vi.fn<ReturnType<typeof mountCommentOverlay>["drawTimelineRange"]>();
  vi.mocked(mountCommentOverlay).mockReturnValue({
    showDraft,
    drawRegion,
    drawTimelineRange,
  });

  const lifetime = new AbortController();
  const skim = new SkimHold();
  const transitions: boolean[] = [];
  const captureOrder: boolean[] = [];
  skim.subscribe(() => transitions.push(skim.held));
  timeline.onCaptureChange = () => captureOrder.push(skim.held);
  const backdrop = new ElementFixture();
  let backdropTarget = plot;
  const retargetSkim =
    vi.fn<(target: EventTarget, at: VideoContextRetarget["at"]) => void>();
  const contextDismissal = new VideoContextDismissal(
    backdrop,
    skim,
    lifetime.signal,
    () => backdropTarget,
    retargetSkim
  );
  const pause = vi.fn<() => void>();
  const clearMediaSkim = vi.fn<() => void>(() => {
    mediaSkimming = false;
  });
  const onDraftChange = vi.fn<(draft?: OverlayCommentDraft) => void>();
  const comments = mountVideoComments({
    shell: shell as unknown as HTMLElement,
    session: {
      document: { snapshot },
      state: { playing: true },
      pause,
    },
    projectEntry: "composition.timeline",
    inspect: {
      document: view,
      hitPreview: async () => undefined,
      preview: () =>
        mediaSkimming
          ? undefined
          : {
              ...view(),
              bounds: new DOMRect(50, 20, 480, 270),
              picture: {
                width: 480,
                height: 270,
                frame: 17,
                generation: 0,
                revision: 1,
                rgba: new Uint8Array(),
              },
              pictureSize: [480, 270],
              pixel: 1,
              toPicture: ([x, y]) => [x - 50, y - 20],
            },
      timelineAt: ([clientX, clientY]) => {
        const x = clientX - bounds.left;
        const hit = controller.hitTest(x, clientY - bounds.top);
        if (hit) return { document: view(), hit, frame: controller.frameAt(x) };
      },
      isCurrent: () => true,
    },
    timeline: controller,
    media: { clearSkim: clearMediaSkim, contextFor: () => undefined },
    contextDismissal,
    editingText: () => false,
    captureSubmit,
    onDraftChange,
    report: vi.fn<(error: unknown) => void>(),
  });

  const pointer = (
    type: string,
    target: EventTarget = document,
    hit = plot,
    [clientX, clientY] = at(25)
  ) => {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      button: type === "contextmenu" ? 2 : 0,
      pointerId: 1,
      clientX,
      clientY,
    });
    Object.defineProperty(event, "target", { value: hit });
    target.dispatchEvent(event);
    return event;
  };
  return {
    at,
    backdrop,
    captureOrder,
    clearMediaSkim,
    contextDismissal,
    controller,
    drawRegion,
    drawTimelineRange,
    commentTool: elements["comment-tool"],
    elements,
    readDraft: () => onDraftChange.mock.lastCall?.[0],
    pause,
    plot,
    pointer,
    retargetSkim,
    seek,
    setBackdropTarget(target: ElementFixture) {
      backdropTarget = target;
    },
    shell,
    showDraft,
    skim,
    transitions,
    window,
    dispose() {
      comments.dispose();
      lifetime.abort();
    },
  };
}

test("C shows the comment cursor on valid surfaces even before the pointer moves again", () => {
  const editorScope = editor();
  try {
    const { elements, pause, pointer, shell, window } = editorScope;
    pointer("pointermove", window, elements.viewport);
    shell.dispatchEvent(
      Object.assign(new Event("keydown", { cancelable: true }), {
        key: "c",
        code: "KeyC",
      })
    );
    expect(shell.toggleAttribute).toHaveBeenLastCalledWith(
      "data-comment-target",
      true
    );
    expect(pause).not.toHaveBeenCalled();

    pointer("pointermove", window, elements.timeline);
    expect(shell.toggleAttribute).toHaveBeenLastCalledWith(
      "data-comment-target",
      true
    );
    pointer("pointermove", window, elements.media);
    expect(shell.toggleAttribute).toHaveBeenLastCalledWith(
      "data-comment-target",
      true
    );

    elements.viewport.closest.mockReturnValue(new ElementFixture());
    pointer("pointermove", window, elements.viewport);
    expect(shell.toggleAttribute).toHaveBeenLastCalledWith(
      "data-comment-target",
      false
    );
  } finally {
    editorScope.dispose();
  }
});

test("the Comment tool shows the Preview cursor while Media skim is held and clears it on retarget", async () => {
  const editorScope = editor({ mediaSkimming: true });
  try {
    const {
      backdrop,
      clearMediaSkim,
      commentTool,
      contextDismissal,
      elements,
      pointer,
      setBackdropTarget,
      shell,
      showDraft,
      transitions,
      window,
    } = editorScope;
    const close = () => release();
    const release = contextDismissal.open({
      kind: "media",
      readText: () => "Keep this draft",
      dismiss: close,
      close,
    });
    setBackdropTarget(elements.viewport);
    commentTool.dispatchEvent(new Event("click"));
    pointer("pointermove", window, backdrop, [20, 50]);

    expect(shell.toggleAttribute).toHaveBeenLastCalledWith(
      "data-comment-target",
      true
    );
    expect(clearMediaSkim).not.toHaveBeenCalled();

    pointer("click", backdrop, backdrop, [20, 50]);
    await vi.waitFor(() =>
      expect(showDraft).toHaveBeenLastCalledWith(
        expect.objectContaining({ label: "Frame 17" })
      )
    );
    expect(clearMediaSkim).toHaveBeenCalledOnce();
    expect(elements["comment-text"].value).toBe("Keep this draft");
    expect(transitions).toEqual([true]);
  } finally {
    editorScope.dispose();
  }
});

test("C+drag can start in the margin and retain it when the region reaches the stage", async () => {
  const editorScope = editor();
  try {
    const {
      backdrop,
      commentTool,
      drawRegion,
      elements,
      pointer,
      showDraft,
      skim,
    } = editorScope;
    commentTool.dispatchEvent(new Event("click"));
    pointer("pointerdown", undefined, elements.viewport, [20, 50]);
    pointer("pointermove", undefined, elements.viewport, [100, 80]);
    expect(drawRegion).toHaveBeenLastCalledWith(
      new DOMRect(20, 50, 80, 30),
      [20, 50]
    );
    expect(skim.held).toBe(true);
    pointer("pointerup", undefined, elements.viewport, [100, 80]);

    await vi.waitFor(() =>
      expect(showDraft).toHaveBeenLastCalledWith(
        expect.objectContaining({
          anchor: expect.objectContaining({
            point: [-30, 30],
            end: [50, 60],
            region: [-30, 30, 80, 30],
          }),
          label: "Picture region · Frame 17",
        })
      )
    );
    expect(backdrop.hidden).toBe(false);
  } finally {
    editorScope.dispose();
  }
});

test("C+drag that only touches the stage edge cancels without opening a comment", () => {
  const editorScope = editor();
  try {
    const {
      backdrop,
      commentTool,
      drawRegion,
      elements,
      pointer,
      showDraft,
      skim,
    } = editorScope;
    commentTool.dispatchEvent(new Event("click"));
    pointer("pointerdown", undefined, elements.viewport, [20, 50]);
    pointer("pointermove", undefined, elements.viewport, [50, 80]);
    pointer("pointerup", undefined, elements.viewport, [50, 80]);
    expect(drawRegion).not.toHaveBeenCalled();
    expect(showDraft).toHaveBeenLastCalledWith(undefined);
    expect(backdrop.hidden).toBe(true);
    expect(skim.held).toBe(false);
  } finally {
    editorScope.dispose();
  }
});

test("the Comment tool holds the skim before pointer capture and through the composer", async () => {
  const editorScope = editor();
  try {
    editorScope.commentTool.dispatchEvent(new Event("click"));
    expect(editorScope.pointer("pointerdown").defaultPrevented).toBe(true);
    expect(editorScope.captureOrder).toEqual([true]);
    expect(editorScope.transitions).toEqual([true]);
    expect(editorScope.backdrop.hidden).toBe(true);
    expect(editorScope.showDraft).not.toHaveBeenCalled();

    editorScope.pointer("pointerup");
    await vi.waitFor(() =>
      expect(editorScope.showDraft).toHaveBeenCalledWith(
        expect.objectContaining({ label: "Timeline · Frame 25" })
      )
    );
    expect(editorScope.captureOrder).toEqual([true, true]);
    expect(editorScope.transitions).toEqual([true]);
    expect(editorScope.backdrop.hidden).toBe(false);
  } finally {
    editorScope.dispose();
  }
});

test("canceling a Comment-tool press releases its skim hold without opening a draft", () => {
  const editorScope = editor();
  try {
    editorScope.commentTool.dispatchEvent(new Event("click"));
    editorScope.pointer("pointerdown");
    editorScope.pointer("pointercancel");
    expect(editorScope.captureOrder).toEqual([true, true]);
    expect(editorScope.transitions).toEqual([true, false]);
    expect(editorScope.showDraft).toHaveBeenLastCalledWith(undefined);
    expect(editorScope.backdrop.hidden).toBe(true);
  } finally {
    editorScope.dispose();
  }
});

test.each([
  { from: 25, to: 84, y: 10, surface: "ruler" },
  { from: 84, to: 25, y: 50, surface: "clip" },
])(
  "dragging from the $surface selects time across tracks without seeking",
  async ({ from, to, y }) => {
    const submit = vi.fn<ReturnType<VideoCommentSubmission["captureSubmit"]>>();
    const scope = editor({ captureSubmit: () => submit });
    try {
      const { at, controller, plot, pointer, readDraft } = scope;
      scope.commentTool.dispatchEvent(new Event("click"));
      pointer("pointerdown", undefined, plot, at(from, y));
      pointer("pointermove", undefined, plot, at(to, 140));
      const range = { startFrame: 25, endFrameExclusive: 85 };
      expect(scope.drawTimelineRange).toHaveBeenLastCalledWith(
        range,
        from > to
      );
      expect(readDraft()).toBeUndefined();
      pointer("pointerup", undefined, plot, at(to, 140));
      await vi.waitFor(() =>
        expect(readDraft()?.label).toBe("Timeline · Frames 25–84")
      );
      expect(scope.transitions).toEqual([true]);
      expect(scope.seek).not.toHaveBeenCalled();
      expect(scope.pause).not.toHaveBeenCalled();

      controller.pan(120);
      controller.zoom(0.5, 45);
      readDraft()!.prepareSend()("Shorten this");
      expect(submit).toHaveBeenCalledOnce();
      const [comment] = submit.mock.calls[0]!;
      expect(comment.text).toBe("Shorten this");
      expect(JSON.parse(comment.context)).toMatchObject({
        timelineRange: range,
        targets: [],
      });
    } finally {
      scope.dispose();
    }
  }
);

test.each([
  { zoom: 1, dx: 3, reason: "movement below the drag threshold" },
  { zoom: 0.25, dx: 5, reason: "movement within one frame" },
])("$reason keeps the original timeline point", async ({ zoom, dx }) => {
  const scope = editor();
  try {
    scope.controller.zoom(zoom, 25);
    const [x, y] = scope.at(25);
    scope.commentTool.dispatchEvent(new Event("click"));
    scope.pointer("pointerdown");
    scope.pointer("pointerup", undefined, scope.plot, [x + dx, y]);
    await vi.waitFor(() =>
      expect(scope.readDraft()?.label).toBe("Timeline · Frame 25")
    );
    expect(scope.drawTimelineRange).not.toHaveBeenCalled();
  } finally {
    scope.dispose();
  }
});

test("a vertical timeline drag releases the skim without opening a draft", () => {
  const scope = editor();
  try {
    scope.commentTool.dispatchEvent(new Event("click"));
    scope.pointer("pointerdown");
    scope.pointer("pointermove", undefined, scope.plot, scope.at(25, 70));
    scope.pointer("pointerup", undefined, scope.plot, scope.at(25, 70));
    expect(scope.drawTimelineRange).not.toHaveBeenCalled();
    expect(scope.transitions).toEqual([true, false]);
    expect(scope.backdrop.hidden).toBe(true);
  } finally {
    scope.dispose();
  }
});

test("dragging past the plot clips the last frame and cancellation removes the highlight", () => {
  const scope = editor();
  try {
    scope.commentTool.dispatchEvent(new Event("click"));
    scope.pointer("pointerdown");
    scope.pointer("pointermove", undefined, scope.plot, [1000, 25]);
    expect(scope.drawTimelineRange).toHaveBeenLastCalledWith(
      { startFrame: 25, endFrameExclusive: 96 },
      false
    );
    scope.pointer("pointercancel");
    expect(scope.showDraft).toHaveBeenLastCalledWith(undefined);
    expect(scope.transitions).toEqual([true, false]);
    expect(scope.backdrop.hidden).toBe(true);
  } finally {
    scope.dispose();
  }
});

test("a nested range stops at the edit boundary and a pending send cannot follow a scope change", async () => {
  const submit = vi.fn<ReturnType<VideoCommentSubmission["captureSubmit"]>>();
  const scope = editor({ captureSubmit: () => submit });
  try {
    const { at, controller, plot, pointer, readDraft } = scope;
    expect(controller.enter("shot")).toBe(true);
    scope.commentTool.dispatchEvent(new Event("click"));
    pointer("pointerdown", undefined, plot, at(50));
    pointer("pointerup", undefined, plot, at(100));
    await vi.waitFor(() =>
      expect(readDraft()?.label).toBe("Timeline · Frames 50–89")
    );
    const send = readDraft()!.prepareSend();
    controller.up();
    expect(send("Keep the audio")).toMatch(/project changed/i);
    expect(submit).not.toHaveBeenCalled();
  } finally {
    scope.dispose();
  }
});

test("a drag touching just the last used frame only keeps a point when it started there", async () => {
  const scope = editor();
  try {
    const { at, controller, plot, pointer, readDraft } = scope;
    expect(controller.enter("shot")).toBe(true);
    scope.commentTool.dispatchEvent(new Event("click"));
    pointer("pointerdown", undefined, plot, at(100));
    pointer("pointerup", undefined, plot, at(89));
    expect(scope.transitions).toEqual([true, false]);
    pointer("pointerdown", undefined, plot, at(89));
    pointer("pointerup", undefined, plot, at(100));
    await vi.waitFor(() =>
      expect(readDraft()?.label).toBe("Timeline · Frame 89")
    );
    expect(scope.drawTimelineRange).not.toHaveBeenCalled();
  } finally {
    scope.dispose();
  }
});

test("a new timeline drag moves an open draft only on release and keeps its text and skim hold", async () => {
  const scope = editor();
  try {
    const { at, backdrop, elements, plot, pointer, readDraft } = scope;
    scope.commentTool.dispatchEvent(new Event("click"));
    pointer("pointerdown");
    pointer("pointerup");
    await vi.waitFor(() => expect(readDraft()).toBeDefined());
    const original = readDraft()!;
    elements["comment-text"].value = "Keep this note";
    pointer("pointerdown", undefined, backdrop, at(70));
    pointer("pointermove", undefined, plot, at(40));
    expect(original.signal.aborted).toBe(false);
    pointer("pointerup", undefined, plot, at(40));
    await vi.waitFor(() =>
      expect(readDraft()?.label).toBe("Timeline · Frames 40–70")
    );
    expect(original.signal.aborted).toBe(true);
    expect(elements["comment-text"].value).toBe("Keep this note");
    expect(scope.transitions).toEqual([true]);
  } finally {
    scope.dispose();
  }
});

test("Escape during a second drag keeps the original note and consumes the release", async () => {
  const scope = editor();
  try {
    const { at, backdrop, elements, plot, pointer, readDraft, shell } = scope;
    scope.commentTool.dispatchEvent(new Event("click"));
    pointer("pointerdown");
    pointer("pointerup", undefined, plot, at(50));
    await vi.waitFor(() => expect(readDraft()).toBeDefined());
    const original = readDraft()!;
    const input = elements["comment-text"];
    input.value = "Keep this note";
    input.focus.mockClear();
    pointer("pointerdown", undefined, backdrop, at(70));
    pointer("pointermove", undefined, plot, at(40));
    expect(shell.focus).toHaveBeenCalled();
    scope.drawTimelineRange.mockClear();
    shell.dispatchEvent(
      Object.assign(new Event("keydown", { cancelable: true }), {
        key: "Escape",
      })
    );
    expect(scope.showDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: original.label })
    );
    expect(input.focus).toHaveBeenCalled();
    expect(elements.timeline.hasPointerCapture(1)).toBe(true);
    pointer("pointermove", undefined, plot, at(30));
    pointer("pointerup", undefined, plot, at(30));
    expect(elements.timeline.hasPointerCapture(1)).toBe(false);
    expect(scope.drawTimelineRange).not.toHaveBeenCalled();
    expect(readDraft()).toBe(original);
    expect(input.value).toBe("Keep this note");
    expect(scope.transitions).toEqual([true]);
  } finally {
    scope.dispose();
  }
});

test("a drag cannot leave a highlight after its original draft closes", async () => {
  const scope = editor();
  try {
    const { at, backdrop, plot, pointer, readDraft, showDraft } = scope;
    scope.commentTool.dispatchEvent(new Event("click"));
    pointer("pointerdown");
    pointer("pointerup");
    await vi.waitFor(() => expect(readDraft()).toBeDefined());
    pointer("pointerdown", undefined, backdrop, at(70));
    pointer("pointermove", undefined, plot, at(40));
    readDraft()!.close();
    showDraft.mockClear();
    pointer("pointerup", undefined, plot, at(40));
    await vi.waitFor(() => expect(showDraft).toHaveBeenCalledWith(undefined));
    expect(readDraft()).toBeUndefined();
    expect(scope.transitions).toEqual([true, false]);
  } finally {
    scope.dispose();
  }
});

test("a second timeline note stays open until the first handoff settles", async () => {
  const first = Promise.withResolvers<void>();
  const deliver =
    vi.fn<ConstructorParameters<typeof VideoCommentSubmission>[1]>();
  deliver.mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
  const submission = new VideoCommentSubmission(
    () => ({
      workspaceId: "workspace",
      projectId: "film",
      window: null,
      target: "chat",
    }),
    deliver
  );
  const { at, elements, plot, pointer, shell, readDraft, dispose } = editor({
    captureSubmit: submission.captureSubmit,
  });
  const form = elements["comment-composer"];
  const input = elements["comment-text"];
  const send = () => {
    const draft = readDraft()!;
    const refusal = draft.prepareSend()(input.value);
    if (!refusal) draft.close();
    return refusal;
  };
  const write = async (frame: number, text: string) => {
    pointer("contextmenu", shell, plot, at(frame));
    await vi.waitFor(() => expect(form.hidden).toBe(false));
    input.value = text;
    return send();
  };
  try {
    await write(25, "Start here");
    expect(form.hidden).toBe(true);
    expect(await write(40, "Finish here")).toMatch(/previous comment/);
    expect(form.hidden).toBe(false);
    expect(input.value).toBe("Finish here");
    expect(deliver).toHaveBeenCalledOnce();
    first.resolve();
    await first.promise;
    send();
    expect(form.hidden).toBe(true);
    expect(deliver.mock.calls[1]?.[0]).toMatchObject({
      text: "Finish here",
      label: "Timeline · Frame 40",
    });
  } finally {
    dispose();
  }
});

test("right-clicking a timeline frame uses the same uninterrupted skim hold", async () => {
  const editorScope = editor();
  try {
    expect(
      editorScope.pointer("contextmenu", editorScope.shell).defaultPrevented
    ).toBe(true);
    expect(editorScope.transitions).toEqual([true]);
    await vi.waitFor(() =>
      expect(editorScope.showDraft).toHaveBeenCalledWith(
        expect.objectContaining({ label: "Timeline · Frame 25" })
      )
    );
    expect(editorScope.transitions).toEqual([true]);
    expect(editorScope.backdrop.hidden).toBe(false);
  } finally {
    editorScope.dispose();
  }
});

test.each(["contextmenu", "click"])(
  "%s on a new timeline target moves the held skim with the comment",
  async (input) => {
    const editorScope = editor();
    try {
      const {
        at,
        backdrop,
        commentTool,
        elements,
        plot,
        pointer,
        retargetSkim,
        shell,
        showDraft,
        transitions,
      } = editorScope;
      if (input === "click") {
        commentTool.dispatchEvent(new Event("click"));
        pointer("pointerdown");
        pointer("pointerup");
      } else {
        pointer("contextmenu", shell);
      }
      await vi.waitFor(() =>
        expect(showDraft).toHaveBeenLastCalledWith(
          expect.objectContaining({ label: "Timeline · Frame 25" })
        )
      );
      elements["comment-text"].value = "Keep this draft";
      const original = editorScope.readDraft()!;

      pointer(input, backdrop, plot, at(85));
      await vi.waitFor(() =>
        expect(showDraft).toHaveBeenLastCalledWith(
          expect.objectContaining({ label: "Timeline · Frame 85" })
        )
      );
      expect(retargetSkim).toHaveBeenCalledExactlyOnceWith(plot, at(85));
      expect(transitions).toEqual([true]);
      expect(elements["comment-text"].value).toBe("Keep this draft");
      expect(original.signal.aborted).toBe(true);
      expect(editorScope.readDraft()!.signal.aborted).toBe(false);
      expect(backdrop.hidden).toBe(false);
    } finally {
      editorScope.dispose();
    }
  }
);
