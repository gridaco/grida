import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { VideoCommentNotice } from "./video-comment-notice";
import { VideoCommentSubmission } from "./video-comment-submission";
import { VideoMediaContextMenu } from "./video-editor/media-context-menu";
import "./app.css";

declare global {
  interface Window {
    filmCommentTest: {
      attempts: string[];
      failFirst(): void;
      acceptRetry(): void;
    };
  }
}

const firstDelivery = Promise.withResolvers<void>();
const retryDelivery = Promise.withResolvers<void>();
const attempts: string[] = [];
const submission = new VideoCommentSubmission(
  () => ({
    projectId: "film",
    workspaceId: "workspace",
    window: null,
    target: "chat",
  }),
  async (_comment, id) => {
    attempts.push(id);
    await (attempts.length === 1
      ? firstDelivery.promise
      : retryDelivery.promise);
  }
);

const item = {
  kind: "movie",
  source: "interview.mp4",
  name: "Interview clip",
} as const;
const mount = document.getElementById("root")!;
flushSync(() => {
  createRoot(mount).render(
    <main>
      <textarea aria-label="Chat draft" />
      <VideoCommentNotice submission={submission} />
      <VideoMediaContextMenu
        projectRoot="/projects/film"
        readContext={(target) =>
          tile.contains(target)
            ? { card: tile, targets: [{ item }] }
            : undefined
        }
        prepareComment={async () => ({
          label: "Interview clip",
          send: (text) =>
            submission.trySubmit({
              text,
              context: "Interview clip at source frame 12",
              label: "Interview clip",
            }),
        })}
      />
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
};
