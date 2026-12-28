// GRIDA-SEC-004 — scope chat history and navigation to the current project window.
import { expect, it, vi } from "vitest";
import type { AcpIndex } from "../src/acp-contract";
import { chatDestination, listGridaChats } from "./acp-navigation";

const index: AcpIndex = {
  grida: true,
  agent: "claude",
  chatId: "current",
  agents: [
    { agent: "claude", available: true },
    { agent: "codex", available: false },
  ],
  chats: [
    { id: "shared", agent: "claude", title: "Sketch" },
    { id: "hidden", agent: "codex", title: "Study", archived: true },
  ],
};
const grida = [{ id: "shared", title: "Draft" }];

it("routes an opening to its owner even when two agents use the same identifier", () => {
  expect(
    chatDestination(
      { agent: "claude", id: "shared", prompt: "never" },
      index,
      grida
    )
  ).toEqual({ agent: "claude", id: "shared" });
  expect(chatDestination({ agent: "claude", id: null }, index, grida)).toEqual({
    agent: "claude",
    id: null,
  });
  expect(
    chatDestination(
      { agent: "codex", id: "hidden", archived: true },
      index,
      grida
    )
  ).toEqual({ agent: "codex", id: "hidden" });
  const target = { agent: "grida", id: "shared", from: "current" };
  expect(
    chatDestination(
      { ...target, attachments: ["never"] },
      { ...index, grida: false },
      grida
    )
  ).toEqual(target);
  const missing = { agent: "codex", id: null };
  expect(chatDestination(missing, index, grida)).toEqual(missing);
  expect(() =>
    chatDestination(missing, { ...index, agents: [] }, grida)
  ).toThrow("Invalid chat destination");
  for (const invalid of [
    null,
    {},
    true,
    "",
    target,
    { agent: "unknown", id: null },
    { agent: "codex", id: "shared" },
    { agent: "codex", id: "hidden" },
    { agent: "claude", id: "unrelated" },
  ])
    expect(() => chatDestination(invalid, index, grida)).toThrow(
      "Invalid chat destination"
    );
  for (const invalid of [
    { ...target, from: "old" },
    { ...target, id: "foreign" },
    { ...target, id: undefined },
  ])
    expect(() =>
      chatDestination(invalid, { ...index, grida: false }, grida)
    ).toThrow("Invalid chat destination");
});

it("collects only current-workspace navigation metadata and rechecks scope between pages", async () => {
  const entry = {
    workspaceId: "here",
    sessionId: "first",
    title: "Here",
    lastMessageAtMs: 24,
    running: false,
    privateData: "hidden",
  };
  const list = vi.fn<NonNullable<Parameters<typeof listGridaChats>[0]>>(
    async ({ cursor }: { cursor?: string | null }) =>
      cursor
        ? {
            entries: [
              {
                ...entry,
                sessionId: "second",
                lastActivityAtMs: 86,
                readState: { unread: true, revision: 1, replyId: null },
              },
            ],
            nextCursor: null,
          }
        : {
            entries: [
              entry,
              { ...entry, workspaceId: "other", sessionId: "foreign" },
            ],
            nextCursor: "next",
          }
  );
  const check = vi.fn<() => void>();
  const rows = await listGridaChats(list, "here", check);
  expect(list).toHaveBeenLastCalledWith(
    { workspaceId: "here", cursor: "next", limit: 32 },
    check
  );
  expect(rows).toEqual([
    { id: "first", title: "Here", updatedAtMs: 24, running: false },
    {
      id: "second",
      title: "Here",
      updatedAtMs: 86,
      running: false,
      unread: true,
    },
  ]);
  let valid = true;
  const expired = () => {
    if (!valid) throw new Error("Expired");
    valid = false;
  };
  await expect(listGridaChats(list, "here", expired)).rejects.toThrow(
    "Expired"
  );
  expect(list).toHaveBeenCalledTimes(3);
});

it("projects already scoped archived rows without sharing receipts or opening the live catalog", async () => {
  const archive = vi.fn<NonNullable<Parameters<typeof listGridaChats>[3]>>(
    async () => ({
      entries: [
        {
          sessionId: "saved",
          title: null,
          lastActivityAtMs: 42,
          revision: 7,
          grant: "not shared",
        },
      ],
      nextCursor: null,
    })
  );
  expect(await listGridaChats(undefined, "here", () => {}, archive)).toEqual([
    { id: "saved", title: "New chat", updatedAtMs: 42, running: false },
  ]);
  expect(archive).toHaveBeenCalledExactlyOnceWith(null);
  await expect(listGridaChats(undefined, "here", () => {})).rejects.toThrow(
    "unavailable"
  );
});
