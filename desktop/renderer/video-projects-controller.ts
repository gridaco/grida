import { localOpenFailureMessage } from "../src/bridge/local-open";
import type {
  VideoProjectsBridge,
  VideoRecentProject,
} from "../src/bridge/video-comment";

type VideoProjectsState = Readonly<{
  recent?: readonly VideoRecentProject[];
  listError: boolean;
  busy: boolean;
}>;

type Selection = "create" | "picker" | VideoRecentProject;

export class VideoProjectsController {
  private state: VideoProjectsState = { listError: false, busy: false };
  private readonly listeners = new Set<() => void>();
  private visit?: { revision: number };

  constructor(
    private readonly bridge: Pick<
      VideoProjectsBridge,
      | "listProjects"
      | "createProject"
      | "openProject"
      | "openRecentProject"
      | "removeRecentProject"
    >,
    private readonly presentation: {
      navigate(destination: string): void;
      error(message: string): void;
    }
  ) {}

  readonly read = () => this.state;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly mount = () => {
    const visit = { revision: 0 };
    this.visit = visit;
    if (this.state.busy) this.update({ busy: false });
    void this.refresh();
    return () => {
      if (this.visit === visit) this.visit = undefined;
    };
  };

  readonly refresh = async () => {
    const visit = this.visit;
    if (!visit) return;
    const revision = ++visit.revision;
    const current = () => this.visit === visit && visit.revision === revision;
    try {
      const projects = await this.bridge.listProjects();
      if (!current()) return;
      const previous = this.state.recent;
      const same =
        previous?.length === projects.length &&
        previous.every(({ id, name, path, hasCover }, index) => {
          const project = projects[index];
          return (
            id === project.id &&
            name === project.name &&
            path === project.path &&
            hasCover === project.hasCover
          );
        });
      if (!same || this.state.listError)
        this.update({ recent: same ? previous : projects, listError: false });
    } catch {
      if (current() && !this.state.listError) this.update({ listError: true });
    }
  };

  choose(selection: Selection, stillOnPage: () => boolean) {
    const action = selection === "create" ? "create" : "open";
    const project = typeof selection === "object" ? selection : undefined;
    return this.run(
      async (current) => {
        const result = await (project
          ? this.bridge.openRecentProject(project.id)
          : action === "create"
            ? this.bridge.createProject()
            : this.bridge.openProject());
        if (!current() || result.kind === "cancelled") return;
        if (result.kind === "opened") {
          this.presentation.navigate(result.destination);
          return;
        }
        if (project && result.recentRemoved) this.removeFromList(project.id);
        this.presentation.error(
          localOpenFailureMessage(result, "video project", action)
        );
      },
      localOpenFailureMessage({ kind: "unavailable" }, "video project", action),
      stillOnPage
    );
  }

  remove(id: string) {
    return this.run(async (current) => {
      const { removed } = await this.bridge.removeRecentProject(id);
      if (!current()) return;
      if (removed) this.removeFromList(id);
      else void this.refresh();
    }, "Couldn’t remove the video project from Recents. Try again.");
  }

  private async run(
    operation: (current: () => boolean) => Promise<void>,
    errorMessage: string,
    stillOnPage = () => true
  ) {
    const visit = this.visit;
    if (!visit || this.state.busy) return;
    const current = () => this.visit === visit && stillOnPage();
    this.update({ busy: true });
    try {
      await operation(current);
    } catch {
      if (current()) this.presentation.error(errorMessage);
    } finally {
      if (this.visit === visit) this.update({ busy: false });
    }
  }

  private removeFromList(id: string) {
    // Starting a new read supersedes every list requested before removal.
    void this.refresh();
    this.update({
      recent: this.state.recent?.filter((project) => project.id !== id),
    });
  }

  private update(change: Partial<VideoProjectsState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
}
