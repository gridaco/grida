import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GalleryFilms } from "./gallery-films";

type Entry = { target: unknown; isIntersecting: boolean };

let see: (entries: Entry[]) => void;
let calm: { matches: boolean; change: () => void };

function film() {
  return {
    play: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    pause: vi.fn<() => void>(),
  };
}

function gallery(...films: ReturnType<typeof film>[]) {
  return new GalleryFilms(films as unknown as HTMLVideoElement[]);
}

beforeEach(() => {
  calm = { matches: false, change: () => {} };
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return calm.matches;
    },
    addEventListener: (_: string, change: () => void) => {
      calm.change = change;
    },
    removeEventListener: () => {},
  }));
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: Entry[]) => void) {
        see = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("GalleryFilms", () => {
  it("leaves a film alone until it is near, and pauses it once it is gone", () => {
    const [near, far] = [film(), film()];
    gallery(near, far);
    expect(near.play).not.toHaveBeenCalled();

    see([{ target: near, isIntersecting: true }]);
    expect(near.play).toHaveBeenCalledOnce();
    expect(far.play).not.toHaveBeenCalled();

    near.pause.mockClear();
    see([{ target: near, isIntersecting: false }]);
    expect(near.pause).toHaveBeenCalledOnce();
  });

  it("keeps the still for less motion, also when that is asked for later", () => {
    calm.matches = true;
    const near = film();
    gallery(near);
    see([{ target: near, isIntersecting: true }]);
    expect(near.play).not.toHaveBeenCalled();

    calm.matches = false;
    calm.change();
    expect(near.play).toHaveBeenCalledOnce();

    near.pause.mockClear();
    calm.matches = true;
    calm.change();
    expect(near.pause).toHaveBeenCalledOnce();
  });

  it("does not fail when the browser refuses to play", async () => {
    const near = film();
    near.play.mockRejectedValue(new Error("NotAllowedError"));
    gallery(near);
    see([{ target: near, isIntersecting: true }]);
    await Promise.resolve();
    expect(near.play).toHaveBeenCalledOnce();
  });
});
