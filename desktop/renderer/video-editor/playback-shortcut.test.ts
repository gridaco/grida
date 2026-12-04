import { expect, it, vi } from "vitest";
import { bindVideoPlaybackShortcut } from "./playback-shortcut.mjs";

function setup() {
  const view = new EventTarget();
  const lifetime = new AbortController();
  const canToggle = vi.fn<() => boolean>(() => true);
  const toggle = vi.fn<() => void>();
  bindVideoPlaybackShortcut(view, {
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
  return { view, lifetime, key, toggle, canToggle, control };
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
