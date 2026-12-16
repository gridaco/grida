// GRIDA-SEC-004 — workspace routing is private, bounded and receipt-driven.
import { describe, expect, it, vi } from "vitest";
import { NativeChatRoutes } from "./native-chat-routes";

const cwd = "/target";
const caller = {
  cwd: "/source",
  sessionId: "peer",
  turnId: "turn",
  operationId: "operation",
};
const origin = {
  session: caller.sessionId,
  workspace: caller.cwd,
  delivery: "request",
  owner: "owner",
  label: null,
  temporary: false,
};
const write = {
  action: "create" as const,
  message: "Message",
  cwd: null,
  title: null,
  model: null,
  reasoningEffort: null,
  speed: null,
};
const mutation = { cwd, requestId: origin.delivery, origin, write };
const delivery = { kind: "deliver" as const, cwd, mutation };
const prepared = {
  cwd,
  threadId: "target",
  ownerId: "target-owner",
  requestId: "request",
  created: true,
  settings: "applied",
  status: "prepared",
};
const accepted = {
  ...prepared,
  status: "accepted",
  inputId: "input",
  turnId: "first",
  disposition: "started",
};

describe("private chat routing", () => {
  it("binds the six-field origin and canonical destination to the caller", () => {
    const parse = (value: unknown) =>
      NativeChatRoutes.peer(
        {
          caller,
          cwd,
          request: { kind: "deliver", mutation: value },
        },
        caller.cwd
      );
    expect(parse(mutation)).toEqual({ sessionId: "peer", request: delivery });
    for (const settings of [
      { reasoningEffort: "ultra", speed: null },
      { reasoningEffort: "low", speed: "ultrafast" },
    ]) {
      const selected = { ...mutation, write: { ...write, ...settings } };
      expect(parse(selected).request).toEqual({
        ...delivery,
        mutation: selected,
      });
    }
    for (const bad of [
      { ...mutation, cwd: "/other" },
      { ...mutation, defaultSelection: {} },
      { ...mutation, origin: undefined },
      ...[
        { workspace: "/other" },
        { session: "another" },
        { delivery: "other" },
        { label: "multi\nline" },
        { grant: "privileged" },
      ].map((change) => ({ ...mutation, origin: { ...origin, ...change } })),
      { ...mutation, write: { ...write, cwd: "/redirect" } },
      { ...mutation, write: { ...write, approve: true } },
      { ...mutation, write: { ...write, speed: "ultra" } },
      { ...mutation, write: { ...write, reasoningEffort: "ultrafast" } },
      { ...mutation, write: { ...write, message: " " } },
      { ...mutation, write: { ...write, action: "send", threadId: "target" } },
    ])
      expect(() => parse(bad)).toThrow("invalid_request");
  });

  it("permits a bounded private read and rejects caller, scope and result substitution", () => {
    const query = {
      action: "read",
      threadId: "target",
      ownerId: "owner",
      turnCursor: null,
      itemCursor: null,
      metadataOnly: true,
    };
    const request = { kind: "query" as const, query };
    const params = { caller, cwd, request };
    expect(NativeChatRoutes.peer(params, caller.cwd).request).toEqual({
      cwd,
      ...request,
    });
    expect(() => NativeChatRoutes.peer(params, "/other")).toThrow(
      "invalid_request"
    );
    for (const invalid of [
      { ...params, cwd: "/source/../target" },
      { ...params, caller: { ...caller, host: true } },
      {
        ...params,
        request: { ...request, query: { ...query, cwd: "/other" } },
      },
      {
        ...params,
        request: { ...request, query: { ...query, itemLimit: 101 } },
      },
      { ...params, request: { ...request, mutation } },
    ])
      expect(() => NativeChatRoutes.peer(invalid, caller.cwd)).toThrow(
        "invalid_request"
      );
    const result = { cwd, threadId: "target", ownerId: "owner" };
    for (const change of [
      { cwd: "/x" },
      { threadId: "stranger" },
      { ownerId: "other" },
      { text: "x".repeat(8000) },
    ])
      expect(() =>
        NativeChatRoutes.queryResult(
          { cwd, ...request },
          { ...result, ...change }
        )
      ).toThrow("chat_scope_unavailable");
    expect(NativeChatRoutes.queryResult({ cwd, ...request }, result)).toBe(
      result
    );
  });

  it("registers the prepared session before committing identical data and reconciles a lost reply exactly once", async () => {
    const events: string[] = [];
    const owner = {
      check() {},
      async attach(id: string) {
        events.push("load:" + id);
        return () => {};
      },
      async call(method: string, body: unknown) {
        expect(body).toBe(mutation);
        events.push(method);
        if (method.endsWith("/prepare")) return prepared;
        if (method.endsWith("/commit")) throw new Error("timeout");
        return accepted;
      },
    };
    expect(await NativeChatRoutes.deliver(delivery, owner)).toEqual(accepted);
    expect(events).toEqual([
      "_co.grida/chat/prepare",
      "load:target",
      "_co.grida/chat/commit",
      "_co.grida/chat/receipt",
    ]);
    events.length = 0;
    await NativeChatRoutes.deliver({ ...delivery, kind: "receipt" }, owner);
    expect(events).toEqual(["_co.grida/chat/receipt"]);
  });

  it("preserves creation and settings on attach failure, missing receipt and an ambiguous commit", async () => {
    const call = vi.fn<(method: string) => Promise<unknown>>();
    const owner = { check() {}, call, attach: async () => () => {} };
    call.mockResolvedValueOnce(prepared);
    const failed = await NativeChatRoutes.deliver(delivery, {
      ...owner,
      attach: async () => {
        throw new Error("load unavailable");
      },
    });
    expect(failed).toMatchObject({ ...prepared, status: "failed" });
    expect(call).toHaveBeenCalledOnce();
    for (const unknown of [
      null,
      { ...accepted, threadId: "other" },
      { ...accepted, status: "missing", created: false },
      { ...accepted, requestId: "other" },
      { ...accepted, disposition: "queued" },
      { ...accepted, status: ["accepted"] },
      { ...accepted, created: false },
      { ...accepted, secret: "private" },
    ]) {
      call
        .mockReset()
        .mockResolvedValueOnce(prepared)
        .mockRejectedValueOnce(new Error("disconnect"))
        .mockResolvedValueOnce(unknown);
      expect(await NativeChatRoutes.deliver(delivery, owner)).toMatchObject({
        ...prepared,
        status: "unconfirmed",
      });
      expect(call.mock.calls.map(([m]) => m.split("/").at(-1))).toEqual([
        "prepare",
        "commit",
        "receipt",
      ]);
    }
    call
      .mockReset()
      .mockResolvedValueOnce(prepared)
      .mockResolvedValueOnce({
        ...prepared,
        status: "unconfirmed",
        error: "chat_delivery_unconfirmed",
      })
      .mockResolvedValueOnce(accepted);
    expect(await NativeChatRoutes.deliver(delivery, owner)).toEqual(accepted);
    expect(call.mock.calls.map(([method]) => method.split("/").at(-1))).toEqual(
      ["prepare", "commit", "receipt"]
    );
  });

  it("does not attach or commit a prior receipt, rejected creation or foreign owner", async () => {
    const call = vi.fn<() => Promise<unknown>>();
    const attach = vi.fn<() => Promise<() => void>>();
    for (const value of [
      accepted,
      { ...prepared, status: "failed", error: "chat_selection_unsupported" },
    ]) {
      call.mockResolvedValueOnce(value);
      expect(
        await NativeChatRoutes.deliver(delivery, { call, attach, check() {} })
      ).toEqual(value);
    }
    call.mockResolvedValueOnce(prepared);
    await expect(
      NativeChatRoutes.deliver(
        {
          ...delivery,
          mutation: {
            ...mutation,
            write: {
              action: "send",
              ownerId: "other",
              threadId: "target",
              message: "hello",
            },
          },
        },
        { call, attach, check() {} }
      )
    ).rejects.toThrow("chat_scope_unavailable");
    expect(call).toHaveBeenCalledTimes(3);
    expect(attach).not.toHaveBeenCalled();
  });
});
