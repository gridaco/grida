import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FxHostOperationResult, FxHostSession } from "@grida/fx";
import { expect, it, vi } from "vitest";
import {
  FxChatCommand,
  FxChatJournal,
  FxReconciliationBusy,
} from "./fx-chat-command";
import { NativeChatOutputs } from "./native-chat-outputs";

const scope = {
  sessionId: "chat",
  turnId: "turn",
  toolCallId: "tool",
  callId: "call",
  imageBinding: "f".repeat(64),
};
const first = "a".repeat(32);
const second = "b".repeat(32);

async function openCommand(cleanup: AsyncDisposableStack, ...ids: string[]) {
  const root = await fs.mkdtemp(
    path.join(await fs.realpath(tmpdir()), "grida-fx-recovery-")
  );
  cleanup.defer(() => fs.rm(root, { recursive: true, force: true }));
  const journal = await FxChatJournal.open(root);
  cleanup.defer(() => journal.db.close());
  const command = new FxChatCommand(
    journal,
    scope,
    new NativeChatOutputs(path.join(root, "outputs"))
  );
  journal.db
    .prepare("INSERT INTO commands VALUES(?,?,?,?,?,?,?,?)")
    .run(
      command.authority,
      scope.sessionId,
      scope.turnId,
      scope.toolCallId,
      scope.callId,
      scope.imageBinding,
      "{}",
      "test"
    );
  const insert = journal.db.prepare(
    "INSERT INTO operations(id,authority,kind,plan,ceiling,status) VALUES(?,?,'call','plan',1,'pending')"
  );
  for (const id of ids) insert.run(id, command.authority);
  return command;
}

function result(
  id: string,
  status: FxHostOperationResult["status"]
): FxHostOperationResult {
  return {
    receipt: {
      id,
      kind: "call",
      run: "run",
      invocationId: scope.callId,
      attempt: 1,
      planId: "plan",
      ceilingUsd: 1,
    },
    status,
  };
}

it.skipIf(process.platform === "win32")(
  "reports an outstanding receipt read as busy and allows collection when it finishes",
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const command = await openCommand(cleanup, first);
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<FxHostOperationResult>();
    const status = vi.fn<FxHostSession["status"]>(async () =>
      result(first, "recoverable")
    );
    status.mockImplementationOnce(() => {
      reading.resolve();
      return release.promise;
    });
    const session = {
      status,
      collect: vi
        .fn<FxHostSession["collect"]>()
        .mockResolvedValue(result(first, "failed")),
      deliver: vi.fn<FxHostSession["deliver"]>(),
    };
    const signal = new AbortController().signal;
    const checking = command.recover(session, "status", {}, signal);
    try {
      await reading.promise;
      await expect(
        command.recover(session, "collect", {}, signal)
      ).rejects.toBeInstanceOf(FxReconciliationBusy);
      expect(session.status).toHaveBeenCalledTimes(1);
      expect(session.collect).not.toHaveBeenCalled();
    } finally {
      release.resolve(result(first, "recoverable"));
      await checking;
    }
    await expect(
      command.recover(session, "collect", {}, signal)
    ).resolves.toMatchObject([{ id: first, status: "failed" }]);
    expect(session.collect).toHaveBeenCalledOnce();
  }
);

it.skipIf(process.platform === "win32")(
  "notifies for committed receipt changes even when a later read is cancelled",
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const command = await openCommand(cleanup, first, second);
    const readingSecond = Promise.withResolvers<void>();
    const release = Promise.withResolvers<FxHostOperationResult>();
    const status = vi.fn<FxHostSession["status"]>(async (id) =>
      result(id, id === first ? "recoverable" : "pending")
    );
    status.mockResolvedValueOnce(result(first, "recoverable"));
    status.mockImplementationOnce(() => {
      readingSecond.resolve();
      return release.promise;
    });
    const session = {
      status,
      collect: vi.fn<FxHostSession["collect"]>(),
      deliver: vi.fn<FxHostSession["deliver"]>(),
    };
    const abort = new AbortController();
    const onActivity = vi.fn<() => void>();
    const checking = command.recover(
      session,
      "status",
      { onActivity },
      abort.signal
    );
    try {
      await readingSecond.promise;
      abort.abort();
      await expect(checking).rejects.toBe(abort.signal.reason);
      expect(onActivity).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve(result(second, "failed"));
      // Let the settled SDK operation release its concurrency slot.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await expect(
      command.recover(
        session,
        "status",
        { onActivity },
        new AbortController().signal
      )
    ).resolves.toMatchObject([
      { id: first, status: "recoverable" },
      { id: second, status: "pending" },
    ]);
    expect(onActivity).toHaveBeenCalledTimes(1);
  }
);
