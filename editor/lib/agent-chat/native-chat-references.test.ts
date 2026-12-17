// GRIDA-SEC-004 — lookup results grant no authority to open a chat.
import { expect, it, vi } from "vitest";
import type { DesktopNativeChat } from "@grida/desktop-bridge";
import {
  NativeChatReferences,
  type ObserveChatCatalog,
} from "./native-chat-references";

const ref = { workspace: "/film", owner: "owner", session: "lighting" };

it("bounds simultaneous lookups, shares in-flight requests and revalidates a later lookup", async () => {
  let active = 0;
  let peak = 0;
  const resolveChatReference = vi.fn<
    NonNullable<DesktopNativeChat["resolveChatReference"]>
  >(async ({ session }) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { sessionId: session, workspaceId: "local", title: "Lighting" };
  });
  const openChatReference = vi.fn<
    NonNullable<DesktopNativeChat["openChatReference"]>
  >(async () => true);
  const references = new NativeChatReferences({
    resolveChatReference,
    openChatReference,
  });
  const one = references.resolve(ref);
  const same = references.resolve({ ...ref });
  const more = Array.from({ length: 32 }, (_, i) =>
    references.resolve({ ...ref, session: "item-" + i })
  );
  expect(await Promise.all([one, same, ...more])).toHaveLength(34);
  expect(resolveChatReference).toHaveBeenCalledTimes(33);
  expect(peak).toBe(4);
  expect(openChatReference).not.toHaveBeenCalled();
  await references.resolve(ref);
  expect(resolveChatReference).toHaveBeenCalledTimes(34);
  await references.open(ref);
  expect(openChatReference).toHaveBeenCalledWith(ref);
});

it("keeps a label inert for older hosts, a mismatched identity and an unavailable owner", async () => {
  expect(await new NativeChatReferences({}).resolve(ref)).toBeNull();
  const references = new NativeChatReferences({
    resolveChatReference: async () => ({
      sessionId: "another",
      workspaceId: "local",
      title: "Lighting",
    }),
    openChatReference: async () => {
      throw new Error("expired");
    },
  });
  expect(await references.resolve(ref)).toBeNull();
  expect(await references.open(ref)).toBe(false);
});

it("shares the catalog observer and revalidates visible targets without stale updates", async () => {
  type Resolve = NonNullable<DesktopNativeChat["resolveChatReference"]>;
  type Target = Awaited<ReturnType<Resolve>>;
  type Publish = Parameters<NativeChatReferences["observe"]>[2];
  const initial = Promise.withResolvers<Target>();
  const registered = Promise.withResolvers<() => void>();
  let invalidate: (() => void) | undefined;
  const stop = vi.fn<() => void>();
  const observe = vi.fn<NonNullable<ObserveChatCatalog>>((_scope, changed) => {
    invalidate = changed;
    return registered.promise;
  });
  const resolveChatReference = vi.fn<Resolve>();
  resolveChatReference
    .mockReturnValueOnce(initial.promise)
    .mockResolvedValue(null);
  const openChatReference = vi.fn<
    NonNullable<DesktopNativeChat["openChatReference"]>
  >(async () => true);
  const references = new NativeChatReferences({
    resolveChatReference,
    openChatReference,
  });
  const first = vi.fn<Publish>();
  const second = vi.fn<Publish>();
  const releaseFirst = references.observe(ref, observe, first);
  const releaseSecond = references.observe(ref, observe, second);
  expect(observe).toHaveBeenCalledOnce();
  expect(resolveChatReference).toHaveBeenCalledOnce();

  registered.resolve(stop);
  await registered.promise;
  invalidate!();
  initial.resolve({
    sessionId: ref.session,
    workspaceId: "local",
    title: "Stale",
    status: "running",
  });
  await vi.waitFor(() => expect(first).toHaveBeenCalledWith(null));
  expect(first.mock.calls).toEqual([[null]]);
  expect(second.mock.calls).toEqual([[null]]);
  expect(resolveChatReference).toHaveBeenCalledTimes(2);

  releaseFirst();
  expect(stop).not.toHaveBeenCalled();
  resolveChatReference.mockResolvedValueOnce({
    sessionId: ref.session,
    workspaceId: "local",
    title: "Lighting",
  });
  invalidate!();
  await vi.waitFor(() =>
    expect(second).toHaveBeenLastCalledWith({ title: "Lighting" })
  );
  expect(first).toHaveBeenCalledOnce();
  releaseSecond();
  expect(stop).toHaveBeenCalledOnce();
  expect(openChatReference).not.toHaveBeenCalled();
});
