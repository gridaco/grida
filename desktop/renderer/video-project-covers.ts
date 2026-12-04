import type {
  VideoCoverPicture,
  VideoCoverPoster,
  VideoProjectsBridge,
} from "../src/bridge/video-comment";

type Card = {
  id: string;
  canvas: HTMLCanvasElement;
  fallback: HTMLElement;
  visible: boolean;
  loading?: Promise<VideoCoverPoster | null>;
  poster?: VideoCoverPicture;
};

const hoverFps = 12;
const hoverInterval = 1000 / hoverFps;

function draw(canvas: HTMLCanvasElement, picture?: VideoCoverPicture) {
  if (!picture) {
    canvas.hidden = true;
    return false;
  }
  const context = canvas.getContext("2d");
  if (!context) return false;
  const { width, height, rgba } = picture;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const pixels = new Uint8ClampedArray(
    rgba.buffer,
    rgba.byteOffset,
    rgba.byteLength
  );
  context.putImageData(new ImageData(pixels, width, height), 0, 0);
  canvas.hidden = false;
  return true;
}

export function mountVideoProjectCovers(
  list: HTMLUListElement,
  bridge: VideoProjectsBridge
) {
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  const cards = new Map<Element, Card>();
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  let loading = false;
  let hover: { card: Card; animation: number; pending: boolean } | undefined;

  async function loadCover(card: Card) {
    try {
      const cover = await bridge.loadCover(card.id);
      if (signal.aborted) return null;
      if (cover && draw(card.canvas, cover.picture)) {
        card.poster = cover.picture;
        return cover;
      }
    } catch {
      // The Film icon is the fallback for a cover we cannot display.
    }
    if (!signal.aborted) {
      card.canvas.hidden = true;
      card.fallback.hidden = false;
    }
    return null;
  }

  function loadPoster(card: Card) {
    return (card.loading ??= loadCover(card));
  }

  async function loadVisiblePosters() {
    if (loading) return;
    loading = true;
    try {
      while (!signal.aborted && !hover) {
        const card = [...cards.values()].find(
          ({ visible, loading }) => visible && !loading
        );
        if (!card) return;
        await loadPoster(card);
      }
    } finally {
      loading = false;
    }
  }

  function stopHover() {
    if (!hover) return;
    const { card, animation, pending } = hover;
    hover = undefined;
    cancelAnimationFrame(animation);
    draw(card.canvas, card.poster);
    if (pending) void bridge.cancelCoverFrame(card.id).catch(() => {});
    queueMicrotask(() => void loadVisiblePosters());
  }

  async function startHover(card: Card) {
    if (reducedMotion.matches || hover?.card === card) return;
    stopHover();
    const current = { card, animation: 0, pending: false };
    hover = current;
    const cover = await loadPoster(card);
    if (hover !== current) return;
    if (!cover || cover.frameCount <= 1) {
      stopHover();
      return;
    }
    const { frameCount, frameRate } = cover;
    const [numerator, denominator] = frameRate;
    const fps = numerator / denominator;
    // Step through loops short enough to skip entirely at the hover cadence.
    const shortLoop = fps >= frameCount * hoverFps;
    const start = performance.now();
    let lastRequest = start;
    let lastFrame = 0;

    async function advance(now: number) {
      if (hover !== current) return;
      if (now - lastRequest >= hoverInterval) {
        const frame = shortLoop
          ? (lastFrame + 1) % frameCount
          : Math.floor(((now - start) * fps) / 1000) % frameCount;
        if (frame !== lastFrame) {
          lastRequest = now;
          lastFrame = frame;
          current.pending = true;
          try {
            const picture = await bridge.coverFrame(card.id, frame);
            current.pending = false;
            if (hover !== current) return;
            if (picture) draw(card.canvas, picture);
            else stopHover();
          } catch {
            current.pending = false;
            if (hover === current) stopHover();
          }
        }
      }
      if (hover === current) current.animation = requestAnimationFrame(advance);
    }

    current.animation = requestAnimationFrame(advance);
  }

  const visibility = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      const card = cards.get(target);
      if (card) card.visible = isIntersecting;
    }
    void loadVisiblePosters();
  });

  for (const canvas of list.querySelectorAll<HTMLCanvasElement>(
    "[data-video-cover]"
  )) {
    const button = canvas.closest("button");
    const id = canvas.dataset.videoCover;
    const fallback = canvas.parentElement?.querySelector<HTMLElement>(
      "[data-video-cover-fallback]"
    );
    if (!button || !id || !fallback) continue;
    fallback.hidden = true;
    const card: Card = { id, canvas, fallback, visible: false };
    cards.set(button, card);
    visibility.observe(button);
    button.addEventListener(
      "pointerenter",
      (event) => {
        if (
          !button.disabled &&
          (event.pointerType === "mouse" || event.pointerType === "pen")
        )
          void startHover(card);
      },
      { signal }
    );
    function leave() {
      if (hover?.card === card) stopHover();
    }
    button.addEventListener("pointerleave", leave, { signal });
    button.addEventListener("pointercancel", leave, { signal });
  }

  window.addEventListener("blur", stopHover, { signal });
  reducedMotion.addEventListener("change", stopHover, { signal });

  return () => {
    lifecycle.abort();
    visibility.disconnect();
    stopHover();
  };
}
