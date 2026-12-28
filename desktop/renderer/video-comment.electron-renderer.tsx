import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { demoVoiceHost } from "@/app/(dev)/ui/components/composer/demo-voice";
import { ComposerVoiceHostContext } from "@/scaffolds/desktop/shared/composer-dictation-controls";
import type { ComposerVoice } from "@/scaffolds/desktop/shared/composer-voice";
import { VideoCommentNotice } from "./video-comment-notice";
import { VideoCommentSubmission } from "./video-comment-submission";
import { VideoContextDismissal } from "./video-editor/context-dismissal";
import { VideoMediaContextMenu } from "./video-editor/media-context-menu";
import { mountVideoMediaPane } from "./video-editor/media-pane";
import { SkimHold } from "./video-editor/skim-hold";
import "./app.css";

declare global {
  interface Window {
    filmCommentTest: {
      attempts: { id: string; text: string }[];
      transcribe?(text: string): void;
      failFirst(): void;
      acceptRetry(): void;
      mountMediaSelection(): () => void;
      retargeted?: { text: string; sources: string[] };
    };
  }
}

const firstDelivery = Promise.withResolvers<void>();
const retryDelivery = Promise.withResolvers<void>();
const attempts: Window["filmCommentTest"]["attempts"] = [];
const submission = new VideoCommentSubmission(
  () => ({
    projectId: "film",
    workspaceId: "workspace",
    window: null,
    target: "chat",
  }),
  async ({ text }, id) => {
    attempts.push({ id, text });
    await (attempts.length === 1
      ? firstDelivery.promise
      : retryDelivery.promise);
  }
);

// Use the gallery's synthetic stream and let the test finish recognition.
const voice: ComposerVoice.Host = {
  ...demoVoiceHost,
  recognize(_, signal) {
    const { promise, resolve } = Promise.withResolvers<string>();
    signal.addEventListener(
      "abort",
      () => {
        delete window.filmCommentTest.transcribe;
        resolve("");
      },
      { once: true }
    );
    return {
      result: promise,
      stop: () => {
        window.filmCommentTest.transcribe = resolve;
      },
    };
  },
};

const item = {
  kind: "movie",
  source: "interview.mp4",
  name: "Interview clip",
  sound: false,
} as const;
const mount = document.getElementById("root")!;
flushSync(() => {
  createRoot(mount).render(
    <main>
      <textarea aria-label="Chat draft" />
      <VideoCommentNotice submission={submission} />
      <ComposerVoiceHostContext value={voice}>
        <VideoMediaContextMenu
          projectRoot="/projects/film"
          readContext={(target) =>
            tile.contains(target)
              ? { card: tile, targets: [{ item }] }
              : undefined
          }
          prepareComment={async () => ({
            label: "Interview clip",
            prepareSend: () => {
              const submit = submission.captureSubmit();
              return (text) =>
                submit({
                  text,
                  context: "Interview clip at source frame 12",
                  label: "Interview clip",
                });
            },
          })}
        />
      </ComposerVoiceHostContext>
    </main>
  );
});

// The media pane mounts its cards imperatively in the editor too.
const tile = document.createElement("button");
tile.type = "button";
tile.dataset.role = "video-media-item";
tile.dataset.source = item.source;
tile.textContent = item.name;
mount.querySelector('[data-role="media"]')!.append(tile);

window.filmCommentTest = {
  attempts,
  failFirst: () =>
    firstDelivery.reject(new Error("Simulated comment delivery failure.")),
  acceptRetry: retryDelivery.resolve,
  mountMediaSelection() {
    const shell = document.createElement("section");
    shell.dataset.testid = "media-selection";
    shell.className = "fixed inset-x-5 top-40 bottom-5 z-50 bg-background";
    const mount = document.createElement("div");
    mount.className = "h-full";
    const outside = document.createElement("button");
    outside.dataset.testid = "outside-media-selection";
    outside.className = "absolute right-2 bottom-2";
    outside.textContent = "Outside Media";
    const backdrop = document.createElement("div");
    backdrop.className = "absolute inset-0";
    shell.append(mount, outside, backdrop);
    document.body.append(shell);

    const lifetime = new AbortController();
    const skim = new SkimHold();
    const context = new VideoContextDismissal(
      backdrop,
      skim,
      lifetime.signal,
      ([x, y]) =>
        document
          .elementsFromPoint(x, y)
          .find(
            (target) =>
              target !== backdrop && target !== shell && shell.contains(target)
          ) ?? null,
      () => {}
    );
    const pane = mountVideoMediaPane(
      mount,
      {
        fps: [24, 1],
        list: async () => [
          item,
          { kind: "movie", source: "outro.mp4", name: "Outro", sound: false },
        ],
        onChange: () => () => {},
        dragOver: () => false,
        drop: async () => {},
        dragEnd() {},
      },
      (error) => console.error(error),
      skim,
      context
    );
    let release: (() => void) | undefined;
    context.onRetarget((intent) => {
      if (!(intent.target instanceof Element)) return false;
      const target = pane.contextFor(intent.target, intent.at);
      if (!target) return false;
      return intent.moveTo("comment", (text) => {
        window.filmCommentTest.retargeted = {
          text,
          sources: target.targets.map(({ item }) => item.source),
        };
        release?.();
      });
    });
    return () => {
      release?.();
      release = context.open({
        kind: "comment",
        dismiss: () => release?.(),
        close: () => release?.(),
        readText: () => "Keep the note",
      });
    };
  },
};
