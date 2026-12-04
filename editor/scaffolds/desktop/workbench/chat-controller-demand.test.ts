import { expect, it, vi } from "vitest";
import { ChatControllerDemand } from "./chat-controller-demand";

it("releases and reacquires the attachment as the host loses and regains demand", () => {
  const demand = new ChatControllerDemand(true);
  const changes: boolean[] = [];
  demand.subscribe(() => changes.push(demand.read()));
  expect(demand.read()).toBe(true);
  demand.setHostDemand(false);
  demand.setHostDemand(false);
  demand.setHostDemand(true);
  expect(changes).toEqual([false, true]);
});

it("keeps the attachment until the last dependent releases it", () => {
  const demand = new ChatControllerDemand(true);
  const changes = vi.fn<() => void>();
  demand.subscribe(changes);
  const closeSideChat = demand.retain();
  const closeSubagents = demand.retain();
  demand.setHostDemand(false);
  closeSideChat();
  closeSideChat();
  expect(demand.read()).toBe(true);
  expect(changes).not.toHaveBeenCalled();
  closeSubagents();
  expect(demand.read()).toBe(false);
  expect(changes).toHaveBeenCalledOnce();
});

it("follows an existing dependent and releases its lease when tracking ends", () => {
  const demand = new ChatControllerDemand(false);
  let notify = () => {};
  let opened = true;
  const unsubscribe = vi.fn<() => void>();
  const stop = demand.track(
    (listener) => {
      notify = listener;
      return unsubscribe;
    },
    () => opened
  );
  expect(demand.read()).toBe(true);
  opened = false;
  notify();
  expect(demand.read()).toBe(false);
  opened = true;
  notify();
  expect(demand.read()).toBe(true);
  stop();
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(demand.read()).toBe(false);
});
