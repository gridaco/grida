import { useEffect, useState, type ReactNode } from "react";
import { FilmIcon, FolderOpenIcon, PlusIcon } from "lucide-react";
import { Button } from "@app/ui/components/button";
import type {
  VideoProjectsBridge,
  VideoRecentProject,
} from "../src/bridge/video-comment";

const cardGrid =
  "grid grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] gap-4";

export function VideoProjects({ bridge }: { bridge: VideoProjectsBridge }) {
  const [recent, setRecent] = useState<readonly VideoRecentProject[]>();
  const [listError, setListError] = useState(false);
  const [launchError, setLaunchError] = useState("");
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    let revision = 0;
    const refresh = () => {
      const requested = ++revision;
      void bridge.listProjects().then(
        (projects) => {
          if (requested !== revision) return;
          setRecent(projects);
          setListError(false);
        },
        () => {
          if (requested === revision) setListError(true);
        }
      );
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      revision++;
      window.removeEventListener("focus", refresh);
    };
  }, [bridge]);

  async function choose(action: () => Promise<string | undefined>) {
    const source = location.href;
    setOpening(true);
    setLaunchError("");
    try {
      const project = await action();
      // Load the video document so its scoped preload can mount the viewer.
      if (project && location.href === source) location.assign(project);
    } catch (error) {
      setLaunchError(error instanceof Error ? error.message : String(error));
    } finally {
      setOpening(false);
    }
  }

  return (
    <main
      aria-labelledby="video-projects-heading"
      className="min-w-0 flex-1 overflow-y-auto"
    >
      <div className="mx-auto max-w-5xl px-6 pt-8 pb-10 sm:px-8">
        <header className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <h1
            id="video-projects-heading"
            className="text-2xl font-semibold tracking-tight"
          >
            Videos
          </h1>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={opening}
            onClick={() => void choose(bridge.openProject)}
          >
            <FolderOpenIcon aria-hidden="true" />
            Open Project…
          </Button>
        </header>

        <div className={cardGrid}>
          <ProjectCard
            label="New Project"
            disabled={opening}
            onClick={() => void choose(bridge.createProject)}
          >
            <PlusIcon aria-hidden="true" className="size-6" />
          </ProjectCard>
        </div>
        {launchError && (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {launchError}
          </p>
        )}

        <section aria-labelledby="video-recents-heading" className="mt-8">
          <h2 id="video-recents-heading" className="mb-3 text-sm font-medium">
            Recents
          </h2>
          {listError && (
            <p role="status" className="text-sm text-muted-foreground">
              Couldn’t load recent projects.
            </p>
          )}
          {recent?.length ? (
            <ul className={cardGrid}>
              {recent.map((project) => (
                <li key={project.id} className="min-w-0">
                  <ProjectCard
                    label={project.name}
                    path={project.path}
                    disabled={opening}
                    onClick={() =>
                      void choose(() => bridge.openRecentProject(project.id))
                    }
                  >
                    <FilmIcon aria-hidden="true" className="size-6" />
                  </ProjectCard>
                </li>
              ))}
            </ul>
          ) : (
            !listError && (
              <p role="status" className="text-sm text-muted-foreground">
                {recent
                  ? "No recent projects yet."
                  : "Loading recent projects…"}
              </p>
            )
          )}
        </section>
      </div>
    </main>
  );
}

function ProjectCard({
  label,
  path,
  disabled,
  onClick,
  children,
}: {
  label: string;
  path?: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={path ?? label}
      disabled={disabled}
      onClick={onClick}
      className="group grid w-full gap-2 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-60"
    >
      <span
        data-new={path ? undefined : ""}
        className="grid aspect-video place-items-center rounded-lg border bg-muted/50 text-muted-foreground transition-colors group-hover:bg-muted group-hover:text-foreground data-new:border-dashed"
      >
        {children}
      </span>
      <span className="min-w-0">
        <span className="block truncate text-sm font-medium">{label}</span>
        {path && (
          <span className="block truncate text-xs text-muted-foreground">
            {path}
          </span>
        )}
      </span>
    </button>
  );
}
