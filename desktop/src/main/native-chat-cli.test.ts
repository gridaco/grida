// GRIDA-SEC-004 — the local user port is opt-in, private and purpose-specific.
import fs from "node:fs/promises";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeChatCli } from "./native-chat-cli";
import type { NativeChatRoutes } from "./native-chat-routes";

const cwd = "/workspace";
const query = { kind: "query", query: { action: "list", limit: 3 } };
const mutation = {
  requestId: "human",
  cwd,
  write: { action: "create", message: "Hi" },
};

describe.skipIf(process.platform === "win32")("local chat socket", () => {
  let cli: NativeChatCli | undefined;
  let directory: string;
  let filename: string;
  const route = vi.fn<NativeChatRoutes.Local>();

  async function prepare() {
    directory = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "gc-")
    );
    filename = path.join(directory, "cli.sock");
    route
      .mockReset()
      .mockResolvedValue({ result: { ok: true }, check: () => {} });
  }

  function exchange(frame: string | Buffer) {
    return new Promise<unknown>((resolve, reject) => {
      const socket = connect(filename, () => socket.end(frame));
      let response = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        response += chunk;
      });
      socket.on("error", reject);
      socket.on("end", () => {
        try {
          expect(response.split("\n")).toHaveLength(2);
          resolve(JSON.parse(response));
        } catch (error) {
          reject(error);
        }
      });
    });
  }
  const line = (request: unknown) =>
    JSON.stringify({ version: 1, cwd, request }) + "\n";

  afterEach(async () => {
    await cli?.close();
    cli = undefined;
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  });

  it("binds only in a private, canonical user directory and preserves existing files", async () => {
    await prepare();
    await fs.chmod(directory, 0o755);
    await expect(NativeChatCli.start(directory, route)).rejects.toThrow(
      "chat_scope_unavailable"
    );
    await fs.chmod(directory, 0o700);
    await fs.symlink(directory, path.join(directory, "alias"));
    await expect(
      NativeChatCli.start(path.join(directory, "alias"), route)
    ).rejects.toThrow("chat_scope_unavailable");
    await fs.writeFile(path.join(directory, "keep"), "original");
    await fs.symlink("keep", filename);
    await expect(NativeChatCli.start(directory, route)).rejects.toThrow(
      "chat_scope_unavailable"
    );
    expect(await fs.readlink(filename)).toBe("keep");
    expect(await fs.readFile(filename, "utf8")).toBe("original");
  });

  it("accepts one complete user request, with no sender, and cleans up on shutdown", async () => {
    await prepare();
    cli = await NativeChatCli.start(directory, route);
    const socket = await fs.lstat(filename);
    expect(socket.isSocket()).toBe(true);
    expect(socket.mode & 0o777).toBe(0o600);
    expect(socket.uid).toBe(process.geteuid!());
    await expect(NativeChatCli.start(directory, route)).rejects.toThrow(
      "chat_scope_unavailable"
    );
    for (const request of [
      query,
      {
        kind: "query",
        query: { action: "status", threadId: "chat", inputId: "first" },
      },
      { kind: "deliver", mutation },
      { kind: "receipt", mutation },
      {
        kind: "deliver",
        mutation: {
          ...mutation,
          write: {
            action: "send",
            threadId: "chat",
            ownerId: "owner",
            message: "Reply",
          },
        },
      },
    ]) {
      expect(await exchange(line(request))).toEqual({ result: { ok: true } });
      expect(route.mock.lastCall?.[0]).toEqual({ cwd, ...request });
    }
    await cli.close();
    await expect(fs.lstat(filename)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects extra frames, invalid encodings, oversized requests and authority-bearing fields before dispatch", async () => {
    await prepare();
    cli = await NativeChatCli.start(directory, route);
    for (const frame of [
      line(query) + line(query),
      line(query).trim(),
      "[]\n",
      '{"version":2}\n',
      Buffer.from([123, 34, 0xff, 34, 125, 10]),
      line({ ...query, caller: {} }),
      line({ kind: "query", query: { action: "read", threadId: "chat" } }),
      line({ kind: "query", query: { action: "list", limit: 33 } }),
      line({ kind: "deliver", mutation: { ...mutation, cwd: "/different" } }),
      line({ kind: "deliver", mutation: { ...mutation, origin: null } }),
      line({
        kind: "deliver",
        mutation: {
          ...mutation,
          write: { ...mutation.write, message: "a\0b" },
        },
      }),
      line({
        kind: "receipt",
        mutation: { ...mutation, defaultSelection: {} },
      }),
      line({
        kind: "deliver",
        mutation: { ...mutation, write: { ...mutation.write, model: "other" } },
      }),
      line({
        kind: "deliver",
        mutation: {
          ...mutation,
          write: { ...mutation.write, message: "가".repeat(11_000) },
        },
      }),
      line({
        kind: "deliver",
        mutation: {
          ...mutation,
          write: { ...mutation.write, message: "x".repeat(256 * 1024) },
        },
      }),
      line({ kind: "answerApproval", decision: "approve_once" }),
    ])
      expect(await exchange(frame)).toEqual({ error: "invalid_request" });
    expect(route).not.toHaveBeenCalled();
  });

  it("bounds pending deliveries and frees capacity when their replies settle", async () => {
    await prepare();
    const held = Promise.withResolvers<NativeChatRoutes.Reply>();
    route.mockImplementation(() => held.promise);
    cli = await NativeChatCli.start(directory, route);
    const frame = line({ kind: "deliver", mutation });
    const pending = Array.from({ length: 16 }, () => exchange(frame));
    try {
      await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(16), {
        timeout: 3_000,
      });
      expect(await exchange(frame)).toEqual({ error: "busy" });
      expect(route).toHaveBeenCalledTimes(16);
    } finally {
      held.resolve({ result: { accepted: true }, check: () => {} });
      await Promise.all(pending);
    }
    expect(await exchange(frame)).toEqual({ result: { accepted: true } });
    expect(route).toHaveBeenCalledTimes(17);
  });

  it("checks custody at dispatch and publication and withholds private diagnostics", async () => {
    await prepare();
    cli = await NativeChatCli.start(directory, route);
    route.mockRejectedValueOnce(new Error("private provider diagnostic"));
    expect(await exchange(line({ kind: "deliver", mutation }))).toEqual({
      error: "chat_delivery_unconfirmed",
    });
    route.mockResolvedValueOnce({
      result: { private: true },
      check() {
        throw new Error("revoked");
      },
    });
    expect(await exchange(line(query))).toEqual({
      error: "chat_scope_unavailable",
    });
    await fs.chmod(filename, 0o666);
    expect(await exchange(line(query))).toEqual({
      error: "chat_scope_unavailable",
    });
    expect(route).toHaveBeenCalledTimes(2);
  });
});
