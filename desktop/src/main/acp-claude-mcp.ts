import {
  McpProtocolError,
  ndJsonStream,
  type McpServerStdio,
} from "@agentclientprotocol/sdk/unstable";
import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import type { AcpMcpTools } from "./acp-mcp";

type Call = (
  params: Record<string, unknown>,
  id: string,
  signal: AbortSignal
) => Promise<unknown>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Claude Code versions that use MCP initialize cannot reach the SDK's
 * stateless HTTP bridge. Declare a standard stdio server instead. The OS
 * relay sees only the one-use socket in this launch's private directory. */
export async function claudeStdio(
  scratch: string,
  catalog: Pick<AcpMcpTools, "tools" | "instructions">,
  call?: Call
) {
  const dir = lstatSync(scratch);
  const path = join(scratch, "m-" + randomBytes(12).toString("base64url"));
  if (
    !dir.isDirectory() ||
    dir.uid !== process.getuid?.() ||
    (dir.mode & 0o077) !== 0 ||
    realpathSync(scratch) !== scratch ||
    Buffer.byteLength(path) > 103
  )
    throw new Error("Invalid private Grida tool directory.");
  const declaration: McpServerStdio = {
    name: "grida",
    command: "/usr/bin/nc",
    args: ["-U", path],
    env: [],
  };
  const active = new Map<string | number, AbortController>();
  const ready = Promise.withResolvers<boolean>();
  let socket: Socket | undefined;
  let closed = false;
  const server = createServer((peer) => {
    if (closed || socket) {
      peer.destroy();
      return;
    }
    socket = peer;
    // Closing the listener immediately unlinks the pathname. No replacement
    // client can attach to an active grant or reconnect after its owner exits.
    server.close();
    peer.on("error", dispose);
    peer.on("close", dispose);
    void receive(peer).catch(dispose);
  });
  function dispose() {
    if (closed) return;
    closed = true;
    ready.resolve(false);
    if (server.listening) server.close();
    socket?.destroy();
    for (const controller of active.values()) controller.abort();
    active.clear();
  }

  async function receive(peer: Socket) {
    let received = 0;
    peer.on("data", (chunk: Buffer) => {
      received += chunk.byteLength;
      if (received > 64 * 1024 * 1024) dispose();
    });
    const stream = ndJsonStream(
      Writable.toWeb(peer),
      Readable.toWeb(peer) as ReadableStream<Uint8Array>,
      { maxMessageBytes: 1024 * 1024 }
    );
    const reader = stream.readable.getReader();
    const writer = stream.writable.getWriter();
    let stage: "new" | "initializing" | "ready" | "listed" = "new";
    function notify(method: string, params: Record<string, unknown>) {
      if (method === "notifications/initialized" && stage === "initializing")
        stage = "ready";
      if (method === "notifications/cancelled") {
        const id = params.requestId;
        if (typeof id === "number" || typeof id === "string")
          active.get(id)?.abort();
      }
    }
    async function dispatch(
      method: string,
      params: Record<string, unknown>,
      id: string | number,
      signal: AbortSignal
    ) {
      if (
        method === "initialize" &&
        stage === "new" &&
        typeof params.protocolVersion === "string"
      ) {
        stage = "initializing";
        const offered = params.protocolVersion;
        return {
          protocolVersion: [
            "2024-11-05",
            "2025-03-26",
            "2025-06-18",
            "2025-11-25",
          ].includes(offered)
            ? offered
            : "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "grida", version: "0.0.0" },
          ...(catalog.instructions && { instructions: catalog.instructions }),
        };
      }
      if (method === "ping") return {};
      if (stage === "new" || stage === "initializing")
        throw new McpProtocolError(-32600, "Initialize Grida tools first.");
      if (method === "tools/list") {
        stage = "listed";
        ready.resolve(true);
        return { tools: catalog.tools };
      }
      if (method === "tools/call" && stage === "listed" && call)
        return call(params, JSON.stringify(id), signal);
      throw new McpProtocolError(-32601, "Grida tool unavailable.");
    }
    while (!closed) {
      const { done, value } = await reader.read();
      if (done || closed) break;
      if (
        value.jsonrpc !== "2.0" ||
        !("method" in value) ||
        typeof value.method !== "string"
      )
        break;
      const params = value.params === undefined ? {} : value.params;
      if (!record(params)) break;
      if (!("id" in value)) {
        notify(value.method, params);
        continue;
      }
      const id = value.id;
      if (
        (typeof id !== "string" && typeof id !== "number") ||
        (typeof id === "string"
          ? id.length > 256
          : !Number.isSafeInteger(id)) ||
        active.has(id) ||
        active.size >= 8
      )
        break;
      const controller = new AbortController();
      active.set(id, controller);
      const header = { jsonrpc: "2.0", id } as const;
      void dispatch(value.method, params, id, controller.signal)
        .then(
          (result) => {
            if (!closed && !controller.signal.aborted)
              return writer.write({ ...header, result });
          },
          (reason) => {
            if (closed || controller.signal.aborted) return;
            const error =
              reason instanceof McpProtocolError
                ? { code: reason.code, message: reason.message }
                : { code: -32800, message: "Grida tool request cancelled." };
            return writer.write({ ...header, error });
          }
        )
        .catch(dispose)
        .finally(() => active.delete(id));
    }
    dispose();
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ path, backlog: 1 }, () => {
      server.removeListener("error", reject);
      server.on("error", dispose);
      resolve();
    });
  });
  return {
    declaration,
    dispose,
    async connected() {
      // Discovery precedes any prompt. Don't keep an unclaimed listener
      // available to subprocesses launched by the agent later.
      const timer = setTimeout(dispose, 3000);
      try {
        return (await ready.promise) && !closed;
      } finally {
        clearTimeout(timer);
      }
    },
    get alive() {
      return !closed;
    },
  };
}
