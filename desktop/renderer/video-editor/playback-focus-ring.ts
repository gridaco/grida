const marker = "data-hide-playback-focus-ring";

export function bindPlaybackFocusRing(
  view: Window,
  signal: AbortSignal,
  usesOwnSpace: (event: MouseEvent) => boolean
) {
  let clickedControl: Element | undefined;
  let playbackSpaceUsed = false;
  const clearControl = () => {
    clickedControl?.removeAttribute(marker);
    clickedControl = undefined;
  };
  const clear = () => {
    playbackSpaceUsed = false;
    clearControl();
  };
  const options = { capture: true, signal };

  view.addEventListener(
    "click",
    (event) => {
      clearControl();
      const { activeElement, body } = view.document;
      if (
        event.detail > 0 &&
        activeElement &&
        activeElement !== body &&
        event.composedPath().includes(activeElement) &&
        !usesOwnSpace(event)
      ) {
        clickedControl = activeElement;
        if (playbackSpaceUsed) clickedControl.setAttribute(marker, "");
      }
    },
    options
  );
  view.addEventListener(
    "focusout",
    (event) => {
      if (event.target === clickedControl) clearControl();
    },
    options
  );
  view.addEventListener("blur", clear, { signal });
  signal.addEventListener("abort", clear, { once: true });

  return {
    hide() {
      playbackSpaceUsed = true;
      if (clickedControl && clickedControl === view.document.activeElement)
        clickedControl.setAttribute(marker, "");
    },
    clear,
  };
}
