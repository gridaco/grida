import { formatElapsedTime } from "@nothing-sdk/n4-editor/timeline";

type Kind = "artwork" | "composition" | "movie" | "image" | "sound";

type Item = {
  source: string;
  name: string;
  kind: Kind;
  frames?: number;
  size?: readonly [number, number];
  sound: boolean;
};

type Picture = {
  frame: number;
  frames: number;
  width: number;
  height: number;
  rgba: Uint8Array;
};

type Point = { clientX: number; clientY: number };

type MediaSource = {
  readonly fps: readonly [number, number];
  readonly pictureWidth?: number;
  list(): Promise<readonly Item[]>;
  onChange(listener: () => void): () => void;
  picture?(item: Item, frame: number, width: number): Promise<Picture | null>;
  show?(item: Item | null, picture: Picture | null): void;
  dragOver(item: Item, point: Point, alternate: boolean): boolean;
  drop(item: Item, point: Point, alternate: boolean): Promise<void>;
  dragEnd(): void;
};

type Tile = {
  item: Item;
  button: HTMLButtonElement;
  poster: HTMLElement;
  thumbnail: HTMLCanvasElement;
  time: HTMLElement;
  frames?: number;
};

const groups: readonly { label: string; kind: Kind }[] = [
  { label: "Artwork", kind: "artwork" },
  { label: "Compositions", kind: "composition" },
  { label: "Movies", kind: "movie" },
  { label: "Images", kind: "image" },
  { label: "Sounds", kind: "sound" },
];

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

function draw(canvas: HTMLCanvasElement, picture: Picture) {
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
  onError: (error: unknown) => void
) {
  const root = element("div", "flex h-full min-h-0 flex-col");
  root.dataset.role = "video-media-pane";
  const heading = element(
    "h2",
    "shrink-0 px-3 py-2 text-xs font-medium",
    "Media"
  );
  const list = element(
    "div",
    "min-h-0 flex-1 space-y-3 overflow-auto px-2 pb-3"
  );
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Project media");
  root.append(heading, list);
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

  let skim: { tile: Tile; frame: number; requestedFrame?: number } | undefined;
  let shownFrame: number | undefined;
  let drag:
    | {
        tile: Tile;
        pointerId: number;
        start: Point;
        chip?: HTMLElement;
        allowed: boolean;
      }
    | undefined;
  let selected: string | undefined;
  let busy = false;
  let signature: string | undefined;
  let refreshPending = false;
  let invalidatePosters = false;
  let reading = false;
  let listVersion = 0;

  function showSelection() {
    const first = tiles.values().next().value;
    for (const tile of tiles.values()) {
      tile.button.tabIndex =
        tile.item.source === selected || (!selected && tile === first) ? 0 : -1;
      tile.button.setAttribute(
        "aria-selected",
        String(tile.item.source === selected)
      );
    }
  }

  function select(tile: Tile) {
    selected = tile.item.source;
    showSelection();
    tile.button.focus({ preventScroll: true });
  }

  function showTime(tile: Tile, picture?: Picture) {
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
    if (!skim) return;
    showTime(skim.tile);
    skim = undefined;
    const shown = shownFrame !== undefined;
    shownFrame = undefined;
    skimCanvas.remove();
    skimmer.remove();
    if (shown) source.show?.(null, null);
  }

  // Share one native picture request between visible posters and hover.
  async function requestPicture() {
    if (busy || signal.aborted || !source.picture || drag) return;
    const hover = skim && skim.requestedFrame !== skim.frame ? skim : undefined;
    const tile =
      hover?.tile ??
      [...visible].find((item) => item.button.dataset.picture === "queued");
    if (!tile) return;
    busy = true;
    const frame = hover?.frame ?? 0;
    if (hover) hover.requestedFrame = frame;
    else tile.button.dataset.picture = "loading";
    try {
      const picture = await source.picture(
        tile.item,
        frame,
        hover ? (source.pictureWidth ?? 320) : 320
      );
      if (signal.aborted || tiles.get(tile.button) !== tile) return;
      if (hover) {
        // Keep drawing during pointer movement in this tile. Leaving it
        // invalidates the request, even if the pointer later returns.
        if (skim !== hover || !picture || !draw(skimCanvas, picture)) return;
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
      else if (skim === hover && !/stale revision/i.test(String(error)))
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
      drag ||
      event.pointerType === "touch" ||
      event.buttons ||
      !source.picture
    )
      return;
    if (skim && skim.tile !== tile) clearSkim();
    if (!tile.frames || tile.frames <= 1) return;
    const bounds = tile.poster.getBoundingClientRect();
    if (bounds.width < 1) return;
    const offset = Math.max(
      0,
      Math.min(bounds.width, event.clientX - bounds.left)
    );
    const frame = Math.min(
      tile.frames - 1,
      Math.floor((offset * tile.frames) / bounds.width)
    );
    skimmer.style.left = `${Math.min(offset, bounds.width - 1)}px`;
    if (!skim) {
      skim = { tile, frame };
      tile.poster.append(skimmer);
    } else {
      skim.frame = frame;
    }
    void requestPicture();
  }

  function makeTile(item: Item) {
    const { signal } = tileLifetime;
    const button = element(
      "button",
      "min-w-0 cursor-grab touch-none rounded-md p-0.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing aria-selected:bg-muted aria-selected:ring-1 aria-selected:ring-primary"
    );
    button.type = "button";
    button.setAttribute("role", "option");
    button.title = item.source;
    button.dataset.role = "video-media-item";
    button.dataset.source = item.source;
    button.dataset.kind = item.kind;
    button.dataset.picture =
      source.picture && item.kind !== "sound" ? "queued" : "none";
    const frame = element(
      "div",
      "relative grid aspect-video place-items-center overflow-hidden rounded bg-muted text-[10px] text-muted-foreground"
    );
    const thumbnail = element(
      "canvas",
      "pointer-events-none absolute inset-0 h-full w-full object-contain"
    );
    thumbnail.dataset.role = "video-media-thumbnail";
    thumbnail.hidden = true;
    thumbnail.setAttribute("aria-hidden", "true");
    if (item.kind === "sound") frame.textContent = "Audio";
    const time = element(
      "span",
      "pointer-events-none absolute right-0.5 bottom-0.5 z-10 rounded bg-background/90 px-1 text-right tabular-nums"
    );
    time.dataset.role = "video-media-time";
    frame.append(thumbnail, time);
    button.append(
      frame,
      element("span", "block truncate px-0.5 pt-1 text-xs", item.name)
    );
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
    button.addEventListener(
      "pointerdown",
      (event) => {
        if (event.button !== 0 || !event.isPrimary || drag) return;
        event.preventDefault();
        clearSkim();
        button.setPointerCapture(event.pointerId);
        drag = {
          tile,
          pointerId: event.pointerId,
          start: { clientX: event.clientX, clientY: event.clientY },
          allowed: false,
        };
      },
      { signal }
    );
    const seekUnderPointer = (event: PointerEvent) => hoverTile(tile, event);
    button.addEventListener("pointerenter", seekUnderPointer, { signal });
    button.addEventListener("pointermove", seekUnderPointer, { signal });
    button.addEventListener(
      "pointerleave",
      () => {
        if (skim?.tile === tile) clearSkim();
      },
      { signal }
    );
    button.addEventListener(
      "click",
      (event) => {
        // Keyboard and assistive technologies activate a button without a pointer.
        if (event.detail === 0) select(tile);
      },
      { signal }
    );
    return button;
  }

  function render(items: readonly Item[]) {
    const next = JSON.stringify(items);
    if (next === signature && !invalidatePosters) return;
    signature = next;
    invalidatePosters = false;
    const focusedTile = tiles.get(document.activeElement as HTMLElement);
    clearSkim();
    tileLifetime.abort();
    tileLifetime = new AbortController();
    visible.clear();
    tiles.clear();
    observer.disconnect();
    list.replaceChildren();
    for (const group of groups) {
      const groupItems = items.filter((item) => item.kind === group.kind);
      if (!groupItems.length) continue;
      const section = element("div", "space-y-1");
      section.setAttribute("role", "group");
      section.setAttribute("aria-label", group.label);
      const title = element(
        "div",
        "px-0.5 text-[11px] text-muted-foreground",
        group.label
      );
      title.setAttribute("aria-hidden", "true");
      const grid = element(
        "div",
        "grid grid-cols-[repeat(auto-fill,minmax(min(100%,124px),1fr))] gap-1.5"
      );
      for (const item of groupItems) grid.append(makeTile(item));
      section.append(title, grid);
      list.append(section);
    }
    if (!items.length) {
      list.append(
        element("p", "px-0.5 text-xs text-muted-foreground", "No project media")
      );
    }
    if (!items.some((item) => item.source === selected)) selected = undefined;
    showSelection();
    if (focusedTile) {
      for (const { item, button } of tiles.values()) {
        if (item.source === focusedTile.item.source)
          button.focus({ preventScroll: true });
      }
    }
  }

  async function loadList() {
    // Replacing a captured button during a drag would end the gesture.
    if (signal.aborted || drag || reading || !refreshPending) return;
    const version = listVersion;
    refreshPending = false;
    reading = true;
    try {
      const items = await source.list();
      if (signal.aborted || version !== listVersion) return;
      if (drag) refreshPending = true;
      else render(items);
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

  function endDrag(event?: PointerEvent) {
    const held = drag;
    if (!held || (event && event.pointerId !== held.pointerId)) return;
    drag = undefined;
    held.chip?.remove();
    if (held.tile.button.hasPointerCapture(held.pointerId))
      held.tile.button.releasePointerCapture(held.pointerId);
    if (held.chip) {
      if (event && held.allowed)
        void source.drop(held.tile.item, event, event.altKey).catch((error) => {
          if (!signal.aborted) onError(error);
        });
      source.dragEnd();
    } else if (event) {
      select(held.tile);
    }
    void loadList();
    void requestPicture();
  }

  list.addEventListener(
    "pointermove",
    (event) => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (!drag.chip) {
        if (
          Math.hypot(
            event.clientX - drag.start.clientX,
            event.clientY - drag.start.clientY
          ) < 4
        )
          return;
        drag.chip = element(
          "div",
          "pointer-events-none fixed top-0 left-0 z-50 max-w-48 truncate rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md data-[allowed=true]:border-primary",
          drag.tile.item.name
        );
        drag.chip.dataset.role = "video-media-drag";
        drag.chip.setAttribute("aria-hidden", "true");
        document.body.append(drag.chip);
      }
      drag.chip.style.transform = `translate(${event.clientX + 12}px, ${event.clientY + 12}px)`;
      drag.allowed = source.dragOver(drag.tile.item, event, event.altKey);
      drag.chip.dataset.allowed = String(drag.allowed);
    },
    { signal }
  );
  list.addEventListener("pointerup", endDrag, { signal });
  for (const type of ["pointercancel", "lostpointercapture"] as const) {
    list.addEventListener(
      type,
      (event) => {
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
      const options = [...tiles.values()];
      const index = options.findIndex(({ button }) => button === event.target);
      if (index < 0 || event.altKey || event.metaKey || event.ctrlKey) return;
      const destination =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? options.length - 1
            : event.key === "ArrowLeft" || event.key === "ArrowUp"
              ? Math.max(0, index - 1)
              : event.key === "ArrowRight" || event.key === "ArrowDown"
                ? Math.min(options.length - 1, index + 1)
                : undefined;
      if (destination === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      select(options[destination]);
      options[destination].button.scrollIntoView({ block: "nearest" });
    },
    { signal }
  );
  window.addEventListener(
    "keydown",
    (event) => {
      if (!drag?.chip || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      endDrag();
    },
    { capture: true, signal }
  );
  window.addEventListener(
    "blur",
    () => {
      endDrag();
      clearSkim();
    },
    { signal }
  );
  window.addEventListener("focus", () => refresh(), { signal });
  const unsubscribe = source.onChange(() => refresh(true));
  refresh();

  return {
    itemAt([x, y]: [number, number]) {
      if (drag || signal.aborted) return;
      const target = document.elementFromPoint(x, y)?.closest("button");
      if (!(target instanceof HTMLButtonElement)) return;
      const tile = tiles.get(target);
      if (!tile) return;
      // Capture the skim frame that has actually reached the tile.
      const sourceFrame = skim?.tile === tile ? shownFrame : undefined;
      return { item: tile.item, sourceFrame };
    },
    dispose() {
      if (signal.aborted) return;
      abort.abort();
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
