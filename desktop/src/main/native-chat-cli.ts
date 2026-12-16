// GRIDA-SEC-004 — explicit local user access inside Main's private chat profile.
// No TCP listener, daemon route, renderer IPC or caller-selected executable.
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import path from "node:path";
import { NativeChatRoutes } from "./native-chat-routes";

const MAX_BYTES = 256 * 1024;
const MAX_CLIENTS = 16;
const REQUEST_MS = 60_000;

type Identity = { dev: bigint; ino: bigint };
type Failure =
  | "invalid_request"
  | "chat_scope_unavailable"
  | "chat_delivery_unconfirmed"
  | "busy";

/** One half-closed JSON line per connection. The private profile and socket
 * modes authorize the local OS user, not an individual program of that user. */
export class NativeChatCli {
  private readonly clients = new Set<Socket>();
  private readonly server = createServer({ allowHalfOpen: true }, (socket) =>
    this.receive(socket)
  );
  private readonly filename: string;
  private parent?: Identity;
  private socket?: Identity;
  private closing?: Promise<void>;

  private constructor(
    private readonly directory: string,
    private readonly route: NativeChatRoutes.Local,
    private readonly uid: bigint
  ) {
    this.filename = path.join(directory, "cli.sock");
  }

  static async start(
    directory: string,
    route: NativeChatRoutes.Local
  ): Promise<NativeChatCli> {
    if (
      (process.platform !== "linux" && process.platform !== "darwin") ||
      !process.geteuid
    )
      throw NativeChatRoutes.unavailable();
    const cli = new NativeChatCli(directory, route, BigInt(process.geteuid()));
    if (
      !path.isAbsolute(directory) ||
      Buffer.byteLength(cli.filename) >
        (process.platform === "darwin" ? 103 : 107)
    )
      throw NativeChatRoutes.unavailable();
    cli.parent = await cli.verifyDirectory();
    if (
      await fs.lstat(cli.filename).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      })
    )
      throw NativeChatRoutes.unavailable();
    // Never unlink a pre-existing endpoint. Refuse even a stale or aliased
    // path instead of taking ownership of somebody else's listener.
    cli.server.listen(cli.filename);
    await once(cli.server, "listening");
    cli.server.on("error", () => void cli.close());
    try {
      const created = await cli.verifySocket(false);
      await fs.chmod(cli.filename, 0o600);
      cli.socket = await cli.verifySocket(true, created);
      return cli;
    } catch (error) {
      await cli.close();
      throw error;
    }
  }

  close(): Promise<void> {
    return (this.closing ??= new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      for (const socket of this.clients) socket.destroy();
    }));
  }

  private async verifyDirectory() {
    const directory = await fs.lstat(this.directory, { bigint: true });
    if (
      !directory.isDirectory() ||
      directory.uid !== this.uid ||
      (directory.mode & 0o7777n) !== 0o700n ||
      !sameFile(directory, this.parent) ||
      (await fs.realpath(this.directory)) !== this.directory
    )
      throw NativeChatRoutes.unavailable();
    return directory;
  }

  private async verifySocket(requireMode = true, expected = this.socket) {
    await this.verifyDirectory();
    const socket = await fs.lstat(this.filename, { bigint: true });
    if (
      !socket.isSocket() ||
      socket.nlink !== 1n ||
      socket.uid !== this.uid ||
      (requireMode && (socket.mode & 0o7777n) !== 0o600n) ||
      !sameFile(socket, expected)
    )
      throw NativeChatRoutes.unavailable();
    return socket;
  }

  private receive(socket: Socket) {
    socket.on("error", () => socket.destroy());
    const finish = (line: string) => {
      socket.setTimeout(5_000, () => socket.destroy());
      socket.end(line, () => socket.destroy());
    };
    if (this.clients.size >= MAX_CLIENTS || !this.socket || this.closing) {
      finish('{"error":"busy"}\n');
      return;
    }
    this.clients.add(socket);
    const controller = new AbortController();
    let dispatched = false;
    const reply = (body: { result: object } | { error: Failure }) => {
      if (controller.signal.aborted || socket.destroyed) return;
      controller.abort();
      const line = JSON.stringify(body) + "\n";
      finish(
        Buffer.byteLength(line) <= 1024 * 1024
          ? line
          : '{"error":"chat_scope_unavailable"}\n'
      );
    };
    const failure = () =>
      reply({
        error: dispatched
          ? "chat_delivery_unconfirmed"
          : "chat_scope_unavailable",
      });
    const deadline = setTimeout(failure, REQUEST_MS);
    const idle = setTimeout(() => reply({ error: "invalid_request" }), 5_000);
    socket.once("close", () => {
      clearTimeout(deadline);
      clearTimeout(idle);
      controller.abort();
      this.clients.delete(socket);
    });
    const data = Buffer.allocUnsafe(MAX_BYTES);
    let length = 0;
    socket.on("data", (chunk: Buffer) => {
      if (controller.signal.aborted) return;
      if (length + chunk.length > MAX_BYTES) {
        reply({ error: "invalid_request" });
        return;
      }
      length += chunk.copy(data, length);
    });
    socket.once("end", () => {
      clearTimeout(idle);
      if (controller.signal.aborted) return;
      let request: NativeChatRoutes.Request;
      try {
        const bytes = data.subarray(0, length);
        if (
          length < 2 ||
          bytes.indexOf(10) !== length - 1 ||
          bytes.includes(13)
        )
          throw new Error("invalid_request");
        const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        request = NativeChatRoutes.local(JSON.parse(json));
      } catch {
        reply({ error: "invalid_request" });
        return;
      }
      void this.verifySocket()
        .then(() => {
          controller.signal.throwIfAborted();
          dispatched = request.kind !== "query";
          return this.route(request, controller.signal);
        })
        .then(async (response) => {
          await this.verifySocket();
          response.check();
          reply({ result: response.result });
        })
        .catch(failure);
    });
  }
}

function sameFile(actual: Identity, expected?: Identity) {
  return (
    !expected || (actual.dev === expected.dev && actual.ino === expected.ino)
  );
}
