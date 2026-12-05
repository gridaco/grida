import { RecentStore } from "@grida/daemon/server";
import type { Workspace } from "@grida/daemon";
import { createHash } from "node:crypto";
import path from "node:path";

type WorkspaceReference = Pick<Workspace, "root" | "opened_at" | "pinned">;
type Observation = Awaited<ReturnType<RecentStore["observe"]>>[number];

/** Main owns project history. Workspace permissions stay in the catalog. */
export class ProjectHistory {
  private readonly store: RecentStore;
  private readonly observations = new WeakMap<
    ProjectHistory.Entry,
    Observation
  >();

  constructor(
    userData: string,
    listWorkspaces: () => Promise<readonly WorkspaceReference[]>
  ) {
    this.store = new RecentStore(path.join(userData, "project-history"), {
      privateFile: process.platform === "win32" ? undefined : true,
      // Match the workspace catalog's capacity when seeding existing recents.
      maxEntries: 100,
      initialEntries: async () =>
        (await listWorkspaces())
          .filter(({ root }) => path.isAbsolute(root))
          .map(({ root, opened_at, pinned }) => ({
            path: root,
            opened_at,
            pinned,
          })),
    });
  }

  async list(): Promise<readonly ProjectHistory.Entry[]> {
    const entries = await this.store.observe();
    return entries
      .filter((entry) => path.isAbsolute(entry.path))
      .map((entry) => {
        const { kind } = entry;
        const project: ProjectHistory.Entry = {
          id: createHash("sha256").update(entry.path).digest("hex"),
          path: entry.path,
          name: path.basename(entry.path),
          kind: kind === "canvas" || kind === "film" ? kind : "workspace",
          pinned: entry.pinned,
          opened_at: entry.opened_at,
        };
        this.observations.set(project, entry);
        return project;
      });
  }

  async find(id: string): Promise<ProjectHistory.Entry | undefined> {
    return (await this.list()).find((entry) => entry.id === id);
  }

  async record(
    path: string,
    kind: ProjectHistory.Kind,
    recent?: ProjectHistory.Entry
  ) {
    if (!recent) {
      await this.store.touch(path, { kind });
      return;
    }
    const observation = this.observations.get(recent);
    if (observation) await this.store.touchObserved(observation, { kind });
  }

  async remove(
    id: string,
    check: () => void = () => {}
  ): Promise<{ removed: boolean }> {
    const entry = await this.find(id);
    const observation = entry && this.observations.get(entry);
    check();
    return {
      removed: !!observation && (await this.store.forgetObserved(observation)),
    };
  }
}

export namespace ProjectHistory {
  export type Kind = "workspace" | "canvas" | "film";

  export type Entry = Readonly<{
    id: string;
    path: string;
    name: string;
    kind: Kind;
    pinned: boolean;
    opened_at: number;
  }>;
}
