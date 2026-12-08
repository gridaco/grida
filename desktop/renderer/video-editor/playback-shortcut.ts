import { bindPlaybackFocusRing } from "./playback-focus-ring";

type PlaybackWindow = Window & typeof globalThis;

type PlaybackShortcutOptions = {
  canToggle(): boolean;
  toggle(): void;
  signal: AbortSignal;
};

const textInputTypes = new Set([
  "text",
  "search",
  "number",
  "email",
  "url",
  "tel",
  "password",
]);

const keyboardSurfaces =
  "select, [role='combobox'][aria-expanded='true'], [role='menu'], [role='listbox'][data-state='open'], " +
  "[role='dialog'], [role='alertdialog'], dialog[open], [aria-haspopup='dialog'], [data-slot='popover-content'][data-state='open']";

function usesSpace(view: PlaybackWindow, event: Event) {
  const elements = event
    .composedPath()
    .filter((node) => node instanceof view.HTMLElement);
  const [target] = elements;
  if (!target) return false;
  return (
    target.isContentEditable ||
    target.matches("[role='textbox']") ||
    (target instanceof view.HTMLTextAreaElement && !target.readOnly) ||
    (target instanceof view.HTMLInputElement &&
      !target.readOnly &&
      textInputTypes.has(target.type)) ||
    elements.some((node) => node.matches(keyboardSurfaces))
  );
}

export function bindVideoPlaybackShortcut(
  view: PlaybackWindow,
  { canToggle, toggle, signal }: PlaybackShortcutOptions
) {
  const focusRing = bindPlaybackFocusRing(view, signal, (event) =>
    usesSpace(view, event)
  );
  let spaceHeld = false;
  const consume = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const options = { capture: true, signal };

  view.addEventListener(
    "keydown",
    (event) => {
      if (event.code !== "Space") {
        focusRing.clear();
        return;
      }
      if (spaceHeld) {
        consume(event);
        return;
      }
      if (
        event.repeat ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        !canToggle() ||
        usesSpace(view, event)
      ) {
        focusRing.clear();
        return;
      }

      spaceHeld = true;
      consume(event);
      focusRing.hide();
      toggle();
    },
    options
  );
  view.addEventListener(
    "keyup",
    (event) => {
      if (event.code !== "Space" || !spaceHeld) return;
      spaceHeld = false;
      consume(event);
    },
    options
  );
  view.addEventListener(
    "blur",
    () => {
      spaceHeld = false;
    },
    { signal }
  );
}
