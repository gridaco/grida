/**
 * Waits until a section is about to be reached, so that whoever never scrolls
 * that far does not pay for its files.
 */
export class Approach {
  /** Two screens ahead: enough time to arrive before the visitor does. */
  static readonly MARGIN = "200% 0%";
  private readonly observer: IntersectionObserver;

  constructor(root: Element, arrive: () => void) {
    this.observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        this.observer.disconnect();
        arrive();
      },
      { rootMargin: Approach.MARGIN }
    );
    this.observer.observe(root);
  }

  dispose() {
    this.observer.disconnect();
  }

  /** Starts a film that was marked `preload="none"`. */
  static fetch(film: HTMLVideoElement) {
    film.preload = "auto";
    // Changing the attribute alone is only a hint. Leave a film that has begun.
    if (film.readyState === 0 && film.paused) film.load();
  }
}
