import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, type Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeStdio } from "./acp-claude-mcp";
import { AcpClient, type AcpMcpTools } from "./acp-client";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const finish of cleanup.reverse()) finish();
  cleanup.length = 0;
  vi.useRealTimers();
});

function fixture() {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "acp-"));
  cleanup.push(() => rmSync(scratch, { recursive: true, force: true }));
  return scratch;
}
const tools = [
  {
    name: "inspect",
    description: "Inspect selection",
    inputSchema: { type: "object" },
  },
];
function readFrom(input: Readable) {
  const lines = createInterface({ input })[Symbol.asyncIterator]();
  return async () =>
    JSON.parse((await lines.next()).value!) as {
      id: number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: unknown;
    };
}
async function connectRelay(path: string) {
  const socket = connect(path);
  cleanup.push(() => socket.destroy());
  await once(socket, "connect");
  const read = readFrom(socket);
  const send = (method: string, id?: number, params?: unknown) =>
    socket.write(JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n");
  async function initialize() {
    send("initialize", 1, {
      protocolVersion: "2025-11-25",
      clientInfo: { name: "test", version: "1" },
      capabilities: {},
    });
    expect(await read()).toMatchObject({
      id: 1,
      result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } },
    });
    send("notifications/initialized");
    send("tools/list", 2, {});
    expect(await read()).toEqual({ jsonrpc: "2.0", id: 2, result: { tools } });
  }
  return { socket, read, send, initialize };
}
async function claude() {
  const scratch = fixture();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdio: [PassThrough, PassThrough, PassThrough, null, null] = [
    stdin,
    stdout,
    stderr,
    null,
    null,
  ];
  const child = Object.assign(new ChildProcess(), {
    stdin,
    stdout,
    stderr,
    stdio,
  });
  const client = new AcpClient(child, "claude", () => {}, scratch);
  cleanup.push(() => client.dispose());
  const call = vi
    .fn<AcpMcpTools["call"]>()
    .mockResolvedValue({ content: [{ type: "text", text: "Title" }] });
  const read = readFrom(stdin);
  const reply = (id: number, result: object) =>
    stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  const starting = client.start("/project", undefined, [], { tools, call });
  reply((await read()).id, {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { fork: {} },
      mcpCapabilities: { acp: true },
    },
  });
  const session = await read();
  const {
    mcpServers: [
      {
        args: [, path],
      },
    ],
  } = session.params as { mcpServers: { args: string[] }[] };
  expect(session.params).toEqual({
    cwd: "/project",
    mcpServers: [
      { name: "grida", command: "/usr/bin/nc", args: ["-U", path], env: [] },
    ],
  });
  expect(dirname(path)).toBe(scratch);
  return { client, call, read, reply, starting, path, session };
}

describe.skipIf(process.platform === "win32")(
  "Claude MCP stdio compatibility",
  () => {
    it("accepts one local client and permits only named tool calls during a live prompt", async () => {
      const acp = await claude();
      const relay = await connectRelay(acp.path);
      relay.send("tools/list", 0);
      expect(await relay.read()).toMatchObject({
        id: 0,
        error: { code: -32600 },
      });
      await relay.initialize();
      expect(existsSync(acp.path)).toBe(false);
      acp.reply(acp.session.id, { sessionId: "main" });
      await acp.starting;
      expect(acp.client.hasMcpTools).toBe(true);
      relay.send("tools/call", 3, { name: "inspect" });
      expect(await relay.read()).toMatchObject({
        id: 3,
        error: { code: -32600 },
      });
      const turn = acp.client.prompt("inspect");
      const prompt = await acp.read();
      relay.send("tools/call", 4, { name: "other" });
      expect(await relay.read()).toMatchObject({
        id: 4,
        error: { code: -32602 },
      });
      relay.send("tools/call", 5, { name: "inspect", arguments: {} });
      expect(await relay.read()).toEqual({
        jsonrpc: "2.0",
        id: 5,
        result: { content: [{ type: "text", text: "Title" }], isError: false },
      });
      acp.reply(prompt.id, { stopReason: "end_turn" });
      await turn;
      relay.send("tools/call", 6, { name: "inspect" });
      expect(await relay.read()).toMatchObject({
        id: 6,
        error: { code: -32600 },
      });
      expect(acp.call).toHaveBeenCalledOnce();
      const ended = once(relay.socket, "close");
      acp.client.dispose();
      await ended;
      expect(acp.client.hasMcpTools).toBe(false);
    });

    it("forwards request cancellation and revokes outstanding tools when the relay exits", async () => {
      const acp = await claude();
      const relay = await connectRelay(acp.path);
      await relay.initialize();
      acp.reply(acp.session.id, { sessionId: "main" });
      await acp.starting;
      acp.call.mockImplementation(() => new Promise(() => {}));
      const turn = acp.client.prompt("inspect");
      const prompt = await acp.read();
      relay.send("tools/call", 3, { name: "inspect" });
      await vi.waitFor(() => expect(acp.call).toHaveBeenCalledOnce());
      relay.send("notifications/cancelled", undefined, { requestId: 3 });
      await vi.waitFor(() =>
        expect(acp.call.mock.calls[0][2].aborted).toBe(true)
      );
      relay.send("tools/call", 4, { name: "inspect" });
      await vi.waitFor(() => expect(acp.call).toHaveBeenCalledTimes(2));
      relay.socket.destroy();
      await vi.waitFor(() =>
        expect(acp.call.mock.calls[1][2].aborted).toBe(true)
      );
      expect(acp.client.hasMcpTools).toBe(false);
      acp.reply(prompt.id, { stopReason: "end_turn" });
      await turn;
    });

    it("never lends the source grant to a fork", async () => {
      const acp = await claude();
      const relay = await connectRelay(acp.path);
      await relay.initialize();
      acp.reply(acp.session.id, { sessionId: "main" });
      await acp.starting;
      const branching = acp.client.fork();
      const fork = await acp.read();
      const {
        mcpServers: [
          {
            args: [, path],
          },
        ],
      } = fork.params as { mcpServers: { args: string[] }[] };
      expect(path).not.toBe(acp.path);
      const branch = await connectRelay(path);
      await branch.initialize();
      branch.send("tools/call", 10, { name: "inspect" });
      expect(await branch.read()).toMatchObject({
        id: 10,
        error: { code: -32601 },
      });
      const closed = once(branch.socket, "close");
      acp.reply(fork.id, { sessionId: "branch" });
      await branching;
      await closed;
      expect(acp.call).not.toHaveBeenCalled();
    });

    it("refuses a shared directory and retires an unclaimed socket after the discovery deadline", async () => {
      const dir = fixture();
      await expect(claudeStdio("/tmp", { tools })).rejects.toThrow("private");
      const server = await claudeStdio(dir, { tools });
      cleanup.push(() => server.dispose());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pending = server.connected();
      await vi.advanceTimersByTimeAsync(3000);
      await expect(pending).resolves.toBe(false);
      expect(existsSync(server.declaration.args[1])).toBe(false);
    });
  }
);
