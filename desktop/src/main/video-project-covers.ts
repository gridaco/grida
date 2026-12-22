// GRIDA-SEC-004 — only Main resolves a recent ID to a Nothing scene path.
import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import type { WebContents } from "electron";
import {
  findProjectCover,
  SceneRenderClient,
  type RenderableScene,
} from "@nothing-sdk/editor/client";
import type {
  VideoCoverPicture,
  VideoCoverPoster,
} from "../bridge/video-comment";
import { ipc_sender } from "./ipc-sender";

const bounds = [320, 180] as const;

async function resolveCover(project: string): Promise<string | null> {
  try {
    if ((await realpath(project)) !== project) return null;
    const cover = await findProjectCover(project);
    if (!cover) return null;
    const scene = await realpath(cover);
    // Recents stores canonical entry paths. Automatic previews stay beside that entry.
    return dirname(scene) === dirname(cover) ? scene : null;
  } catch {
    return null;
  }
}

type Visit = {
  client: SceneRenderClient;
  scenes: Map<string, Promise<RenderableScene | null>>;
  lifetime: AbortController;
  hover?: { id: string; abort: AbortController };
  unwatch(): void;
};

export class VideoProjectCovers {
  private readonly visits = new Map<WebContents, Visit>();

  constructor(
    private readonly executable: string,
    private readonly recentPath: (id: string) => Promise<string | undefined>
  ) {}

  async hasCover(id: string): Promise<boolean> {
    const project = await this.recentPath(id);
    return !!project && Boolean(await resolveCover(project));
  }

  async load(
    owner: WebContents,
    id: string,
    signal: AbortSignal,
    check: () => void
  ): Promise<VideoCoverPoster | null> {
    const project = await this.recentPath(id);
    check();
    if (!project) return null;

    let visit = this.visits.get(owner);
    if (!visit) {
      visit = {
        client: new SceneRenderClient(this.executable),
        scenes: new Map(),
        lifetime: new AbortController(),
        unwatch: ipc_sender.watchNavigation(owner, () =>
          this.closeVisit(owner)
        ),
      };
      this.visits.set(owner, visit);
    }
    let opening = visit.scenes.get(id);
    if (!opening) {
      opening = resolveCover(project).then((cover) => {
        visit.lifetime.signal.throwIfAborted();
        check();
        return cover ? visit.client.openScene(cover) : null;
      });
      visit.scenes.set(id, opening);
    }

    try {
      const scene = await opening;
      if (!scene) return null;
      check();
      const picture = await scene.renderFrame(0, bounds, {
        signal: AbortSignal.any([signal, visit.lifetime.signal]),
      });
      return {
        picture,
        frameRate: scene.frameRate,
        frameCount: scene.frameCount,
      };
    } catch {
      return null;
    }
  }

  async frame(
    owner: WebContents,
    id: string,
    frame: number,
    route: AbortSignal,
    check: () => void
  ): Promise<VideoCoverPicture | null> {
    const visit = this.visits.get(owner);
    if (!visit) return null;
    const opening = visit.scenes.get(id);
    if (!opening) return null;

    visit.hover?.abort.abort();
    const hover = { id, abort: new AbortController() };
    visit.hover = hover;
    const signal = AbortSignal.any([
      route,
      visit.lifetime.signal,
      hover.abort.signal,
    ]);
    try {
      const scene = await opening;
      if (signal.aborted || !scene || frame >= scene.frameCount) return null;
      check();
      const picture = await scene.renderFrame(frame, bounds, { signal });
      return signal.aborted ? null : picture;
    } catch {
      return null;
    } finally {
      if (visit.hover === hover) visit.hover = undefined;
    }
  }

  cancel(owner: WebContents, id: string): void {
    const visit = this.visits.get(owner);
    if (visit?.hover?.id === id) visit.hover.abort.abort();
  }

  close(): void {
    for (const owner of this.visits.keys()) this.closeVisit(owner);
  }

  private closeVisit(owner: WebContents): void {
    const visit = this.visits.get(owner);
    if (!visit) return;
    this.visits.delete(owner);
    visit.unwatch();
    visit.lifetime.abort();
    void visit.client.close().catch(() => {});
  }
}
