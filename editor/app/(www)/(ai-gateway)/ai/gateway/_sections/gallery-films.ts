/**
 * Plays the gallery's films only while they are on screen. They are marked
 * `preload="none"`, so whoever never scrolls that far downloads none of them,
 * and whoever asks for less motion keeps the still picture.
 */
export class GalleryFilms {
  /** Not ahead of time: the gallery starts right below the first screen. */
  static readonly MARGIN = "0px";
  private readonly observer: IntersectionObserver;
  private readonly calm = matchMedia("(prefers-reduced-motion: reduce)");
  private readonly near = new Set<HTMLVideoElement>();

  constructor(private readonly films: readonly HTMLVideoElement[]) {
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          const film = target as HTMLVideoElement;
          if (isIntersecting) this.near.add(film);
          else this.near.delete(film);
        }
        this.update();
      },
      { rootMargin: GalleryFilms.MARGIN }
    );
    for (const film of films) this.observer.observe(film);
    this.calm.addEventListener("change", this.update);
  }

  private update = () => {
    for (const film of this.films) {
      // A browser may refuse to play, in low power mode for one. The still stays.
      if (this.near.has(film) && !this.calm.matches)
        film.play().catch(() => {});
      else film.pause();
    }
  };

  dispose() {
    this.observer.disconnect();
    this.calm.removeEventListener("change", this.update);
    for (const film of this.films) film.pause();
  }
}
