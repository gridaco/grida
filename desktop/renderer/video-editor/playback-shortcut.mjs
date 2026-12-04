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
  "select, [role='combobox'][aria-expanded='true'], [role='menu'], [role='listbox'], " +
  "[role='dialog'], [role='alertdialog'], dialog[open], [data-slot='popover-content'][data-state='open']";

function usesSpace(view, event) {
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

export function bindVideoPlaybackShortcut(view, { canToggle, toggle, signal }) {
  let spaceHeld = false;
  const consume = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const options = { capture: true, signal };

  view.addEventListener(
    "keydown",
    (event) => {
      if (event.code !== "Space") return;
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
      )
        return;

      spaceHeld = true;
      consume(event);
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
