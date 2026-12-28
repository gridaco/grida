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
  readonly setPointerCapture = vi.fn<Element["setPointerCapture"]>();
  readonly releasePointerCapture = vi.fn<Element["releasePointerCapture"]>();

  getBoundingClientRect() {
    return new DOMRect(0, 0, 560, 310);
  }

  hasPointerCapture(id: number) {
    return (
      this.setPointerCapture.mock.lastCall?.[0] === id &&
      this.releasePointerCapture.mock.lastCall?.[0] !== id
    );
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
      "media",
    ].map((role) => [role, new ElementFixture()])
  );
  const form = elements["comment-composer"];
  const timeline = elements.timeline;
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

  const showDraft = vi.fn<(draft: unknown) => void>((draft) => {
    form.hidden = !draft;
  });
  const drawRegion =
    vi.fn<ReturnType<typeof mountCommentOverlay>["drawRegion"]>();
  vi.mocked(mountCommentOverlay).mockReturnValue({
    showDraft,
    drawRegion,
  });

  const lifetime = new AbortController();
  const skim = new SkimHold();
  const transitions: boolean[] = [];
  const captureOrder: boolean[] = [];
  skim.subscribe(() => transitions.push(skim.held));
  timeline.setPointerCapture.mockImplementation(() => {
    captureOrder.push(skim.held);
  });
  timeline.releasePointerCapture.mockImplementation(() => {
    captureOrder.push(skim.held);
  });
  const backdrop = new ElementFixture();
  let backdropTarget = timeline;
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
      document: {
        snapshot: { name: "Example", placements: [], definitions: {} },
      },
      state: { playing: true },
      pause,
    },
    projectEntry: "composition.timeline",
    inspect: {
      document: () => undefined,
      hitPreview: async () => undefined,
      preview: () =>
        mediaSkimming
          ? undefined
          : {
              sessionId: "test",
              revision: 1,
              frame: 17,
              scope: "root",
              fps: [24, 1],
              bounds: new DOMRect(50, 20, 480, 270),
              selections: [],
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
      timelineAt: ([frame]: number[]) => ({
        document: {
          sessionId: "test",
          revision: 1,
          scope: "root",
          fps: [24, 1],
          frame,
          selections: [],
        },
        hit: { kind: "time", frame },
        frame,
      }),
      isCurrent: () => true,
    },
    timeline: {
      describeTarget: () => undefined,
      rowLayout: () => ({
        scope: "root",
        rows: [],
        rulerHeight: 26,
        scrollTop: 0,
        contentHeight: 0,
        viewportHeight: 100,
      }),
    },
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
    hit = timeline,
    [clientX, clientY] = [25, 50]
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
    backdrop,
    captureOrder,
    clearMediaSkim,
    contextDismissal,
    drawRegion,
    commentTool: elements["comment-tool"],
    elements,
    readDraft: () => onDraftChange.mock.lastCall?.[0],
    pause,
    pointer,
    retargetSkim,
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
  const { elements, pointer, shell, readDraft, dispose } = editor({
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
    pointer("contextmenu", shell, elements.timeline, [frame, 50]);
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
        backdrop,
        commentTool,
        elements,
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

      pointer(input, backdrop, elements.timeline, [85, 60]);
      await vi.waitFor(() =>
        expect(showDraft).toHaveBeenLastCalledWith(
          expect.objectContaining({ label: "Timeline · Frame 85" })
        )
      );
      expect(retargetSkim).toHaveBeenCalledExactlyOnceWith(
        elements.timeline,
        [85, 60]
      );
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
