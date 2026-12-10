import type { TimelineController } from "@nothing-sdk/n4-editor/timeline";
import { expect, it, vi } from "vitest";
import { TimelineNavigationHistory } from "./timeline-navigation";

function createNavigation() {
  let layout = { scopePath: "" } as ReturnType<TimelineController["layout"]>;
  const listeners = new Set<() => void>();
  const enter = vi.fn<(scope: string) => boolean>(() => true);
  const history = new TimelineNavigationHistory({
    enter,
    layout: () => layout,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  history.subscribe(() => {});
  return {
    enter,
    history,
    accept(scopePath: string) {
      layout = { ...layout, scopePath };
      listeners.forEach((listener) => listener());
    },
  };
}

it("moves through accepted scopes and clears forward history on a new visit", () => {
  const { accept, enter, history } = createNavigation();
  expect(history.getSnapshot()).toMatchObject({
    canGoBack: false,
    canGoForward: false,
  });
  accept("sequence");
  history.move(-1);
  expect(enter).toHaveBeenLastCalledWith("");
  expect(history.getSnapshot().layout.scopePath).toBe("sequence");
  accept("");
  expect(history.getSnapshot()).toMatchObject({
    canGoBack: false,
    canGoForward: true,
  });
  history.move(1);
  expect(enter).toHaveBeenLastCalledWith("sequence");
  accept("sequence");
  history.move(-1);
  accept("");
  accept("other");
  expect(history.getSnapshot()).toMatchObject({
    canGoBack: true,
    canGoForward: false,
  });
});

it("skips an occurrence removed since it was visited", () => {
  const { accept, enter, history } = createNavigation();
  accept("removed");
  accept("current");
  enter.mockImplementation((scope) => scope !== "removed");
  history.move(-1);
  expect(enter.mock.calls).toEqual([["removed"], [""]]);
  accept("");
  history.move(1);
  expect(enter).toHaveBeenLastCalledWith("current");
});
