import { expect, test } from "vitest";
import { SkimHold } from "./skim-hold";

test("Media and timeline stay held while either context interaction is open", () => {
  const skim = new SkimHold();
  const changes: boolean[] = [];
  const unsubscribe = skim.subscribe(() => changes.push(skim.held));

  const closeMedia = skim.acquire();
  const closeTimeline = skim.acquire();
  expect(skim.held).toBe(true);
  closeMedia();
  closeMedia();
  expect(skim.held).toBe(true);

  closeTimeline();
  expect(skim.held).toBe(false);
  expect(changes).toEqual([true, false]);
  unsubscribe();
  const dismissAfterUnmount = skim.acquire();
  dismissAfterUnmount();
  expect(changes).toEqual([true, false]);
});
