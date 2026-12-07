import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { FilmIcon, FolderOpenIcon, PlusIcon } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@app/ui/components/alert";
import { Badge } from "@app/ui/components/badge";
import { Button } from "@app/ui/components/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@app/ui/components/context-menu";
import { getDesktopBridge } from "@/lib/desktop/bridge";
import videoArt from "@/scaffolds/desktop/home/artwork/video.svg";
import { showVideoProjectError } from "@/scaffolds/desktop/video-project-feedback";
import type {
  VideoProjectsBridge,
  VideoRecentProject,
} from "../src/bridge/video-comment";
import { mountVideoProjectCovers } from "./video-project-covers";
import { VideoProjectsController } from "./video-projects-controller";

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
  const controller = useMemo(
    () =>
      new VideoProjectsController(bridge, {
        // A full document load lets the scoped video preload mount the viewer.
        navigate: (destination) => location.assign(destination),
        error: showVideoProjectError,
      }),
    [bridge]
  );
  const { recent, listError, busy } = useSyncExternalStore(
    controller.subscribe,
    controller.read
  );
  const [menuProjectId, setMenuProjectId] = useState<string>();
  const cards = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const unmount = controller.mount();
    window.addEventListener("focus", controller.refresh);
    return () => {
      unmount();
      window.removeEventListener("focus", controller.refresh);
    };
  }, [controller]);

  useEffect(() => {
    if (cards.current) return mountVideoProjectCovers(cards.current, bridge);
  }, [bridge, recent]);

  function choose(selection: "create" | "picker" | VideoRecentProject) {
    const source = location.href;
    void controller.choose(selection, () => location.href === source);
  }

  return (
    <main
      aria-labelledby="video-projects-heading"
      className="desktop-native-drag-scroll-viewport min-w-0 flex-1 overflow-y-auto"
      onKeyDown={navigateProjectCards}
    >
      <div className="mx-auto max-w-5xl px-6 pt-8 pb-10 sm:px-8">
        <header className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <h1
            id="video-projects-heading"
            className="flex items-center gap-2.5 text-2xl font-semibold tracking-tight"
          >
            Videos
            <Badge
              variant="outline"
              className="border-orange-500/25 bg-orange-500/10 font-handwritten text-lg leading-none font-semibold tracking-normal text-orange-800 dark:text-orange-300"
            >
              Alpha
            </Badge>
          </h1>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => choose("picker")}
          >
            <FolderOpenIcon aria-hidden="true" />
            Open Project…
          </Button>
        </header>

        <Alert
          role="note"
          className="mb-6 block overflow-hidden rounded-xl border-orange-500/20 bg-linear-to-br from-orange-100 via-amber-50 to-background p-6 sm:p-7 dark:from-orange-950/65 dark:via-amber-950/25"
        >
          <img
            src={`${videoArt}#still`}
            alt=""
            className="pointer-events-none absolute inset-y-0 right-0 hidden h-full w-[44%] mask-[linear-gradient(to_right,transparent,rgb(0_0_0_/_0.04)_15%,rgb(0_0_0_/_0.22)_32%,rgb(0_0_0_/_0.55)_52%,rgb(0_0_0_/_0.9)_78%,black)] object-cover md:block"
          />
          <div className="relative space-y-1 md:w-[56%]">
            <AlertTitle className="text-lg font-semibold">
              Technical Preview
            </AlertTitle>
            <AlertDescription className="max-w-[44ch] leading-relaxed">
              Videos is still in development. You may encounter bugs, and
              features may change between releases.
            </AlertDescription>
            <a
              href="https://grida.co/docs/editor/video/"
              target="_blank"
              rel="noreferrer"
              className="inline-block text-sm underline underline-offset-4"
            >
              Read the Videos guide
            </a>
          </div>
        </Alert>

        <div className={cardGrid}>
          <ProjectCard
            label="New Project"
            isNew
            disabled={busy}
            onActivate={() => choose("create")}
          >
            <PlusIcon aria-hidden="true" className="size-6" />
          </ProjectCard>
        </div>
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
                        disabled={busy}
                        onActivate={() => choose(project)}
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
                    <ContextMenuItem
                      className="text-xs"
                      disabled={busy}
                      onSelect={() => void controller.remove(project.id)}
                    >
                      Remove from Recents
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
