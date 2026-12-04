import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { FilmIcon, FolderOpenIcon, PlusIcon } from "lucide-react";
import { Button } from "@app/ui/components/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@app/ui/components/context-menu";
import { getDesktopBridge } from "@/lib/desktop/bridge";
import type {
  VideoProjectsBridge,
  VideoRecentProject,
} from "../src/bridge/video-comment";
import { mountVideoProjectCovers } from "./video-project-covers";

const cardGrid =
  "grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-4";

function navigateProjectCards(event: KeyboardEvent<HTMLElement>) {
  const { key, target } = event;
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey)
    return;
  if (
    !(target instanceof HTMLButtonElement) ||
    !target.matches("[data-video-project-card]")
  )
    return;

  const vertical = key === "ArrowUp" || key === "ArrowDown";
  if (!vertical && key !== "ArrowLeft" && key !== "ArrowRight") return;
  event.preventDefault();

  const direction = key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1;
  const origin = target.getBoundingClientRect();
  let nearest: HTMLButtonElement | undefined;
  let nearestRowOrColumn = Infinity;
  let nearestColumn = Infinity;

  for (const card of event.currentTarget.querySelectorAll<HTMLButtonElement>(
    "[data-video-project-card]:enabled"
  )) {
    const rect = card.getBoundingClientRect();
    const dx = rect.left - origin.left;
    const dy = rect.top - origin.top;
    const distance = direction * (vertical ? dy : dx);
    if (distance <= 0 || (!vertical && dy !== 0)) continue;

    const columnOffset = Math.abs(dx);
    if (
      distance < nearestRowOrColumn ||
      (distance === nearestRowOrColumn && columnOffset < nearestColumn)
    ) {
      nearest = card;
      nearestRowOrColumn = distance;
      nearestColumn = columnOffset;
    }
  }
  nearest?.focus();
}

export function VideoProjects({ bridge }: { bridge: VideoProjectsBridge }) {
  const [recent, setRecent] = useState<readonly VideoRecentProject[]>();
  const [listError, setListError] = useState(false);
  const [launchError, setLaunchError] = useState("");
  const [opening, setOpening] = useState(false);
  const [menuProjectId, setMenuProjectId] = useState<string>();
  const cards = useRef<HTMLUListElement>(null);

  useEffect(() => {
    let revision = 0;
    const refresh = () => {
      const requested = ++revision;
      void bridge.listProjects().then(
        (projects) => {
          if (requested !== revision) return;
          setRecent((previous) =>
            previous?.length === projects.length &&
            previous.every(
              ({ id, hasCover }, index) =>
                id === projects[index].id &&
                hasCover === projects[index].hasCover
            )
              ? previous
              : projects
          );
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

  useEffect(() => {
    if (cards.current) return mountVideoProjectCovers(cards.current, bridge);
  }, [bridge, recent]);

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
      onKeyDown={navigateProjectCards}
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
            isNew
            disabled={opening}
            onActivate={() => void choose(bridge.createProject)}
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
            <ul ref={cards} className={cardGrid}>
              {recent.map((project) => (
                <ContextMenu
                  key={project.id}
                  onOpenChange={(open) => {
                    if (open) setMenuProjectId(project.id);
                  }}
                >
                  <ContextMenuTrigger asChild>
                    <li
                      className="group/recent min-w-0"
                      data-menu-active={
                        menuProjectId === project.id ? "" : undefined
                      }
                      onContextMenu={(event) =>
                        event.currentTarget
                          .querySelector<HTMLButtonElement>(
                            "[data-video-project-card]"
                          )
                          ?.focus({ preventScroll: true })
                      }
                    >
                      <ProjectCard
                        label={project.name}
                        coverId={project.hasCover ? project.id : undefined}
                        disabled={opening}
                        onActivate={() =>
                          void choose(() =>
                            bridge.openRecentProject(project.id)
                          )
                        }
                      >
                        <FilmIcon aria-hidden="true" className="size-6" />
                      </ProjectCard>
                    </li>
                  </ContextMenuTrigger>
                  <ContextMenuContent
                    className="min-w-[200px]"
                    onCloseAutoFocus={() => {
                      // Keep the ring through the exit animation until Radix restores focus.
                      setMenuProjectId((id) =>
                        id === project.id ? undefined : id
                      );
                    }}
                  >
                    <ContextMenuItem
                      className="text-xs"
                      onSelect={async () => {
                        try {
                          await getDesktopBridge()?.shell.show_item_in_folder(
                            project.path
                          );
                        } catch (error) {
                          console.warn(
                            "[video-projects] reveal failed:",
                            error
                          );
                        }
                      }}
                    >
                      Reveal in Finder
                    </ContextMenuItem>
                    <ContextMenuItem
                      className="text-xs"
                      onSelect={async () => {
                        try {
                          await navigator.clipboard.writeText(project.path);
                        } catch (error) {
                          console.warn(
                            "[video-projects] clipboard write failed:",
                            error
                          );
                        }
                      }}
                    >
                      Copy path
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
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
  isNew = false,
  coverId,
  disabled,
  onActivate,
  children,
}: {
  label: string;
  isNew?: boolean;
  coverId?: string;
  disabled: boolean;
  onActivate: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-video-project-card=""
      data-existing={isNew ? undefined : ""}
      disabled={disabled}
      onKeyDown={(event) => {
        if (isNew) return;
        if (event.key === " ") event.preventDefault();
        if (
          event.key === "Escape" &&
          !event.defaultPrevented &&
          !event.repeat
        ) {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.blur();
        }
      }}
      onClick={(event) => {
        // Keyboard and assistive activation dispatch a click with no click count.
        if (isNew || event.detail === 0) onActivate();
        else event.currentTarget.focus();
      }}
      onDoubleClick={isNew ? undefined : onActivate}
      className="group grid w-full gap-2 rounded-lg text-left outline-none disabled:opacity-60 data-existing:select-none"
    >
      <span
        data-new={isNew ? "" : undefined}
        data-cover={coverId ? "" : undefined}
        className="relative grid aspect-video place-items-center overflow-hidden rounded-lg border bg-muted/50 text-muted-foreground ring-ring ring-offset-2 ring-offset-background transition-colors group-hover:bg-muted group-hover:text-foreground group-focus-visible:ring-2 group-[:focus[data-existing]]:ring-2 group-data-menu-active/recent:ring-2 data-cover:bg-muted data-new:border-dashed"
      >
        {coverId ? (
          <>
            <span data-video-cover-fallback hidden>
              {children}
            </span>
            <canvas
              aria-hidden="true"
              data-video-cover={coverId}
              className="pointer-events-none absolute inset-0 size-full bg-muted object-contain"
              hidden
            />
          </>
        ) : (
          children
        )}
      </span>
      <span className="truncate text-sm font-medium">{label}</span>
    </button>
  );
}
