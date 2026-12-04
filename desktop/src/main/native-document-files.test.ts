// GRIDA-SEC-004 / GRIDA-SEC-014 — exact selection and interrupted save ownership.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { directoryIdentity } from "@grida/daemon/server";
import { expect, it, vi } from "vitest";
import {
  NativeDocumentFiles,
  NativeDocumentIdentityBusy,
} from "./native-document-files";
import {
  WorkspaceWriteUnverified,
  WorkspaceFileWorkers,
} from "./workspace-file-worker";

const resources = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;

it.runIf(process.platform !== "win32")(
  "coalesces chat identity probes while the selected SVG is loading",
  async () => {
    const fixture = await documentFixture();
    const { selected, owner, workers, openOwner } = fixture;
    const files = openOwner();
    const started = Promise.withResolvers<void>();
    const continueRead = Promise.withResolvers<void>();
    const open = workers.openDocument.getMockImplementation()!;
    workers.openDocument.mockImplementationOnce(async (...args) => {
      started.resolve();
      await continueRead.promise;
      return await open(...args);
    });
    let read: ReturnType<typeof files.read> | undefined;
    try {
      const id = await files.register(selected);
      read = files.read(id, owner);
      await started.promise;
      const [first, second] = await Promise.all([
        files.chatIdentity(id, owner),
        files.chatIdentity(id, owner),
      ]);
      expect(second).toBe(first);
      continueRead.resolve();
      expect((await read).content).toContain("<svg>");
    } finally {
      continueRead.resolve();
      await read?.catch(() => {});
      await fixture.close();
    }
  }
);

it("reuses only the selected file and requires another read after navigation", async () => {
  const fixture = await documentFixture();
  const { root, selected, owner, workers, docs } = fixture;
  try {
    const alias = path.join(root, "alias.svg");
    await fs.symlink(selected, alias);
    const id = await docs.register(selected);
    expect(await docs.register(alias)).toBe(id);
    await expect(
      docs.register(path.join(root, "private", "account.grida"))
    ).rejects.toThrow("The selected document is unavailable");
    await expect(docs.write(id, "<svg/>", owner)).rejects.toThrow(
      "Read the document"
    );
    expect(await docs.read(id, owner)).toEqual({
      content: "\uFEFF<svg>𝄞</svg>",
      mtime: 123,
      filename: "drawing.svg",
      display_path: "~/drawing.svg",
    });
    docs.invalidate(id);
    await expect(docs.write(id, "<svg/>", owner)).rejects.toThrow(
      "Read the document"
    );
    expect(workers.saveDocument).not.toHaveBeenCalled();
    docs.release(id);
    await expect(docs.read(id, owner)).rejects.toThrow(
      "The selected document is unavailable"
    );
    expect(await docs.register(alias)).not.toBe(id);
  } finally {
    await fixture.close();
  }
});

it("shares one worker read between overlapping reads of a selection", async () => {
  const fixture = await documentFixture();
  const { selected, docs, owner, workers } = fixture;
  const gate = holdOpens(workers);
  try {
    const id = await docs.register(selected);
    const navigated = new AbortController();
    const abandoned = docs.read(id, { signal: navigated.signal, check() {} });
    const first = docs.read(id, owner);
    const second = docs.read(id, owner);
    await gate.opened(1);
    navigated.abort();
    await expect(abandoned).rejects.toThrow(
      "The selected document is unavailable"
    );
    gate.releaseAll();
    expect((await first).content).toBe("\uFEFF<svg>𝄞</svg>");
    expect((await second).content).toBe("\uFEFF<svg>𝄞</svg>");
    expect(workers.openDocument).toHaveBeenCalledTimes(1);
  } finally {
    gate.releaseAll();
    await fixture.close();
  }
});

it("opens an explicitly reselected replacement without rebinding the old window", async () => {
  const fixture = await documentFixture();
  const { selected, docs, owner, workers } = fixture;
  try {
    const id = await docs.register(selected);
    await docs.read(id, owner);
    await replaceFile(selected, Buffer.from("<svg>replacement</svg>"));
    const [replacement, concurrent] = await Promise.all([
      docs.register(selected),
      docs.register(selected),
    ]);
    expect(replacement).not.toBe(id);
    expect(concurrent).toBe(replacement);
    await expect(docs.write(id, "<svg>unsaved</svg>", owner)).rejects.toThrow(
      "The document changed on disk"
    );
    expect(workers.saveDocument).not.toHaveBeenCalled();
    docs.release(id);
    expect(await docs.register(selected)).toBe(replacement);
    expect(await fs.readFile(selected, "utf8")).toBe("<svg>replacement</svg>");
  } finally {
    await fixture.close();
  }
});

it("refuses an overlapping stale selection without disturbing the replacement grant", async () => {
  const fixture = await documentFixture();
  const { selected, docs, owner } = fixture;
  try {
    const stale = await registrationIdentity(selected);
    await replaceFile(selected, Buffer.from("<svg>replacement</svg>"));
    const current = await registrationIdentity(selected);
    const [replacement, refused] = await Promise.allSettled([
      docs.register(selected, current),
      docs.register(selected, stale),
    ]);
    if (replacement.status !== "fulfilled") throw replacement.reason;
    expect(refused).toMatchObject({
      status: "rejected",
      reason: { message: expect.stringContaining("changed on disk") },
    });
    expect(await docs.register(selected, current)).toBe(replacement.value);
    expect((await docs.read(replacement.value, owner)).filename).toBe(
      "drawing.svg"
    );
  } finally {
    await fixture.close();
  }
});

it("refocuses an original live selection after a replacement and keeps each grant's lifetime", async () => {
  const fixture = await documentFixture();
  const { selected, docs } = fixture;
  try {
    const original = await docs.register(
      selected,
      await registrationIdentity(selected)
    );
    const aside = selected + ".original";
    await fs.rename(selected, aside);
    await fs.writeFile(selected, "<svg>replacement</svg>");
    const replacement = await docs.register(
      selected,
      await registrationIdentity(selected)
    );
    expect(replacement).not.toBe(original);
    await fs.unlink(selected);
    await fs.rename(aside, selected);
    const current = await registrationIdentity(selected);
    expect(await docs.register(selected, current)).toBe(original);
    docs.release(replacement);
    expect(await docs.register(selected, current)).toBe(original);
  } finally {
    await fixture.close();
  }
});

it("keeps a path's active write exclusive across retained document grants", async () => {
  const fixture = await documentFixture();
  const { selected, docs, owner, workers } = fixture;
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  workers.saveDocument.mockImplementationOnce(async (grant, content) => {
    started.resolve();
    await proceed.promise;
    return { mtime: 124, identity: await replaceFile(grant.path, content) };
  });
  let pending: ReturnType<typeof docs.write> | undefined;
  try {
    const first = await docs.register(selected);
    await docs.read(first, owner);
    const aside = selected + ".original";
    await fs.rename(selected, aside);
    await fs.writeFile(selected, "<svg>replacement</svg>");
    const second = await docs.register(selected);
    await docs.read(second, owner);
    await fs.unlink(selected);
    await fs.rename(aside, selected);
    pending = docs.write(first, "<svg>save first</svg>", owner);
    await started.promise;
    await expect(
      docs.write(second, "<svg>save second</svg>", owner)
    ).rejects.toThrow("A document operation is still in progress");
    proceed.resolve();
    await pending;
    expect(await fs.readFile(selected, "utf8")).toBe("<svg>save first</svg>");
  } finally {
    proceed.resolve();
    await pending?.catch(() => {});
    await fixture.close();
  }
});

it("discards a replaced file's in-flight read without releasing the new selection", async () => {
  const fixture = await documentFixture();
  const { selected, docs, owner, workers } = fixture;
  const gate = holdOpens(workers);
  try {
    const id = await docs.register(selected);
    const result = docs.read(id, owner).catch((error: unknown) => error);
    await gate.opened(1);
    await replaceFile(selected, Buffer.from("<svg>replacement</svg>"));
    const replacement = await docs.register(selected);
    docs.release(id);
    gate.releaseAll();
    expect(await result).toMatchObject({
      message: expect.stringContaining("The document changed on disk"),
    });
    expect(await docs.register(selected)).toBe(replacement);
  } finally {
    gate.releaseAll();
    await fixture.close();
  }
});

it("deduplicates a save's own replacement after the write is confirmed", async () => {
  const fixture = await documentFixture();
  const { selected, docs, owner, workers } = fixture;
  const published = Promise.withResolvers<void>();
  const confirm = Promise.withResolvers<void>();
  workers.saveDocument.mockImplementationOnce(async (grant, content) => {
    const identity = await replaceFile(grant.path, content);
    published.resolve();
    await confirm.promise;
    return { mtime: 124, identity };
  });
  try {
    const id = await docs.register(selected);
    await docs.read(id, owner);
    const pending = docs.write(id, "<svg>saved</svg>", owner);
    await published.promise;
    await expect(docs.register(selected)).rejects.toThrow(
      "A document operation is still in progress"
    );
    confirm.resolve();
    await pending;
    expect(await docs.register(selected)).toBe(id);
  } finally {
    confirm.resolve();
    await fixture.close();
  }
});

it("queues first reads beyond the active document limit", async () => {
  const fixture = await documentFixture();
  const { root, docs, owner, workers } = fixture;
  const gate = holdOpens(workers);
  try {
    const ids = [];
    for (const name of ["a.svg", "b.svg", "c.svg"]) {
      const file = path.join(root, name);
      await fs.writeFile(file, "<svg/>");
      ids.push(await docs.register(file));
    }
    const reads = ids.map((id) => docs.read(id, owner));
    await gate.opened(2);
    // The third read waits for a slot instead of failing.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(workers.openDocument).toHaveBeenCalledTimes(2);
    gate.releaseAll();
    const results = await Promise.all(reads);
    expect(results.map((result) => result.filename)).toEqual([
      "a.svg",
      "b.svg",
      "c.svg",
    ]);
    expect(workers.openDocument).toHaveBeenCalledTimes(3);
  } finally {
    gate.releaseAll();
    await fixture.close();
  }
});

it("refuses a read while a save of the same selection is in flight", async () => {
  const fixture = await documentFixture();
  const { selected, docs, owner, workers } = fixture;
  const admitted = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  workers.saveDocument.mockImplementationOnce(async () => {
    admitted.resolve();
    await proceed.promise;
    return {
      mtime: 124,
      identity: { device: "1", inode: "2", birthTimeNs: "3" },
    };
  });
  try {
    const id = await docs.register(selected);
    await docs.read(id, owner);
    const pending = docs.write(id, "<svg/>", owner);
    await admitted.promise;
    await expect(docs.read(id, owner)).rejects.toThrow(
      "A document operation is still in progress"
    );
    proceed.resolve();
    await pending.catch(() => {});
    const reading = docs.read(id, owner);
    await expect(docs.write(id, "<svg/>", owner)).rejects.toThrow(
      "A document operation is still in progress"
    );
    // The fake save reports a new file identity, so only the refusal matters.
    await reading.catch(() => {});
  } finally {
    proceed.resolve();
    await fixture.close();
  }
});

it("holds a closing window's file while the dispatched save remains unverified", async () => {
  const fixture = await documentFixture();
  const { selected, docs, owner, workers } = fixture;
  const admitted = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<never>();
  const exited = Promise.withResolvers<{ code: number | null }>();
  workers.saveDocument.mockImplementationOnce(async () => {
    admitted.resolve();
    return await reply.promise;
  });
  try {
    const id = await docs.register(selected);
    await docs.read(id, owner);
    const pending = docs.write(id, "<svg/>", owner);
    await admitted.promise;
    docs.release(id);
    await expect(docs.register(selected)).rejects.toThrow(
      "A document operation is still in progress"
    );
    reply.reject(new WorkspaceWriteUnverified(exited.promise));
    await expect(pending).rejects.toThrow("The save could not be verified");
    await expect(docs.register(selected)).rejects.toThrow(
      "A document operation is still in progress"
    );
    exited.resolve({ code: null });
    expect(await docs.register(selected)).not.toBe(id);
  } finally {
    await fixture.close();
  }
});

it.runIf(process.platform !== "win32")(
  "keeps the durable chat identity through an atomic save and owner restart",
  async () => {
    const fixture = await documentFixture();
    const { selected, owner, workers, identityDirectory, openOwner } = fixture;
    const files = openOwner();
    try {
      const id = await files.register(selected);
      const key = await files.chatIdentity(id, owner);
      expect(await files.chatIdentity(id, owner)).toBe(key);
      const [receipt] = await fs.readdir(identityDirectory);
      const receiptPath = path.join(identityDirectory, receipt);
      const retained = await fs.readFile(receiptPath, "utf8");
      expect(retained).not.toContain(selected);
      expect(retained).not.toContain("<svg");
      expect((await fs.stat(receiptPath)).mode & 0o777).toBe(0o600);
      await expect(files.register(receiptPath)).rejects.toThrow(
        "The selected document is unavailable"
      );

      await files.read(id, owner);
      const saving = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      workers.saveDocument.mockImplementationOnce(async (grant, content) => {
        saving.resolve();
        await proceed.promise;
        return { mtime: 124, identity: await replaceFile(grant.path, content) };
      });
      const write = files.write(id, "<svg>updated</svg>", owner);
      await saving.promise;
      try {
        await expect(files.chatIdentity(id, owner)).rejects.toBeInstanceOf(
          NativeDocumentIdentityBusy
        );
      } finally {
        proceed.resolve();
      }
      expect(await write).toEqual({
        mtime: 124,
      });
      expect(await files.chatIdentity(id, owner)).toBe(key);
      const nextReceipt = await fs.readFile(receiptPath, "utf8");
      expect(nextReceipt).not.toBe(retained);
      files.release(id);

      const restarted = openOwner();
      const nextId = await restarted.register(selected);
      expect(nextId).not.toBe(id);
      await expect(restarted.chatIdentity(id, owner)).rejects.toThrow(
        "The selected document is unavailable"
      );
      expect(await restarted.chatIdentity(nextId, owner)).toBe(key);
    } finally {
      await fixture.close();
    }
  }
);

it.runIf(process.platform !== "win32")(
  "refuses a changed live selection and gives its reselected replacement a new chat key",
  async () => {
    const fixture = await documentFixture();
    const { selected, owner, openOwner } = fixture;
    const files = openOwner();
    try {
      const id = await files.register(selected);
      const key = await files.chatIdentity(id, owner);
      await replaceFile(selected, Buffer.from("<svg/>"));
      await expect(files.chatIdentity(id, owner)).rejects.toThrow(
        "The document changed on disk"
      );
      files.release(id);
      const restarted = openOwner();
      const next = await restarted.register(selected);
      expect(await restarted.chatIdentity(next, owner)).not.toBe(key);
    } finally {
      await fixture.close();
    }
  }
);

it.runIf(process.platform !== "win32")(
  "does not advance a chat key after an unverified save",
  async () => {
    const fixture = await documentFixture();
    const { selected, owner, workers, openOwner } = fixture;
    const files = openOwner();
    try {
      const id = await files.register(selected);
      const key = await files.chatIdentity(id, owner);
      await files.read(id, owner);
      workers.saveDocument.mockImplementationOnce(async (grant, content) => {
        await replaceFile(grant.path, content);
        throw new WorkspaceWriteUnverified();
      });
      await expect(
        files.write(id, "<svg>unknown</svg>", owner)
      ).rejects.toThrow("The save could not be verified");
      await expect(files.chatIdentity(id, owner)).rejects.toThrow(
        "The document changed on disk"
      );
      files.release(id);
      const restarted = openOwner();
      expect(
        await restarted.chatIdentity(await restarted.register(selected), owner)
      ).not.toBe(key);
    } finally {
      await fixture.close();
    }
  }
);

it.runIf(process.platform !== "win32")(
  "keeps a successful document save when a private identity receipt becomes unsafe",
  async () => {
    const fixture = await documentFixture();
    const { selected, owner, workers, identityDirectory, openOwner } = fixture;
    const files = openOwner();
    try {
      const id = await files.register(selected);
      await files.chatIdentity(id, owner);
      const [receipt] = await fs.readdir(identityDirectory);
      const receiptPath = path.join(identityDirectory, receipt);
      const retained = await fs.readFile(receiptPath, "utf8");
      await fs.chmod(receiptPath, 0o644);
      await files.read(id, owner);
      workers.saveDocument.mockImplementationOnce(async (grant, content) => ({
        mtime: 124,
        identity: await replaceFile(grant.path, content),
      }));
      expect(await files.write(id, "<svg>saved</svg>", owner)).toEqual({
        mtime: 124,
      });
      expect(await fs.readFile(selected, "utf8")).toBe("<svg>saved</svg>");
      await expect(files.chatIdentity(id, owner)).rejects.toThrow(
        "The selected document is unavailable"
      );
      expect(await fs.readFile(receiptPath, "utf8")).toBe(retained);
    } finally {
      await fixture.close();
    }
  }
);

it.runIf(
  Boolean(resources) &&
    process.platform === "darwin" &&
    process.arch === "arm64"
)("reopens the same identity after a confirmed native file save", async () => {
  const fixture = await documentFixture();
  const { root, selected, owner, identityDirectory } = fixture;
  const workers = new WorkspaceFileWorkers(resources!);
  const open = () =>
    new NativeDocumentFiles([], root, workers, identityDirectory);
  try {
    const original = open();
    const originalId = await original.register(selected);
    const key = await original.chatIdentity(originalId, owner);
    original.release(originalId);

    const filesOnly = open();
    const id = await filesOnly.register(selected);
    await filesOnly.read(id, owner);
    await filesOnly.write(
      id,
      "<svg>saved by the native file worker</svg>",
      owner
    );
    filesOnly.release(id);

    const reopened = open();
    const reopenedId = await reopened.register(selected);
    expect(await reopened.chatIdentity(reopenedId, owner)).toBe(key);
    expect((await reopened.read(reopenedId, owner)).content).toBe(
      "<svg>saved by the native file worker</svg>"
    );
  } finally {
    workers.close();
    await fixture.close();
  }
});

it.runIf(
  Boolean(resources) &&
    process.platform === "darwin" &&
    process.arch === "arm64"
)(
  "admits native selected SVG source through 8 MiB with a named oversize error",
  async () => {
    const fixture = await documentFixture();
    const { root, selected, owner } = fixture;
    const workers = new WorkspaceFileWorkers(resources!);
    const docs = new NativeDocumentFiles([], root, workers);
    try {
      const limit = 8 * 1024 * 1024;
      const svg =
        "<svg><!--" +
        " ".repeat(limit - "<svg><!----></svg>".length) +
        "--></svg>";
      await fs.writeFile(selected, svg);
      const id = await docs.register(selected);
      const opened = await docs.read(id, owner);
      expect(opened.content === svg).toBe(true);
      await fs.truncate(selected, limit + 1);
      await expect(docs.read(id, owner)).rejects.toThrow(
        "drawing.svg is 8,388,609 bytes. The SVG limit is 8 MiB."
      );
    } finally {
      workers.close();
      await fixture.close();
    }
  }
);

/** Hold every worker open until released, counting how many started. */
function holdOpens(workers: {
  openDocument: ReturnType<typeof vi.fn<WorkspaceFileWorkers["openDocument"]>>;
}) {
  const open = workers.openDocument.getMockImplementation()!;
  const release = Promise.withResolvers<void>();
  let started = 0;
  const waiters: { count: number; resolve: () => void }[] = [];
  workers.openDocument.mockImplementation(async (...args) => {
    started++;
    for (const waiter of waiters) if (started >= waiter.count) waiter.resolve();
    await release.promise;
    return await open(...args);
  });
  return {
    opened(count: number) {
      if (started >= count) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waiters.push({ count, resolve });
      return promise;
    },
    releaseAll: () => release.resolve(),
  };
}

async function replaceFile(selected: string, content: Buffer) {
  const temporary = selected + ".fixture";
  await fs.writeFile(temporary, content);
  await fs.rename(temporary, selected);
  const metadata = await fs.lstat(selected, { bigint: true });
  return {
    device: String(metadata.dev),
    inode: String(metadata.ino),
    birthTimeNs: String(metadata.birthtimeNs),
  };
}

async function registrationIdentity(filename: string) {
  return {
    identity: directoryIdentity(await fs.lstat(filename, { bigint: true })),
    parentIdentity: directoryIdentity(
      await fs.lstat(path.dirname(filename), { bigint: true })
    ),
  };
}

async function documentFixture() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "grida-document-owner-"))
  );
  const selected = path.join(root, "drawing.svg");
  const protectedRoot = path.join(root, "private");
  const identityDirectory = path.join(root, "document-identities");
  await fs.mkdir(protectedRoot);
  await fs.writeFile(path.join(protectedRoot, "account.grida"), "private");
  await fs.writeFile(selected, "<svg/>");
  const bytes = Buffer.from("\uFEFF<svg>𝄞</svg>");
  const workers = {
    openDocument: vi.fn<WorkspaceFileWorkers["openDocument"]>(async () => ({
      size: bytes.length,
      mtime: 123,
      close: vi.fn<() => Promise<void>>(async () => {}),
      stream: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
    })),
    saveDocument: vi.fn<WorkspaceFileWorkers["saveDocument"]>(async () => ({
      mtime: 124,
      identity: { device: "1", inode: "2", birthTimeNs: "3" },
    })),
  };
  return {
    docs: new NativeDocumentFiles([protectedRoot], root, workers),
    openOwner: () =>
      new NativeDocumentFiles(
        [protectedRoot],
        root,
        workers,
        identityDirectory
      ),
    identityDirectory,
    root,
    selected,
    workers,
    owner: { signal: new AbortController().signal, check: () => {} },
    close: () => fs.rm(root, { recursive: true, force: true }),
  };
}
