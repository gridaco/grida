import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonServer } from "../../daemon-server";
import {
  createDaemonFixture,
  type DaemonFixture,
} from "../../test/daemon-fixture";
import { DaemonTransport } from "../../transport";
import { directoryIdentity } from "../../workspaces/directory-identity";

describe("standalone documents", () => {
  let fixture: DaemonFixture;
  let daemon: DaemonServer;
  let transport: DaemonTransport.Client;
  let filename: string;
  const original = "<svg>before</svg>";
  const edited = "<svg>edited</svg>";
  const external = "<svg>extern</svg>";

  beforeEach(async () => {
    fixture = await createDaemonFixture("grida-daemon-standalone-");
    const origin = "https://editor.fixture.invalid";
    const password = "test-standalone-file";
    daemon = new DaemonServer({
      password,
      http_access: {
        allowed_origins: [origin],
        allowed_referer_paths: ["/desktop"],
      },
      user_data_path: fixture.user_data_dir,
    });
    await daemon.start({ listen: false });
    transport = new DaemonTransport.Client({
      base_url: "http://daemon.fixture.invalid",
      password,
      origin,
      referer: origin + "/desktop",
      fetch: (resource, init) => daemon.fetch(new Request(resource, init)),
    });
    filename = path.join(fixture.workspace_root, "drawing.svg");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await daemon.stop();
    await fixture.cleanup();
  });

  const select = () =>
    transport.files.register(filename, { requireExisting: true });
  async function open() {
    await fs.writeFile(filename, original);
    const { doc_id } = await select();
    expect((await transport.files.read(doc_id)).content).toBe(original);
    return doc_id;
  }

  it("requires a regular existing selection and still supports a host-created document", async () => {
    await expect(select()).rejects.toMatchObject({
      code: "file-missing",
      status: 404,
    });
    await fs.mkdir(filename);
    await expect(select()).rejects.toMatchObject({
      code: "file-invalid",
      status: 400,
    });
    await fs.rmdir(filename);

    const { doc_id } = await transport.files.register(filename);
    await transport.files.write(doc_id, original);
    expect(await select()).toEqual({ doc_id });
    expect(await fs.readFile(filename, "utf8")).toBe(original);
  });

  it("preserves a same-file edit until the user reads the current disk version", async () => {
    const id = await open();
    await fs.writeFile(filename, external);
    await expect(transport.files.write(id, edited)).rejects.toMatchObject({
      code: "file-changed",
      status: 409,
    });
    expect(await fs.readFile(filename, "utf8")).toBe(external);
    expect((await transport.files.read(id)).content).toBe(external);
    await transport.files.write(id, edited);
    expect(await fs.readFile(filename, "utf8")).toBe(edited);
  });

  it("retains the original grant across replacement and deduplicates its own verified saves", async () => {
    const originalId = await open();
    await transport.files.write(originalId, edited);
    expect(await select()).toEqual({ doc_id: originalId });
    await transport.files.write(originalId, original);
    expect((await transport.files.read(originalId)).content).toBe(original);
    const replaced = filename + ".replacement";
    await fs.writeFile(replaced, external);
    await fs.rename(replaced, filename);
    await expect(
      transport.files.write(originalId, edited)
    ).rejects.toMatchObject({ status: 409, code: "file-changed" });
    expect(await fs.readFile(filename, "utf8")).toBe(external);
    const { doc_id: replacementId } = await select();
    expect(replacementId).not.toBe(originalId);
    expect((await transport.files.read(replacementId)).content).toBe(external);
  });

  it("refuses an overlapping stale selection without disturbing the replacement grant", async () => {
    await open();
    const stale = await registrationIdentity(filename);
    const replacement = filename + ".replacement";
    await fs.writeFile(replacement, external);
    await fs.rename(replacement, filename);
    const current = await registrationIdentity(filename);
    const [opened, refused] = await Promise.allSettled([
      transport.files.register(filename, {
        requireExisting: true,
        expected: current,
      }),
      transport.files.register(filename, {
        requireExisting: true,
        expected: stale,
      }),
    ]);
    if (opened.status !== "fulfilled") throw opened.reason;
    expect(refused).toMatchObject({
      status: "rejected",
      reason: { code: "file-changed", status: 409 },
    });
    expect(await select()).toEqual(opened.value);
    expect((await transport.files.read(opened.value.doc_id)).content).toBe(
      external
    );
  });

  it("reuses the original grant when its file returns after a replacement was opened", async () => {
    const originalId = await open();
    const aside = filename + ".original";
    await fs.rename(filename, aside);
    await fs.writeFile(filename, external);
    const { doc_id: replacementId } = await select();
    expect(replacementId).not.toBe(originalId);
    await fs.unlink(filename);
    await fs.rename(aside, filename);
    expect(await select()).toEqual({ doc_id: originalId });
    expect((await transport.files.read(originalId)).content).toBe(original);
  });

  it("refuses a matching file identity in a different selected parent", async () => {
    await open();
    const expected = await registrationIdentity(filename);
    const parent = path.dirname(filename);
    const aside = parent + ".original";
    await fs.rename(parent, aside);
    await fs.mkdir(parent);
    await fs.rename(path.join(aside, path.basename(filename)), filename);
    await expect(
      transport.files.register(filename, { requireExisting: true, expected })
    ).rejects.toMatchObject({ code: "file-changed", status: 409 });
  });

  it("removes the staged save when the selected file disappears before publication", async () => {
    const id = await open();
    const originalWrite = fs.writeFile;
    vi.spyOn(fs, "writeFile").mockImplementationOnce(async (...args) => {
      await originalWrite(...args);
      await fs.unlink(filename);
    });
    await expect(transport.files.write(id, edited)).rejects.toMatchObject({
      status: 404,
      code: "file-missing",
    });
    expect(await fs.readdir(fixture.workspace_root)).toEqual([]);
    await expect(transport.files.write(id, edited)).rejects.toMatchObject({
      status: 404,
      code: "file-missing",
    });
  });

  it("reuses the original selection after an in-flight save publishes its receipt", async () => {
    const id = await open();
    const originalRename = fs.rename;
    vi.spyOn(fs, "rename").mockImplementationOnce(async (source, target) => {
      await originalRename(source, target);
      await expect(select()).rejects.toMatchObject({
        code: "file-unavailable",
        status: 503,
      });
    });
    await transport.files.write(id, edited);
    expect(await select()).toEqual({ doc_id: id });
  });

  it("does not advance the save receipt when a different file is installed after publication", async () => {
    const id = await open();
    const originalRename = fs.rename;
    vi.spyOn(fs, "rename").mockImplementationOnce(async (source, target) => {
      await originalRename(source, target);
      const replacement = filename + ".replacement";
      await fs.writeFile(replacement, external);
      await originalRename(replacement, filename);
    });
    await expect(transport.files.write(id, edited)).rejects.toMatchObject({
      status: 500,
      code: "save-unverified",
    });
    await expect(transport.files.write(id, edited)).rejects.toMatchObject({
      status: 409,
      code: "file-changed",
    });
    expect(await fs.readFile(filename, "utf8")).toBe(external);
  });
});

async function registrationIdentity(filename: string) {
  return {
    identity: directoryIdentity(await fs.lstat(filename, { bigint: true })),
    parentIdentity: directoryIdentity(
      await fs.lstat(path.dirname(filename), { bigint: true })
    ),
  };
}
