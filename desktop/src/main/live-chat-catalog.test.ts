import { mkdir, mkdtemp, realpath, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { NativeAgentProcess, TRANSCRIPT_WINDOW } from "./native-agent-process";
import {
  NativeAgentChat,
  RetainedTranscriptReplay,
  TranscriptOutline,
} from "./native-agent-chat";
import { LiveChatCatalog } from "./live-chat-catalog";

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "grida-chat-catalog-"));
  roots.push(directory);
  const a = {
    id: "aaaaaaaaaaaaaaaa",
    cwd: "/a",
    stateDir: "/private/a",
    checkRoute: vi.fn<() => void>(),
  };
  const b = {
    id: "bbbbbbbbbbbbbbbb",
    cwd: "/b",
    stateDir: "/private/b",
    checkRoute: vi.fn<() => void>(),
  };
  let locations = [a, b];
  const listLocations = vi.fn<() => Promise<typeof locations>>(
    async () => locations
  );
  const readTranscript = vi.fn<(params: unknown) => Promise<unknown>>();
  const readOutline = vi.fn<(params: unknown) => Promise<unknown>>();
  const locate = async (id: string) => {
    const match = locations.find((l) => l.id === id);
    if (!match) throw new Error("revoked");
    return match;
  };
  const peers: ReturnType<typeof peer>[] = [];
  function peer(
    changed: (payload: unknown) => void,
    sessionUpdate: (payload: unknown) => void
  ) {
    const end = Promise.withResolvers<{ code: number | null; signal: null }>();
    return {
      connected: true,
      acceptsChatCoordination: true,
      acceptsCatalogTranscript: true,
      acceptsTranscriptOutline: true,
      terminated: end.promise,
      changed,
      sessionUpdate,
      exit() {
        this.connected = false;
        end.resolve({ code: 1, signal: null });
      },
      close: vi.fn<() => Promise<void>>(async () => {
        end.resolve({ code: 0, signal: null });
      }),
      request: vi.fn<(method: string, params: unknown) => Promise<unknown>>(
        async (method: string, _params: unknown): Promise<unknown> =>
          method === "session/list"
            ? {
                sessions: [
                  {
                    cwd: a.cwd,
                    sessionId: "sess",
                    title: "A",
                    _meta: {
                      "co.grida/lastMessageAtMs": 42,
                      "co.grida/readState": {
                        unread: true,
                        revision: 4,
                        replyId: "reply",
                      },
                    },
                  },
                ],
                _meta: {
                  "co.grida/runningSessionIds": [],
                  "co.grida/inputNeededSessionIds": [],
                },
              }
            : method === "_co.grida/catalog/transcript"
              ? readTranscript(_params)
              : method === "_co.grida/catalog/transcript-outline"
                ? readOutline(_params)
                : {}
      ),
    };
  }
  const catalog = new LiveChatCatalog({
    directory,
    locations: listLocations,
    location: locate,
    resolve: async (id) => ({ root: (await locate(id)).cwd }),
    start: async (_file, notify, sessionUpdate) => {
      const child = peer(notify, sessionUpdate);
      peers.push(child);
      return child;
    },
  });
  return {
    catalog,
    peers,
    a,
    b,
    directory,
    listLocations,
    readTranscript,
    readOutline,
    locations: [a, b],
    revokeA: () => {
      locations = [b];
    },
  };
}

it("resolves retained references belonging to the exact workspace, owner and session", async () => {
  const { catalog, peers, a, b, revokeA } = await fixture();
  try {
    await catalog.list({}, () => {});
    const child = peers[0];
    const ref = { workspace: b.cwd, owner: "owner", session: "session" };
    const result = {
      cwd: b.cwd,
      ownerId: "owner",
      threadId: "session",
      archived: false,
      title: "New title",
      status: "idle",
      private: "unpublished",
    };
    const resolve = () => catalog.resolveReference(a.id, ref, () => {});
    child.request.mockClear().mockResolvedValueOnce(result);
    const verified = await resolve();
    expect(verified.result).toEqual({
      workspaceId: b.id,
      sessionId: "session",
      title: "New title",
      status: "idle",
    });
    b.checkRoute.mockImplementationOnce(() => {
      throw new Error("workspace_replaced");
    });
    expect(verified.check).toThrow("workspace_replaced");
    expect(child.request).toHaveBeenCalledExactlyOnceWith(
      "_co.grida/chat/query",
      {
        cwd: b.cwd,
        query: {
          action: "read",
          metadataOnly: true,
          ownerId: ref.owner,
          threadId: ref.session,
        },
      },
      8000
    );
    await expect(
      catalog.resolveReference(a.id, { ...ref, workspace: "/other" }, () => {})
    ).rejects.toThrow("chat_scope_unavailable");
    await expect(
      catalog.resolveReference("absent", ref, () => {})
    ).rejects.toThrow("chat_scope_unavailable");
    expect(child.request).toHaveBeenCalledOnce();
    child.request.mockResolvedValueOnce({ ...result, archived: true });
    await expect(resolve()).resolves.toMatchObject({
      result: { ...verified.result, status: "archived" },
    });
    for (const status of ["running", "needsApproval", "idle"]) {
      child.request.mockResolvedValueOnce({ ...result, status });
      await expect(resolve()).resolves.toMatchObject({
        result: { ...verified.result, status },
      });
    }
    child.request.mockResolvedValueOnce({
      ...result,
      status: "private content",
    });
    expect((await resolve()).result).not.toHaveProperty("status");
    for (const invalid of [
      { archived: "true" },
      { cwd: a.cwd },
      { ownerId: "other" },
      { threadId: "unrelated" },
      { title: "unsafe\ncontent" },
    ]) {
      child.request.mockResolvedValueOnce({ ...result, ...invalid });
      await expect(resolve()).rejects.toThrow("chat_scope_unavailable");
    }
    revokeA();
    await catalog.membershipChanged();
    expect(verified.check).toThrow("chat_scope_unavailable");
    await expect(resolve()).rejects.toThrow("chat_scope_unavailable");
  } finally {
    await catalog.reset(true);
  }
});

it("keeps passive chat reads on the providerless owner and fences revoked or ambiguous roots", async () => {
  const { catalog, peers, a, b, revokeA, listLocations } = await fixture();
  try {
    await expect(catalog.captureRoute("/unregistered")).rejects.toThrow(
      "chat_scope_unavailable"
    );
    const admitted = await catalog.captureRoute(a.cwd);
    expect(admitted.id).toBe(a.id);
    expect(peers).toHaveLength(0);
    await catalog.list({}, () => {});
    const child = peers[0];
    child.request.mockClear();
    const query = { action: "status", threadId: "session" };
    const request = { kind: "query" as const, cwd: a.cwd, query };
    const result = {
      cwd: a.cwd,
      ownerId: "owner",
      threadId: "session",
      status: "idle",
    };
    child.request.mockResolvedValueOnce(result);
    const reply = await catalog.queryChat(request, admitted.check);
    expect(reply.result).toBe(result);
    expect(child.request.mock.calls).toEqual([
      ["_co.grida/chat/query", { cwd: a.cwd, query }, 8000],
    ]);
    child.acceptsChatCoordination = false;
    await expect(catalog.queryChat(request, admitted.check)).rejects.toThrow(
      "chat_scope_unavailable"
    );
    expect(child.request).toHaveBeenCalledOnce();
    child.acceptsChatCoordination = true;
    const reading = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<object>();
    child.request.mockImplementationOnce(async () => {
      reading.resolve();
      return pending.promise;
    });
    const inflight = catalog.queryChat(request, admitted.check);
    await reading.promise;
    revokeA();
    await catalog.membershipChanged();
    pending.resolve(result);
    await expect(inflight).rejects.toThrow("chat_scope_unavailable");
    expect(reply.check).toThrow("chat_scope_unavailable");
    await expect(catalog.captureRoute(a.cwd)).rejects.toThrow(
      "chat_scope_unavailable"
    );
    listLocations.mockResolvedValue([b, { ...a, cwd: b.cwd }]);
    await catalog.membershipChanged();
    await expect(catalog.captureRoute(b.cwd)).rejects.toThrow(
      "chat_scope_unavailable"
    );
  } finally {
    await catalog.reset(true);
  }
});

it("shares one registry refresh for a returned drive without admitting request paths", async () => {
  const { catalog, a, b, peers, listLocations } = await fixture();
  try {
    listLocations.mockResolvedValueOnce([b]);
    const existing = await catalog.captureRoute(b.cwd);
    const [first, second] = await Promise.all([
      catalog.captureRoute(a.cwd),
      catalog.captureRoute(a.cwd),
    ]);
    expect([first.id, second.id]).toEqual([a.id, a.id]);
    expect(listLocations).toHaveBeenCalledTimes(2);
    await expect(catalog.captureRoute(a.cwd + "/..")).rejects.toThrow(
      "chat_scope_unavailable"
    );
    expect(listLocations).toHaveBeenCalledTimes(3);
    expect(first.check).not.toThrow();
    expect(existing.check).not.toThrow();
    expect(peers).toHaveLength(0);
    listLocations.mockResolvedValue([a, b, { ...b, cwd: "/other" }]);
    await expect(catalog.captureRoute("/other")).rejects.toThrow(
      "chat_scope_unavailable"
    );
    expect(first.check).toThrow("chat_scope_unavailable");
  } finally {
    await catalog.reset(true);
  }
});

it("replays the exact admitted transcript while full catalog admission is waiting", async () => {
  const {
    catalog,
    peers,
    a,
    directory,
    listLocations,
    readTranscript,
    locations,
    revokeA,
  } = await fixture();
  const delayed = Promise.withResolvers<typeof locations>();
  listLocations.mockReturnValueOnce(delayed.promise);
  const global = catalog.list({}, () => {});
  await vi.waitFor(() => expect(listLocations).toHaveBeenCalled());
  const held = Promise.withResolvers<unknown>();
  readTranscript.mockReturnValueOnce(held.promise);
  const retained = catalog.transcriptPage(a.id, "sess", undefined, () => {});
  // Wait for the manifest write before delivering native replay and response.
  await vi.waitFor(() => expect(readTranscript).toHaveBeenCalledOnce());
  const child = peers[0];
  const [method, raw] = child.request.mock.calls[0];
  expect(method).toBe("_co.grida/catalog/transcript");
  const { requestId } = raw as { requestId: string };
  const output = { view: 1, older: null, requestId, archived: true };
  expect(
    JSON.parse(
      await readFile(path.join(directory, "catalog-workspaces.json"), "utf8")
    )
  ).toEqual({ workspaces: [{ cwd: a.cwd, stateDir: a.stateDir }] });
  const update = (id: string, sessionId: string, text: string) => ({
    sessionId,
    _meta: { [TRANSCRIPT_WINDOW]: { requestId: id } },
    update: {
      sessionUpdate: "agent_message_chunk",
      messageId: "message",
      content: { type: "text", text },
    },
  });
  child.sessionUpdate(update(requestId, "other", "unrelated"));
  child.sessionUpdate(update("other-request", "sess", "completed replay"));
  child.sessionUpdate(update(requestId, "sess", "saved message"));
  held.resolve({ _meta: { [TRANSCRIPT_WINDOW]: output } });
  await expect(retained).resolves.toMatchObject({
    view: 1,
    older: null,
    messages: [{ text: "saved message" }],
    archived: true,
  });
  delayed.resolve(locations);
  await global;
  expect(listLocations).toHaveBeenCalledOnce();
  const pending = Promise.withResolvers<unknown>();
  readTranscript.mockReturnValueOnce(pending.promise);
  const revoked = catalog.transcriptPage(a.id, "sess", undefined, () => {});
  await vi.waitFor(() => expect(readTranscript).toHaveBeenCalledTimes(2));
  revokeA();
  await catalog.membershipChanged();
  pending.resolve({});
  await expect(revoked).rejects.toThrow("revoked");
  await catalog.reset(true);
});

it("reads saved previews without replay and discards replies for revoked workspace roots", async () => {
  const { catalog, a, readTranscript, readOutline, revokeA } = await fixture();
  const page = {
    view: 3,
    older: null,
    entries: [{ messageId: "saved", prompt: "한글", anchor: { seek: 1 } }],
  };
  readOutline.mockResolvedValueOnce(page);
  const read = () =>
    catalog.transcriptOutline(a.id, "sess", '{"prior":2}', () => {});
  await expect(read()).resolves.toEqual({
    view: 3,
    older: null,
    entries: [{ messageId: "saved", prompt: "한글", anchor: '{"seek":1}' }],
  });
  expect(readOutline).toHaveBeenCalledExactlyOnceWith({
    cwd: a.cwd,
    sessionId: "sess",
    before: { prior: 2 },
  });
  expect(readTranscript).not.toHaveBeenCalled();
  readOutline.mockImplementationOnce(async () => {
    revokeA();
    return page;
  });
  await expect(read()).rejects.toThrow("revoked");
  await catalog.reset(true);
});

it("rejects malformed, duplicated and unbounded native transcript previews", () => {
  const entry = { messageId: "prompt", prompt: "Saved", anchor: { seek: 1 } };
  for (const entries of [
    [entry, entry],
    Array.from({ length: 65 }, (_, i) => ({ ...entry, messageId: String(i) })),
    [{ ...entry, prompt: "한".repeat(86) }],
    [{ ...entry, anchor: { seek: "z".repeat(1024) } }],
    [{ ...entry, answer: { text: "hidden" } }],
  ]) {
    expect(() =>
      TranscriptOutline.read({ view: 1, older: null, entries })
    ).toThrow("native_chat_invalid_protocol_value");
  }
});

it("preserves unknown archive state from older workers and validates correlated replies", () => {
  const replay = new RetainedTranscriptReplay("session");
  const page = { view: 1, older: null, requestId: replay.requestId };
  const read = (metadata: unknown) =>
    replay.finish({ _meta: { [TRANSCRIPT_WINDOW]: metadata } });

  expect(read(page)).not.toHaveProperty("archived");
  expect(read({ ...page, archived: false })).toHaveProperty("archived", false);
  expect(() => read({ ...page, archived: "false" })).toThrow(
    "native_chat_invalid_protocol_value"
  );
  expect(() =>
    read({ ...page, requestId: "other-request", archived: true })
  ).toThrow("native_chat_invalid_protocol_value");
});

it("preserves the workspace unread flag independently of the catalog rows", async () => {
  const { catalog, peers, a, revokeA } = await fixture();
  const query = { workspaceId: a.id, limit: 1 };
  const list = () => catalog.list(query, () => {});
  const original = await list();
  expect(original).not.toHaveProperty("hasUnreadChats");
  const native = peers[0].request;
  native.mockResolvedValueOnce({
    sessions: [],
    _meta: { "co.grida/hasUnreadChats": true },
  });
  await expect(list()).resolves.toEqual({
    entries: [],
    nextCursor: null,
    hasUnreadChats: true,
  });
  native.mockResolvedValueOnce({
    sessions: [],
    _meta: { "co.grida/hasUnreadChats": false },
  });
  await expect(list()).resolves.toHaveProperty("hasUnreadChats", false);
  native.mockResolvedValueOnce({
    sessions: [],
    _meta: { "co.grida/hasUnreadChats": "false" },
  });
  await expect(list()).rejects.toThrow("native_chat_invalid_protocol_value");
  native.mockImplementationOnce(async () => {
    revokeA();
    return { sessions: [], _meta: { "co.grida/hasUnreadChats": true } };
  });
  await expect(list()).rejects.toThrow("revoked");
  await catalog.reset(true);
});

it("shares native observation, filters changes and revalidates the registered roots", async () => {
  const { catalog, peers, a, b, directory, revokeA } = await fixture();
  const global = vi.fn<() => void>(),
    inB = vi.fn<() => void>();
  const stopGlobal = await catalog.observe(undefined, global);
  const stopB = await catalog.observe(b.id, inB);
  expect(peers).toHaveLength(1);
  const agent = peers[0];
  expect(agent.request.mock.calls).toEqual([
    ["_co.grida/catalog/subscribe", {}],
  ]);
  agent.changed({ cwds: [a.cwd] });
  expect(global).toHaveBeenCalledOnce();
  expect(inB).not.toHaveBeenCalled();
  const page = await catalog.list({}, () => {});
  expect(page?.entries[0]).toMatchObject({
    workspaceId: a.id,
    readState: { unread: true, revision: 4, replyId: "reply" },
  });
  await catalog.setReadState(
    a.id,
    "sess",
    { kind: "acknowledge", revision: 4, replyId: "reply" },
    () => {}
  );
  expect(agent.request).toHaveBeenLastCalledWith(
    "_co.grida/session/read-state",
    {
      cwd: "/a",
      sessionId: "sess",
      action: "acknowledge",
      revision: 4,
      replyId: "reply",
    }
  );
  revokeA();
  await catalog.membershipChanged();
  const registry = path.join(directory, "catalog-workspaces.json");
  expect((await stat(registry)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(registry, "utf8"))).toEqual({
    workspaces: [{ cwd: "/b", stateDir: "/private/b" }],
  });
  await expect(catalog.list({}, () => {})).rejects.toThrow(
    "native_chat_invalid_protocol_value"
  );
  await expect(
    catalog.setReadState(a.id, "sess", { kind: "markUnread" }, () => {})
  ).rejects.toThrow("revoked");
  stopGlobal?.();
  stopB?.();
  await catalog.reset(true);
});

it("recovers a global page when a previously admitted workspace disappears without a registry event", async () => {
  const { catalog, peers, a, b, revokeA } = await fixture();
  expect((await catalog.list({}, () => {}))?.entries[0].workspaceId).toBe(a.id);
  revokeA();
  const rows = [a, b].map(({ cwd, id }) => ({ cwd, sessionId: id }));
  peers[0].request
    .mockResolvedValueOnce({ sessions: rows })
    .mockResolvedValueOnce({ sessions: [rows[1]] });
  const result = await catalog.list({}, () => {});
  expect(result?.entries.map((row) => row.workspaceId)).toEqual([b.id]);
  await catalog.reset(true);
});

it("keeps independently running chats distinct when two stores contain the same session ID", async () => {
  const { catalog, peers, a, b } = await fixture();
  const stop = await catalog.observe(undefined, () => {});
  const rows = [a, b].map(({ cwd }, index) => ({
    cwd,
    sessionId: "same-id",
    _meta: {
      "co.grida/running": index === 1,
      "co.grida/inputNeeded": index === 0,
    },
  }));
  peers[0].request.mockResolvedValueOnce({ sessions: rows });
  const result = await catalog.list({}, () => {});
  expect(
    result?.entries.map((row) => [
      row.workspaceId,
      row.running,
      row.inputNeeded,
    ])
  ).toEqual([
    [a.id, false, true],
    [b.id, true, false],
  ]);
  peers[0].request.mockResolvedValueOnce({ sessions: [rows[0], rows[0]] });
  await expect(catalog.list({}, () => {})).rejects.toThrow(
    "native_chat_invalid_protocol_value"
  );
  stop?.();
  await catalog.reset(true);
});

it("resubscribes after losing the ACP process and wakes existing observers for a fresh page", async () => {
  const { catalog, peers } = await fixture();
  const changed = vi.fn<() => void>();
  await catalog.observe(undefined, changed);
  vi.useFakeTimers();
  peers[0].exit();
  await vi.advanceTimersByTimeAsync(250);
  expect(peers).toHaveLength(2);
  expect(peers[1].request.mock.calls).toEqual([
    ["_co.grida/catalog/subscribe", {}],
  ]);
  expect(changed).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(peers[1].request).toHaveBeenCalledTimes(1);
  await catalog.reset(true);
});

const resources = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;

it.runIf(Boolean(resources))(
  "receives read-state changes from a separate native agent process through the Desktop adapter",
  async () => {
    const dir = await realpath(
      await mkdtemp(path.join(tmpdir(), "grida-live-catalog-"))
    );
    roots.push(dir);
    const cwd = path.join(dir, "work"),
      stateDir = path.join(dir, "state");
    await Promise.all([
      mkdir(cwd, { mode: 0o700 }),
      mkdir(stateDir, { mode: 0o700 }),
    ]);
    const id = "1234567812345678";
    const options = {
      directory: dir,
      locations: async () => [{ id, cwd, stateDir }],
      location: async () => ({ id, cwd, stateDir }),
      resolve: async () => ({ root: cwd }),
      start: (
        manifest: string,
        changed: (info: unknown) => void,
        sessionUpdate: (info: unknown) => void
      ) =>
        NativeAgentProcess.startCatalog(
          resources!,
          manifest,
          changed,
          sessionUpdate
        ),
    };
    const first = new LiveChatCatalog(options);
    const worker = await NativeAgentChat.start({
      resourcesPath: resources!,
      stateDirectory: stateDir,
      cwd,
      provider: "openai-compatible",
      model: "fixture",
      endpoint: "http://127.0.0.1:1/v1",
    });
    try {
      const chat = await worker.create();
      const session = chat.id;
      expect(
        await first.transcriptPage(id, session, undefined, () => {})
      ).toEqual({ ...(await worker.transcriptPage(chat)), archived: false });
      const seen = Promise.withResolvers<void>();
      const stop = await first.observe(undefined, () => {
        void first
          .list({}, () => {})
          .then((page) => {
            if (
              page?.entries.some(
                (row) => row.sessionId === session && row.readState?.unread
              )
            )
              seen.resolve();
          }, seen.reject);
      });
      expect(stop).toBeTypeOf("function");
      expect((await first.list({}, () => {}))?.entries).toMatchObject([
        { sessionId: session, readState: { unread: false } },
      ]);
      const external = await NativeAgentProcess.startCatalog(
        resources!,
        path.join(dir, "catalog-workspaces.json"),
        () => {}
      );
      try {
        await external!.request("_co.grida/session/read-state", {
          cwd,
          sessionId: session,
          action: "markUnread",
        });
        await seen.promise;
        const outline = await worker.transcriptOutline(chat);
        expect(outline).toMatchObject({ entries: [], older: null });
        expect(
          await first.transcriptOutline(id, session, undefined, () => {})
        ).toEqual(outline);
        expect((await worker.catalogEntry(chat)).readState?.unread).toBe(true);
      } finally {
        await external?.close();
      }
      stop?.();
    } finally {
      await first.reset(true);
      await worker.close();
    }
  },
  15_000
);
