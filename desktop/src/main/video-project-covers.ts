// GRIDA-SEC-004 — only Main resolves a recent ID to an N4 scene path.
import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import type { WebContents } from "electron";
import * as n4 from "@nothing-sdk/n4-editor/client";
import type {
  VideoCoverPicture,
  VideoCoverPoster,
} from "../bridge/video-comment";
import { ipc_sender } from "./ipc-sender";

const bounds = [320, 180] as const;

// Keep the published SDK usable until the new exports ship in a matched release.
type Scene = {
  readonly frameRate: readonly [number, number];
  readonly frameCount: number;
  renderFrame(
    frame: number,
    bounds: readonly [number, number],
    options: { signal: AbortSignal }
  ): Promise<VideoCoverPicture>;
};

type SceneClient = {
  openScene(path: string): Promise<Scene>;
  close(): Promise<void>;
};

const SceneRenderClient = Reflect.get(n4, "SceneRenderClient") as
  | (new (executable: string) => SceneClient)
  | undefined;
const findProjectCover = Reflect.get(n4, "findProjectCover") as
  | ((project: string) => Promise<string | null>)
  | undefined;

async function resolveCover(project: string): Promise<string | null> {
  if (!SceneRenderClient || !findProjectCover) return null;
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
  owner: WebContents;
  client: SceneClient;
  scenes: Map<string, Promise<Scene | null>>;
  lifetime: AbortController;
  hover?: { id: string; abort: AbortController };
  unwatch(): void;
};

export class VideoProjectCovers {
  private visit?: Visit;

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
    if (!SceneRenderClient) return null;
    const project = await this.recentPath(id);
    check();
    if (!project) return null;

    if (this.visit?.owner !== owner) {
      this.close();
      this.visit = {
        owner,
        client: new SceneRenderClient(this.executable),
        scenes: new Map(),
        lifetime: new AbortController(),
        unwatch: ipc_sender.watchNavigation(owner, () => this.close()),
      };
    }
    const visit = this.visit;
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
    const visit = this.visit;
    if (visit?.owner !== owner) return null;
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
    const visit = this.visit;
    if (visit?.owner === owner && visit.hover?.id === id)
      visit.hover.abort.abort();
  }

  close(): void {
    const visit = this.visit;
    if (!visit) return;
    this.visit = undefined;
    visit.unwatch();
    visit.lifetime.abort();
    void visit.client.close().catch(() => {});
  }
}
