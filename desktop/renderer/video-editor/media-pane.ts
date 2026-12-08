import type { MediaSource } from "@nothing-sdk/n4-editor/media";
import { formatElapsedTime } from "@nothing-sdk/n4-editor/timeline";
import type { MediaItem, MediaPicture } from "@nothing-sdk/n4-editor/types";
import { ComposerReferenceDrop } from "@/kits/composer/composer-reference-drop";
import type { WorkspaceMention } from "@/kits/composer/workspace-mention";
import type { VideoContextDismissal } from "./context-dismissal";
import {
  MediaBrowser,
  type MediaAsset,
  type MediaFolder,
  type MediaTarget,
} from "./media-browser";
import {
  MediaSelection,
  type Point,
  type SelectionModifiers,
} from "./media-selection";
import { MediaSkim } from "./media-skim";
import type { SkimHold } from "./skim-hold";

type Tile = {
  item: MediaItem;
  button: HTMLButtonElement;
  poster: HTMLElement;
  thumbnail: HTMLCanvasElement;
  time: HTMLElement;
  frames?: number;
};

type DragPreview = {
  chip: HTMLElement;
  label: string;
  references: WorkspaceMention.Reference[];
  placement?: MediaItem;
  composer: ComposerReferenceDrop;
  hasPlacementPreview: boolean;
};

type CardDrag = {
  card: HTMLButtonElement;
  pointerId: number;
  start: Point;
  preview?: DragPreview;
};

type Marquee = {
  pointerId: number;
  start: Point;
  initialScrollTop: number;
  end: Point;
  moved: boolean;
  modifiers: SelectionModifiers;
};

export type MediaContext = {
  card?: HTMLButtonElement;
  targets: readonly MediaTarget[];
};

const cardGrid =
  "grid grid-cols-[repeat(auto-fill,minmax(min(100%,124px),1fr))] gap-1.5";
const cardButton =
  "group/media-card min-w-0 select-none rounded-md p-0.5 text-left outline-none";
const cardPoster =
  "relative grid aspect-video place-items-center rounded ring-2 ring-transparent " +
  "group-hover/media-card:ring-foreground/8 group-aria-selected/media-card:ring-foreground/20 " +
  "group-focus-visible/media-card:outline-2 group-focus-visible/media-card:outline-ring";
const cardLabel =
  "min-w-0 truncate rounded px-0.5 text-xs " +
  "group-aria-selected/media-card:bg-primary group-aria-selected/media-card:text-primary-foreground";

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  label?: string
) {
  const node = document.createElement(tag);
  node.className = className;
  if (label !== undefined) node.textContent = label;
  return node;
}

function folderGlyph(size: string) {
  const folder = element(
    "span",
    `${size} relative block shrink-0 [container-type:size] [--folder-radius:18cqh]` +
      " [--folder-back:color-mix(in_oklab,var(--muted-foreground)_84%,var(--muted))]" +
      " before:absolute before:inset-x-0 before:top-[18%] before:bottom-[12%] before:rounded-(--folder-radius) before:bg-(--folder-back)" +
      " after:absolute after:inset-x-0 after:top-[34%] after:bottom-0 after:rounded-(--folder-radius) after:bg-[color-mix(in_oklab,var(--muted-foreground)_68%,var(--muted))]"
  );
  const tab = element(
    "span",
    "absolute top-0 left-0 h-[44%] w-[41%] rounded-t-(--folder-radius) bg-(--folder-back)"
  );
  folder.setAttribute("aria-hidden", "true");
  folder.append(tab);
  return folder;
}

function draw(canvas: HTMLCanvasElement, picture: MediaPicture) {
  const context = canvas.getContext("2d");
  if (!context) return false;
  canvas.width = picture.width;
  canvas.height = picture.height;
  context.putImageData(
    new ImageData(
      new Uint8ClampedArray(picture.rgba),
      picture.width,
      picture.height
    ),
    0,
    0
  );
  canvas.dataset.frame = String(picture.frame);
  canvas.hidden = false;
  return true;
}

export function mountVideoMediaPane(
  mount: HTMLElement,
  source: MediaSource,
  onError: (error: unknown) => void,
  skimHold: SkimHold,
  contextDismissal: Pick<VideoContextDismissal, "owns" | "hitTest">
) {
  const root = element("div", "relative flex h-full min-h-0 flex-col");
  root.dataset.role = "video-media-pane";
  const header = element("div", "flex h-8 shrink-0 items-center gap-1 px-3");
  const back = element(
    "button",
    "grid size-6 shrink-0 place-items-center rounded text-base leading-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
    "←"
  );
  back.type = "button";
  back.setAttribute("aria-label", "Go to parent folder");
  back.hidden = true;
  const heading = element("h2", "truncate text-xs font-medium", "Media");
  header.append(back, heading);
  const list = element(
    "div",
    "min-h-0 flex-1 space-y-3 overflow-auto px-2 pb-3"
  );
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Project media");
  list.setAttribute("aria-multiselectable", "true");
  // Match the workbench SVG canvas's marquee stroke and 15% fill.
  const band = element(
    "div",
    "pointer-events-none absolute z-20 border-[0.5px] border-[#2563eb] bg-[#2563eb]/15"
  );
  band.hidden = true;
  band.setAttribute("aria-hidden", "true");
  root.append(header, list, band);
  mount.append(root);

  const abort = new AbortController();
  const { signal } = abort;
  let tileLifetime = new AbortController();
  const tiles = new Map<HTMLElement, Tile>();
  const visible = new Set<Tile>();
  const skimCanvas = element(
    "canvas",
    "pointer-events-none absolute inset-0 h-full w-full bg-muted object-contain"
  );
  skimCanvas.dataset.role = "video-media-skim";
  skimCanvas.setAttribute("aria-hidden", "true");
  const skimmer = element("span", "video-media-skimmer");
  skimmer.dataset.role = "video-media-skimmer";
  skimmer.setAttribute("aria-hidden", "true");

  const skim = new MediaSkim<Tile>();
  let skimPointer: [number, number] | undefined;
  let shownFrame: number | undefined;
  let drag: CardDrag | undefined;
  const browser = new MediaBrowser();
  const { selection } = browser;
  let marquee: Marquee | undefined;
  let marqueeFrame = 0;
  let busy = false;
  let refreshPending = false;
  let invalidatePosters = false;
  let reading = false;
  let listVersion = 0;

  function cardFor(target: Element | null) {
    const card = target?.closest<HTMLButtonElement>("button[role=option]");
    if (card && list.contains(card)) return card;
  }

  function options() {
    return Array.from(
      list.querySelectorAll<HTMLButtonElement>("[role=option]")
    );
  }

  function select(button: HTMLButtonElement, modifiers?: SelectionModifiers) {
    browser.select(cardSource(button), modifiers);
    showSelection(options(), button);
  }

  function cardSource(button: HTMLButtonElement) {
    return button.dataset.source!;
  }

  function showSelection(buttons = options(), preferred?: HTMLButtonElement) {
    const selected = selection.paths;
    const tabStop =
      preferred ??
      buttons.find((button) => selected.has(cardSource(button))) ??
      buttons[0];
    for (const button of buttons) {
      const active = String(selected.has(cardSource(button)));
      if (button.getAttribute("aria-selected") !== active)
        button.setAttribute("aria-selected", active);
      const tabIndex = button === tabStop ? 0 : -1;
      if (button.tabIndex !== tabIndex) button.tabIndex = tabIndex;
    }
  }

  function clearSelection() {
    if (selection.clear()) showSelection();
    cardFor(document.activeElement)?.blur();
  }

  function openDirectory(path: string) {
    if (!drag && !marquee && browser.enter(path)) render({});
  }

  back.addEventListener(
    "click",
    () => {
      if (drag || marquee) return;
      const focusSource = browser.up();
      if (focusSource) render({ focusSource });
    },
    { signal }
  );

  function showTime(tile: Tile, picture?: MediaPicture) {
    const frames = picture?.frames ?? tile.item.frames;
    if (frames === undefined || tile.item.kind === "image") {
      tile.time.hidden = true;
      return;
    }
    const duration = formatElapsedTime(frames, source.fps);
    tile.time.textContent = picture
      ? `${formatElapsedTime(picture.frame, source.fps)} / ${duration}`
      : duration;
    tile.time.hidden = false;
  }

  function clearSkim() {
    if (!skim.tile) return;
    showTime(skim.tile);
    skim.clear();
    skimPointer = undefined;
    const shown = shownFrame !== undefined;
    shownFrame = undefined;
    skimCanvas.remove();
    skimmer.remove();
    if (shown) source.show?.(null, null);
  }

  const overSkimTile = () => {
    if (!skim.tile || !skimPointer) return false;
    const [x, y] = skimPointer;
    return [skim.tile.button, list].every((element) => {
      const rect = element.getBoundingClientRect();
      return (
        x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
      );
    });
  };
  signal.addEventListener(
    "abort",
    skimHold.subscribe(() => {
      if (skimHold.held) return;
      if (overSkimTile()) void requestPicture();
      else clearSkim();
    }),
    { once: true }
  );
  const rememberSkimPointer = (event: PointerEvent) => {
    if (event.pointerType !== "touch")
      skimPointer = [event.clientX, event.clientY];
  };
  for (const type of ["pointerdown", "pointermove"] as const) {
    window.addEventListener(
      type,
      (event) => {
        if (skimHold.held && skim.tile) rememberSkimPointer(event);
      },
      { capture: true, signal }
    );
  }

  // Share one native picture request between visible posters and hover.
  async function requestPicture() {
    if (busy || signal.aborted || !source.picture || drag) return;
    const hover = skim.next(skimHold.held);
    const tile =
      hover?.tile ??
      [...visible].find((item) => item.button.dataset.picture === "queued");
    if (!tile) return;
    busy = true;
    if (!hover) tile.button.dataset.picture = "loading";
    try {
      const picture = await source.picture(
        tile.item,
        hover?.frame ?? 0,
        hover ? (source.pictureWidth ?? 320) : 320
      );
      if (signal.aborted || tiles.get(tile.button) !== tile) return;
      if (hover) {
        if (
          !hover.settle(skimHold.held) ||
          !picture ||
          !draw(skimCanvas, picture)
        )
          return;
        tile.poster.append(skimCanvas);
        shownFrame = picture.frame;
        showTime(tile, picture);
        source.show?.(tile.item, picture);
      } else if (picture && draw(tile.thumbnail, picture)) {
        tile.button.dataset.picture = "shown";
        tile.frames = picture.frames;
      } else {
        tile.button.dataset.picture = "none";
      }
    } catch (error) {
      if (signal.aborted || tiles.get(tile.button) !== tile) return;
      if (!hover) tile.button.dataset.picture = "none";
      else if (
        hover.settle(skimHold.held) &&
        !/stale revision/i.test(String(error))
      )
        onError(error);
    } finally {
      busy = false;
      void requestPicture();
    }
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const button = entry.target;
        if (!(button instanceof HTMLElement)) continue;
        const tile = tiles.get(button);
        if (!tile) continue;
        if (entry.isIntersecting) visible.add(tile);
        else visible.delete(tile);
      }
      void requestPicture();
    },
    { root: list }
  );

  function hoverTile(tile: Tile, event: PointerEvent) {
    if (
      skimHold.held ||
      drag ||
      marquee ||
      event.pointerType === "touch" ||
      event.buttons
    )
      return;
    aimSkim(tile, [event.clientX, event.clientY], false);
  }

  function sampleAt(tile: Tile | undefined, x: number) {
    if (!source.picture || !tile?.frames) return;
    const { left, width } = tile.poster.getBoundingClientRect();
    return MediaSkim.sample(tile.frames, width, x - left);
  }

  function aimSkim(
    tile: Tile | undefined,
    at: [number, number],
    explicit: boolean
  ) {
    const sample = sampleAt(tile, at[0]);
    if (skim.tile !== tile || (explicit && !sample)) clearSkim();
    if (!tile || !sample) return;
    if (!skim.tile) tile.poster.append(skimmer);
    skim.aim(tile, sample.frame, explicit);
    skimPointer = at;
    skimmer.style.left = `${sample.offset}px`;
    void requestPicture();
  }

  function makeTile({ item, label, browsable }: MediaAsset) {
    const { signal } = tileLifetime;
    const isSound = item.kind === "sound";
    const button = element(
      "button",
      `${cardButton} cursor-grab touch-none active:cursor-grabbing`
    );
    button.type = "button";
    button.setAttribute("role", "option");
    button.dataset.role = "video-media-item";
    button.dataset.source = item.source;
    button.dataset.kind = item.kind;
    button.dataset.picture = source.picture && !isSound ? "queued" : "none";
    const frame = element(
      "div",
      `${cardPoster} overflow-hidden text-[10px] text-muted-foreground ` +
        (isSound
          ? "bg-teal-500/25 bg-[repeating-linear-gradient(90deg,transparent_0_3px,color-mix(in_oklab,var(--color-teal-500)_55%,transparent)_3px_4px)] bg-size-[100%_46%] bg-center bg-no-repeat"
          : "bg-muted")
    );
    const thumbnail = element(
      "canvas",
      "pointer-events-none absolute inset-0 h-full w-full object-contain"
    );
    thumbnail.dataset.role = "video-media-thumbnail";
    thumbnail.hidden = true;
    thumbnail.setAttribute("aria-hidden", "true");
    if (isSound) button.append(element("span", "sr-only", "Audio"));
    const time = element(
      "span",
      "pointer-events-none absolute right-0.5 bottom-0.5 z-10 rounded bg-background/90 px-1 text-right tabular-nums"
    );
    time.dataset.role = "video-media-time";
    frame.append(thumbnail, time);
    if (item.kind === "composition" || /\.nothing$/i.test(item.source)) {
      const stripe = element(
        "span",
        "pointer-events-none absolute inset-x-0 top-0 z-1 h-[7px] bg-[repeating-linear-gradient(135deg,var(--color-zinc-800)_0_7px,var(--color-zinc-300)_7px_14px)]"
      );
      stripe.setAttribute("aria-hidden", "true");
      frame.append(stripe);
      button.append(element("span", "sr-only", "Composition"));
    }
    const caption = element("span", "flex items-center gap-1.5 pt-1");
    caption.append(element("span", cardLabel, label));
    if (browsable) {
      caption.append(folderGlyph("h-2.5 w-3"));
      button.setAttribute("aria-description", "Press Enter to browse files");
      button.addEventListener(
        "dblclick",
        (event) => {
          if (!event.shiftKey && !event.metaKey) openDirectory(item.source);
        },
        { signal }
      );
    }
    button.append(frame, caption);
    const details = [item.size?.join(" × "), item.sound ? "Sound" : undefined]
      .filter(Boolean)
      .join(" · ");
    if (details)
      button.append(
        element(
          "span",
          "block truncate px-0.5 text-[10px] text-muted-foreground",
          details
        )
      );
    const tile: Tile = {
      item,
      button,
      poster: frame,
      thumbnail,
      time,
      frames: item.frames,
    };
    showTime(tile);
    tiles.set(button, tile);
    if (button.dataset.picture === "queued") observer.observe(button);
    const seekUnderPointer = (event: PointerEvent) => hoverTile(tile, event);
    button.addEventListener("pointerenter", seekUnderPointer, { signal });
    button.addEventListener("pointermove", seekUnderPointer, { signal });
    button.addEventListener(
      "pointerleave",
      (event) => {
        if (skim.tile !== tile) return;
        if (skimHold.held) rememberSkimPointer(event);
        else clearSkim();
      },
      { signal }
    );
    button.addEventListener(
      "click",
      (event) => {
        // Keyboard and assistive technologies activate a button without a pointer.
        if (event.detail !== 0) return;
        if (browsable) openDirectory(item.source);
        else select(button);
      },
      { signal }
    );
    return button;
  }

  function makeFolder({ source: path, name, count }: MediaFolder) {
    const { signal } = tileLifetime;
    const button = element("button", `${cardButton} cursor-default`);
    button.type = "button";
    button.setAttribute("role", "option");
    button.setAttribute(
      "aria-label",
      `${name}, folder, ${count} ${count === 1 ? "item" : "items"}`
    );
    button.dataset.role = "video-media-folder";
    button.dataset.source = path;
    const poster = element(
      "span",
      `${cardPoster} bg-muted group-aria-selected/media-card:bg-foreground/10`
    );
    const badge = element(
      "span",
      "absolute top-1 left-1 rounded bg-background/90 px-1 text-[10px] tabular-nums",
      String(count)
    );
    poster.setAttribute("aria-hidden", "true");
    poster.append(folderGlyph("h-7 w-9"), badge);
    const caption = element("span", "flex pt-1");
    caption.append(element("span", cardLabel, name));
    button.append(poster, caption);
    button.addEventListener(
      "keydown",
      (event) => {
        if (event.key === " ") event.preventDefault();
      },
      { signal }
    );
    button.addEventListener(
      "click",
      (event) => {
        // Enter and assistive activation use a click without a click count.
        if (event.detail === 0) openDirectory(path);
      },
      { signal }
    );
    button.addEventListener(
      "dblclick",
      (event) => {
        if (!event.shiftKey && !event.metaKey) openDirectory(path);
      },
      { signal }
    );
    return button;
  }

  function render(navigation?: { focusSource?: string }) {
    const active = document.activeElement;
    const activeSource = cardFor(active)?.dataset.source;
    const { path, name, folders, groups } = browser.view;
    back.hidden = !path;
    heading.textContent = name || "Media";
    list.setAttribute("aria-label", path || "Project media");
    clearSkim();
    tileLifetime.abort();
    tileLifetime = new AbortController();
    visible.clear();
    tiles.clear();
    observer.disconnect();
    list.replaceChildren();
    if (folders.length) {
      const grid = element("div", cardGrid);
      grid.setAttribute("role", "group");
      grid.setAttribute("aria-label", "Folders");
      for (const folder of folders) grid.append(makeFolder(folder));
      list.append(grid);
    }
    for (const group of groups) {
      const section = element("div", "space-y-1");
      section.setAttribute("role", "group");
      section.setAttribute("aria-label", group.label);
      const title = element(
        "div",
        "px-0.5 text-[11px] text-muted-foreground",
        group.label
      );
      title.setAttribute("aria-hidden", "true");
      const grid = element("div", cardGrid);
      for (const asset of group.assets) grid.append(makeTile(asset));
      section.append(title, grid);
      list.append(section);
    }
    const buttons = options();
    if (!buttons.length) {
      list.append(
        element("p", "px-0.5 text-xs text-muted-foreground", "No project media")
      );
    }
    showSelection(
      buttons,
      navigation
        ? undefined
        : buttons.find((button) => cardSource(button) === activeSource)
    );
    if (navigation) list.scrollTop = 0;
    if (navigation || activeSource || (active === back && !path)) {
      const focusSource = navigation ? navigation.focusSource : activeSource;
      const target =
        buttons.find((button) => button.dataset.source === focusSource) ??
        buttons.find((button) => button.tabIndex === 0) ??
        (path ? back : undefined);
      target?.focus({ preventScroll: true });
      if (navigation && target !== back)
        target?.scrollIntoView({ block: "nearest" });
    }
  }

  async function loadList() {
    // Keep the cards for the duration of the current pointer gesture.
    if (signal.aborted || drag || marquee || reading || !refreshPending) return;
    const version = listVersion;
    refreshPending = false;
    reading = true;
    try {
      const nextItems = await source.list();
      if (signal.aborted || version !== listVersion) return;
      if (drag || marquee) refreshPending = true;
      else if (browser.update(nextItems, invalidatePosters)) {
        invalidatePosters = false;
        render();
      }
    } catch (error) {
      if (!signal.aborted && version === listVersion) onError(error);
    } finally {
      reading = false;
      void loadList();
    }
  }

  function refresh(invalidate = false) {
    listVersion++;
    refreshPending = true;
    invalidatePosters ||= invalidate;
    void loadList();
  }

  function dragTarget(preview: DragPreview, event: PointerEvent) {
    const { composer, references, placement } = preview;
    const hit = document.elementFromPoint(event.clientX, event.clientY);
    if (references.length && composer.update(hit)) {
      if (preview.hasPlacementPreview) source.dragEnd();
      preview.hasPlacementPreview = false;
      return "chat";
    }
    if (placement) {
      preview.hasPlacementPreview = true;
      if (source.dragOver(placement, event, event.altKey)) return placement;
    }
  }

  function endDrag(event?: PointerEvent) {
    const held = drag;
    if (!held || (event && event.pointerId !== held.pointerId)) return;
    drag = undefined;
    if (held.card.hasPointerCapture(held.pointerId))
      held.card.releasePointerCapture(held.pointerId);
    const { preview } = held;
    if (preview) {
      preview.chip.remove();
      const target = event && dragTarget(preview, event);
      if (target === "chat") preview.composer.drop(preview.references);
      else if (event && target)
        void source.drop(target, event, event.altKey).catch((error) => {
          if (!signal.aborted) onError(error);
        });
      preview.composer.clear();
      if (preview.hasPlacementPreview) source.dragEnd();
    } else if (event) {
      select(held.card, event);
      held.card.focus({ preventScroll: true });
    }
    void loadList();
    void requestPicture();
  }

  function updateMarquee() {
    const gesture = marquee;
    if (!gesture) return;
    const { start, end } = gesture;
    if (!gesture.moved) {
      gesture.moved = MediaSelection.passedMarqueeThreshold(start, end);
      if (!gesture.moved) return;
    }

    const listBounds = list.getBoundingClientRect();
    const viewport = {
      left: listBounds.left,
      top: listBounds.top,
      right: listBounds.left + list.clientWidth,
      bottom: listBounds.top + list.clientHeight,
    };
    const box = MediaSelection.marqueeBounds(
      start,
      end,
      viewport,
      list.scrollTop - gesture.initialScrollTop
    );
    const buttons = options();
    const hits: string[] = [];
    for (const button of buttons) {
      if (MediaSelection.marqueeIntersects(box, button.getBoundingClientRect()))
        hits.push(cardSource(button));
    }

    const origin = root.getBoundingClientRect();
    const visibleTop = Math.max(viewport.top, box.top);
    const width = Math.max(1, box.right - box.left);
    const height = Math.max(
      1,
      Math.min(viewport.bottom, box.bottom) - visibleTop
    );
    band.style.left = `${Math.min(box.left, viewport.right - width) - origin.left}px`;
    band.style.top = `${Math.min(visibleTop, viewport.bottom - height) - origin.top}px`;
    band.style.width = `${width}px`;
    band.style.height = `${height}px`;
    band.hidden = false;
    selection.updateMarquee(hits, gesture.modifiers);
    showSelection(buttons);
  }

  function scheduleMarquee() {
    if (!marquee || marqueeFrame) return;
    marqueeFrame = requestAnimationFrame(() => {
      marqueeFrame = 0;
      updateMarquee();
    });
  }

  function updateMarqueeModifiers(event: KeyboardEvent) {
    if (!marquee || (event.key !== "Shift" && event.key !== "Meta")) return;
    marquee.modifiers = event;
    scheduleMarquee();
  }

  function endMarquee(event?: PointerEvent) {
    const gesture = marquee;
    if (!gesture || (event && event.pointerId !== gesture.pointerId)) return;
    cancelAnimationFrame(marqueeFrame);
    marqueeFrame = 0;
    if (event) {
      gesture.end = event;
      gesture.modifiers = event;
      updateMarquee();
    }
    marquee = undefined;
    band.hidden = true;
    if (list.hasPointerCapture(gesture.pointerId))
      list.releasePointerCapture(gesture.pointerId);
    selection.endMarquee(!!event && gesture.moved);
    if (!event) {
      showSelection();
    } else if (gesture.moved && selection.paths.size) {
      list
        .querySelector<HTMLButtonElement>('[role=option][tabindex="0"]')
        ?.focus({ preventScroll: true });
    } else if (gesture.moved || (!event.shiftKey && !event.metaKey)) {
      clearSelection();
    }
    void loadList();
  }

  list.addEventListener(
    "pointerdown",
    (event) => {
      if (
        drag ||
        marquee ||
        event.defaultPrevented ||
        !event.isPrimary ||
        event.button !== 0 ||
        event.ctrlKey ||
        !(event.target instanceof Element)
      )
        return;
      const card = cardFor(event.target);
      if (card) {
        clearSkim();
        card.setPointerCapture(event.pointerId);
        drag = {
          card,
          pointerId: event.pointerId,
          start: event,
        };
        return;
      }
      if (event.pointerType === "touch") return;
      const viewport = list.getBoundingClientRect();
      if (
        event.clientX >= viewport.left + list.clientWidth ||
        event.clientY >= viewport.top + list.clientHeight
      )
        return;
      event.preventDefault();
      clearSkim();
      selection.beginMarquee();
      marquee = {
        pointerId: event.pointerId,
        start: event,
        initialScrollTop: list.scrollTop,
        end: event,
        moved: false,
        modifiers: event,
      };
      list.setPointerCapture(event.pointerId);
    },
    { signal }
  );
  list.addEventListener("scroll", scheduleMarquee, { signal });
  list.addEventListener(
    "pointermove",
    (event) => {
      if (marquee?.pointerId === event.pointerId) {
        marquee.end = event;
        marquee.modifiers = event;
        scheduleMarquee();
        return;
      }
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (!drag.preview) {
        if (!MediaSelection.passedMarqueeThreshold(drag.start, event)) return;
        const payload = browser.drag(cardSource(drag.card));
        if (!payload) return;
        if (payload.selectionChanged) showSelection();
        const { references, label, placement } = payload;
        const chip = element(
          "div",
          "pointer-events-none fixed top-0 left-0 z-50 max-w-48 truncate rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md data-[allowed=true]:border-primary",
          label
        );
        chip.dataset.role = "video-media-drag";
        chip.setAttribute("aria-hidden", "true");
        document.body.append(chip);
        drag.preview = {
          chip,
          label,
          references,
          placement,
          composer: new ComposerReferenceDrop(),
          hasPlacementPreview: false,
        };
      }
      const { chip, label, references } = drag.preview;
      const target = dragTarget(drag.preview, event);
      chip.style.transform = `translate(${event.clientX + 12}px, ${event.clientY + 12}px)`;
      chip.dataset.allowed = String(target !== undefined);
      const title =
        target === "chat" && references.length > 1
          ? `${references.length} items`
          : label;
      if (chip.textContent !== title) chip.textContent = title;
    },
    { signal }
  );
  list.addEventListener(
    "pointerup",
    (event) => {
      endMarquee(event);
      endDrag(event);
    },
    { signal }
  );
  for (const type of ["pointercancel", "lostpointercapture"] as const) {
    list.addEventListener(
      type,
      (event) => {
        if (event.pointerId === marquee?.pointerId) endMarquee();
        if (event.pointerId === drag?.pointerId) endDrag();
      },
      { signal }
    );
  }
  list.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (drag || marquee) return;
      const buttons = options();
      const index = buttons.findIndex((button) => button === event.target);
      if (index < 0 || event.altKey || event.metaKey || event.ctrlKey) return;
      const destination =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? buttons.length - 1
            : event.key === "ArrowLeft" || event.key === "ArrowUp"
              ? Math.max(0, index - 1)
              : event.key === "ArrowRight" || event.key === "ArrowDown"
                ? Math.min(buttons.length - 1, index + 1)
                : undefined;
      if (destination === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      const button = buttons[destination];
      select(button, event);
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: "nearest" });
    },
    { signal }
  );
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (
        drag ||
        marquee ||
        !event.isPrimary ||
        event.button !== 0 ||
        event.ctrlKey
      )
        return;
      // The backdrop gets the whole click, but selection follows its hit.
      const target = contextDismissal.owns(event.target)
        ? (contextDismissal.hitTest([event.clientX, event.clientY]) ??
          event.target)
        : event.target;
      if (
        !(target instanceof Element) ||
        cardFor(target) ||
        (list.contains(target) && event.pointerType !== "touch") ||
        target.closest('[data-role="video-media-actions"]')
      )
        return;
      clearSelection();
    },
    { capture: true, signal }
  );
  window.addEventListener(
    "keydown",
    (event) => {
      updateMarqueeModifiers(event);
      if (event.key !== "Escape" || (!drag?.preview && !marquee)) return;
      event.preventDefault();
      event.stopPropagation();
      endMarquee();
      endDrag();
    },
    { capture: true, signal }
  );
  window.addEventListener("keyup", updateMarqueeModifiers, {
    capture: true,
    signal,
  });
  window.addEventListener(
    "blur",
    () => {
      endMarquee();
      endDrag();
      clearSkim();
    },
    { signal }
  );
  window.addEventListener("focus", () => refresh(), { signal });
  const unsubscribe = source.onChange(() => refresh(true));
  refresh();

  function visibleSkim() {
    // Capture the skim frame that has actually reached the tile.
    if (skim.tile && shownFrame !== undefined)
      return { source: skim.tile.item.source, frame: shownFrame };
  }

  return {
    clearSkim,
    skimAt(target: Element, at: [number, number]) {
      if (drag || marquee || signal.aborted || !mount.contains(target)) return;
      const card = cardFor(target);
      aimSkim(card && tiles.get(card), at, true);
    },
    contextFor(
      target: Element,
      at?: [number, number]
    ): MediaContext | undefined {
      if (drag || marquee || signal.aborted || !mount.contains(target)) return;
      const card = cardFor(target);
      if (
        !card &&
        target.closest("button, input, select, textarea, [contenteditable]")
      )
        return;
      const tile = card && tiles.get(card);
      const sample = at && sampleAt(tile, at[0]);
      const context = browser.context(
        card && cardSource(card),
        at
          ? tile && sample && { source: tile.item.source, frame: sample.frame }
          : visibleSkim()
      );
      if (!context) return;
      if (context.selectionChanged) showSelection();
      return { card, targets: context.targets };
    },
    dispose() {
      if (signal.aborted) return;
      abort.abort();
      endMarquee();
      endDrag();
      tileLifetime.abort();
      clearSkim();
      unsubscribe();
      observer.disconnect();
      tiles.clear();
      visible.clear();
      root.remove();
    },
  };
}
