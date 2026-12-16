// GRIDA-SEC-004 — lookup results grant no authority to open a chat.
import { expect, it, vi } from "vitest";
import type { DesktopNativeChat } from "@grida/desktop-bridge";
import { NativeChatReferences } from "./native-chat-references";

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
