import { afterEach, describe, expect, it, vi } from "vitest";
import { Approach } from "./approach";

class Observer {
  static last: Observer;
  watching = true;
  constructor(readonly notify: (entries: object[]) => void) {
    Observer.last = this;
  }
  observe() {}
  disconnect() {
    this.watching = false;
  }
}

afterEach(() => vi.unstubAllGlobals());

describe("Approach", () => {
  it("arrives once, and only when the section is near", () => {
    vi.stubGlobal("IntersectionObserver", Observer);
    const arrive = vi.fn<() => void>();
    new Approach({} as Element, arrive);
    Observer.last.notify([{ isIntersecting: false }]);
    expect(arrive).not.toHaveBeenCalled();
    Observer.last.notify([{ isIntersecting: true }]);
    expect(arrive).toHaveBeenCalledOnce();
    expect(Observer.last.watching).toBe(false);
  });

  it("starts a waiting film but does not restart one that plays", () => {
    const film = {
      readyState: 0,
      paused: true,
      preload: "none",
      load: vi.fn<() => void>(),
    };
    Approach.fetch(film as unknown as HTMLVideoElement);
    expect(film.preload).toBe("auto");
    expect(film.load).toHaveBeenCalledOnce();
    film.paused = false;
    Approach.fetch(film as unknown as HTMLVideoElement);
    expect(film.load).toHaveBeenCalledOnce();
  });
});
