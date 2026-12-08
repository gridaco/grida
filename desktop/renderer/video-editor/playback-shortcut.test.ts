import { expect, it, vi } from "vitest";
import { bindVideoPlaybackShortcut } from "./playback-shortcut";

function setup() {
  class Control {
    attributes = new Map<string, string>();
    matches() {
      return false;
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
  }
  class TextField extends Control {
    type = "text";
    readOnly = false;
  }
  const clicked = new Control();
  const other = new Control();
  const input = new TextField();
  const view = Object.assign(new EventTarget(), {
    document: { activeElement: clicked, body: {} },
    HTMLElement: Control,
    HTMLInputElement: TextField,
    HTMLTextAreaElement: class extends Control {},
  });
  const lifetime = new AbortController();
  const canToggle = vi.fn<() => boolean>(() => true);
  const toggle = vi.fn<() => void>();
  bindVideoPlaybackShortcut(view as unknown as Window & typeof globalThis, {
    canToggle,
    toggle,
    signal: lifetime.signal,
  });
  const control = vi.fn<(event: Event) => void>();
  view.addEventListener("keydown", control);
  view.addEventListener("keyup", control);
  const key = (type: string, modifiers: KeyboardEventInit = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      code: "Space",
      composedPath: () => [],
      ...modifiers,
    });
    view.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const click = (detail: number, target = clicked) => {
    const previous = view.document.activeElement;
    if (previous !== target) {
      const blur = new Event("focusout");
      Object.defineProperty(blur, "target", { value: previous });
      view.dispatchEvent(blur);
    }
    view.document.activeElement = target;
    return view.dispatchEvent(
      Object.assign(new Event("click"), {
        detail,
        composedPath: () => [target],
      })
    );
  };
  return {
    view,
    lifetime,
    key,
    toggle,
    canToggle,
    control,
    click,
    attributes: clicked.attributes,
    other,
    input,
  };
}

it("claims Space down and up and toggles playback only once while held", () => {
  const { key, control, toggle } = setup();
  expect(key("keydown")).toBe(true);
  expect(key("keydown", { repeat: true })).toBe(true);
  expect(key("keyup", { shiftKey: true })).toBe(true);
  expect(toggle).toHaveBeenCalledOnce();
  expect(control).not.toHaveBeenCalled();

  expect(key("keydown")).toBe(true);
  expect(toggle).toHaveBeenCalledTimes(2);
});

it("passes through modified Space, IME input, and periods when playback is unavailable", () => {
  const { key, canToggle, toggle, control } = setup();
  expect(key("keydown", { ctrlKey: true })).toBe(false);
  expect(key("keydown", { isComposing: true })).toBe(false);
  canToggle.mockReturnValue(false);
  expect(key("keydown")).toBe(false);
  canToggle.mockReturnValue(true);
  expect(key("keydown", { repeat: true })).toBe(false);
  expect(key("keyup")).toBe(false);
  expect(control).toHaveBeenCalledTimes(5);
  expect(toggle).not.toHaveBeenCalled();
});

it("resets the held key on blur and removes its listeners when disposed", () => {
  const { view, lifetime, key, toggle } = setup();
  expect(key("keydown")).toBe(true);
  view.dispatchEvent(new Event("blur"));
  expect(key("keyup")).toBe(false);
  expect(key("keydown")).toBe(true);
  lifetime.abort();
  expect(key("keyup")).toBe(false);
  expect(key("keydown")).toBe(false);
  expect(toggle).toHaveBeenCalledTimes(2);
});

it("hides the ring only after a claimed Space on a mouse-clicked control", () => {
  const { click, key, attributes, lifetime } = setup();
  const marker = "data-hide-playback-focus-ring";
  click(0);
  expect(key("keydown")).toBe(true);
  expect(attributes.has(marker)).toBe(false);
  key("keyup");
  expect(key("keydown", { code: "Tab" })).toBe(false);

  click(1);
  expect(key("keydown", { shiftKey: true })).toBe(false);
  expect(attributes.has(marker)).toBe(false);
  click(1);
  expect(key("keydown")).toBe(true);
  expect(attributes.has(marker)).toBe(true);
  expect(key("keyup")).toBe(true);
  expect(attributes.has(marker)).toBe(true);

  expect(key("keydown", { code: "Tab", shiftKey: true })).toBe(false);
  expect(attributes.has(marker)).toBe(false);
  expect(key("keydown")).toBe(true);
  expect(attributes.has(marker)).toBe(false);
  key("keyup");

  click(1);
  expect(key("keydown")).toBe(true);
  lifetime.abort();
  expect(attributes.has(marker)).toBe(false);
});

it("keeps a prior playback Space from outlining another mouse-clicked control", () => {
  const { click, key, attributes, other, input } = setup();
  const marker = "data-hide-playback-focus-ring";
  click(1);
  key("keydown");
  key("keyup");
  expect(attributes.has(marker)).toBe(true);

  click(1, other);
  expect(attributes.has(marker)).toBe(false);
  expect(other.attributes.has(marker)).toBe(true);
  click(1, input);
  expect(other.attributes.has(marker)).toBe(false);
  expect(input.attributes.has(marker)).toBe(false);

  click(1, other);
  expect(key("keydown", { code: "Tab" })).toBe(false);
  expect(other.attributes.has(marker)).toBe(false);
  click(1);
  expect(attributes.has(marker)).toBe(false);
});
