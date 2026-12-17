import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import type { NativeImageRoutes } from "./native-image-routes";
import { NativeFxCommandHost } from "./native-fx-command-host";

// The native handoff authenticates and transfers the descriptor in its Rust tests.
vi.mock("node:child_process", () => ({
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
    });
    child.stdin.once("finish", () => child.emit("close", 0));
    return child;
  },
}));

type Session = NonNullable<
  Awaited<ReturnType<NativeImageRoutes["openCommand"]>>
>;

const scope = {
  sessionId: "chat",
  turnId: "turn",
  callId: "operation",
  toolCallId: "command",
  imageBinding: "a".repeat(64),
};
const request = {
  ...scope,
  socketPath: "/tmp/grida-fx-test/socket",
  token: randomUUID(),
};

it("releases a late broker for the exact command that ended while Main was opening it", async () => {
  let finish!: (value: Session) => void;
  const openCommand = vi.fn<NativeImageRoutes["openCommand"]>(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const host = new NativeFxCommandHost(
    { openCommand, recoverCommand: async () => [] },
    "/unused",
    1,
    () => ({})
  );
  const opening = host.request(1, NativeFxCommandHost.open, request);
  const signal = openCommand.mock.calls[0][2]!;
  host.closeCommand({ ...scope, sessionId: "other" });
  expect(signal.aborted).toBe(false);
  await expect(
    host.request(2, NativeFxCommandHost.open, request)
  ).rejects.toThrow("unavailable");
  host.closeCommand({
    sessionId: scope.sessionId,
    turnId: scope.turnId,
    callId: scope.callId,
  });
  expect(signal.aborted).toBe(true);
  const socket = new Socket();
  const closeConnection = vi.fn<Session["connection"]["close"]>(() => {
    socket.destroy();
  });
  const closeSession = vi.fn<Session["close"]>(async () => closeConnection());
  finish({
    connection: {
      socket,
      env: { GRIDA_FX_HOST: "broker:3" },
      close: closeConnection,
    },
    close: closeSession,
  });
  await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  expect(closeConnection).toHaveBeenCalledOnce();
  expect(closeSession).toHaveBeenCalledOnce();
});

it("retains each broker connection until its own native command ends", async () => {
  const sessions = [new Socket(), new Socket()].map((socket) => ({
    connection: {
      socket,
      env: { GRIDA_FX_HOST: "broker:3" as const },
      close: () => socket.destroy(),
    },
    close: vi.fn<Session["close"]>(async () => {
      socket.destroy();
    }),
  }));
  const other = { ...request, callId: "other-operation" };
  const host = new NativeFxCommandHost(
    {
      openCommand: async (command) =>
        sessions[command.callId === scope.callId ? 0 : 1],
      recoverCommand: async () => [],
    },
    "/unused",
    1,
    () => ({})
  );
  const attached = await Promise.all([
    host.request(1, NativeFxCommandHost.open, request),
    host.request(2, NativeFxCommandHost.open, other),
  ]);
  expect(attached).toEqual([{ attached: true }, { attached: true }]);
  const [first, second] = sessions;
  expect(first.connection.socket.destroyed).toBe(false);
  expect(second.connection.socket.destroyed).toBe(false);
  host.closeCommand(request);
  expect(first.connection.socket.destroyed).toBe(true);
  expect(second.connection.socket.destroyed).toBe(false);
  host.close();
  expect(second.connection.socket.destroyed).toBe(true);
  for (const session of sessions) expect(session.close).toHaveBeenCalledOnce();
});

it("checks the exact authored command on the negotiated worker while its lease is active", async () => {
  const socket = new Socket();
  type Check = (command: typeof scope) => Promise<boolean>;
  const nativeCheck = vi.fn<Check>(async () => false);
  nativeCheck.mockResolvedValueOnce(true);
  const openCommand = vi.fn<NativeImageRoutes["openCommand"]>(async () => ({
    connection: {
      socket,
      env: { GRIDA_FX_HOST: "broker:3" },
      close: () => socket.destroy(),
    },
    close: async () => {
      socket.destroy();
    },
  }));
  const host = new NativeFxCommandHost(
    { openCommand, recoverCommand: async () => [] },
    "/unused",
    1,
    () => ({}),
    nativeCheck
  );
  await expect(
    host.request(1, NativeFxCommandHost.open, {
      ...request,
      authored: true,
      imageCall: true,
    })
  ).resolves.toEqual({ attached: true });
  const [, hooks, , authored, imageCall] = openCommand.mock.calls[0]!;
  expect([authored, imageCall]).toEqual([true, true]);
  const check = hooks!.checkAuthoredImageTurn!;
  await expect(check()).resolves.toBe(true);
  await expect(check()).resolves.toBe(false);
  expect(nativeCheck.mock.calls).toEqual([[scope], [scope]]);
  host.closeCommand(request);
  await expect(check()).resolves.toBe(false);
  expect(nativeCheck).toHaveBeenCalledTimes(2);
});

it("ignores authored image claims on legacy workers and on receipt recovery", async () => {
  const openCommand = vi.fn<NativeImageRoutes["openCommand"]>(
    async () => undefined
  );
  const recoverCommand = vi.fn<NativeImageRoutes["recoverCommand"]>(
    async () => []
  );
  const legacyHost = new NativeFxCommandHost(
    { openCommand, recoverCommand },
    "/unused",
    1,
    () => ({})
  );
  const input = { ...request, authored: true, imageCall: true };
  await expect(
    legacyHost.request(1, NativeFxCommandHost.open, input)
  ).rejects.toThrow("unavailable");
  const [, hooks, , authored, imageCall] = openCommand.mock.calls[0]!;
  expect([authored, imageCall]).toEqual([false, false]);
  expect(hooks!.checkAuthoredImageTurn).toBeUndefined();
  const negotiatedHost = new NativeFxCommandHost(
    { openCommand, recoverCommand },
    "/unused",
    1,
    () => ({}),
    async () => true
  );
  await expect(
    negotiatedHost.request(2, NativeFxCommandHost.recover, {
      ...input,
      action: "collect",
    })
  ).resolves.toEqual({ operations: [] });
  expect(
    recoverCommand.mock.calls[0]?.[2]?.checkAuthoredImageTurn
  ).toBeUndefined();
});

it("refuses a captured host that lost funding and rejects malformed recovery requests", async () => {
  const recoverCommand = vi.fn<NativeImageRoutes["recoverCommand"]>(
    async () => []
  );
  const host = new NativeFxCommandHost(
    { openCommand: async () => undefined, recoverCommand },
    "/unused",
    1,
    () => ({})
  );
  await expect(
    host.request(1, NativeFxCommandHost.open, request)
  ).rejects.toThrow("unavailable");
  await expect(
    host.request(2, NativeFxCommandHost.recover, { ...scope, action: "start" })
  ).rejects.toThrow("unavailable");
  expect(recoverCommand).not.toHaveBeenCalled();
  await expect(
    host.request(3, NativeFxCommandHost.recover, {
      ...scope,
      action: "collect",
    })
  ).resolves.toEqual({ operations: [] });
});

it("collects large workflow receipts once and returns their saved paths in bounded status replies", async () => {
  const ids = ["a".repeat(32), "b".repeat(32)];
  const operations = ids.map((id) => ({
    id,
    kind: "workflow" as const,
    status: "ok" as const,
    outputs: Array.from({ length: 100 }, (_, i) => ({
      name: `output${i}`,
      path: `/${"p".repeat(320)}/${id}/${i}.png`,
      mediaType: "image/png" as const,
      id: String(i),
      bytes: 10,
      sha256: "f".repeat(64),
    })),
  }));
  const recoverCommand = vi.fn<NativeImageRoutes["recoverCommand"]>(
    async () => operations
  );
  const host = new NativeFxCommandHost(
    { openCommand: async () => undefined, recoverCommand },
    "/unused",
    1,
    () => ({})
  );
  const request = (action: string, operationId?: string) =>
    host.request(1, NativeFxCommandHost.recover, {
      ...scope,
      action,
      operationId,
    });
  await expect(request("collect")).resolves.toEqual({
    operations: [],
    operationIds: ids,
  });
  for (const operation of operations) {
    const reply = await request("status", operation.id);
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(64 * 1024);
    expect(reply).toMatchObject({
      operations: [
        {
          id: operation.id,
          outputs: operation.outputs.map(({ name, path, mediaType }) => ({
            name,
            path,
            mediaType,
          })),
        },
      ],
    });
  }
  expect(
    recoverCommand.mock.calls.map(([, action, , , id]) => [action, id])
  ).toEqual([
    ["collect", undefined],
    ["status", ids[0]],
    ["status", ids[1]],
  ]);
});
