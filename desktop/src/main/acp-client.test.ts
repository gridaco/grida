import {
  ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import type { AcpMessage } from "../acp-contract";
import { applyReplyText } from "./acp-reply-text";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  McpBindingErrorCode,
  withMcpRequestMeta,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
  AcpClient,
  PromptRejected,
  frameDigest,
  validTool,
  type AcpClientEvent,
  type AcpMcpTools,
} from "./acp-client";

const sessionId = "local-session";
const cwd = "/project";
const clients = new Set<AcpClient>();
afterEach(() => {
  for (const client of clients) client.dispose();
  clients.clear();
  vi.useRealTimers();
});

function models(currentValue: string) {
  return [
    {
      configId: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue,
      options: [
        {
          groupId: "local",
          name: "Local",
          options: [
            { value: "a", name: "Alpha" },
            { value: "b", name: "Beta" },
          ],
        },
      ],
    },
  ];
}

function effort(
  configId: string,
  currentValue: string,
  levels = ["low", "high"]
) {
  return {
    configId,
    name: "Effort",
    type: "select",
    category: "thought_level",
    currentValue,
    options: levels.map((value) => ({ value, name: value.toUpperCase() })),
  };
}

function speed(configId: string, currentValue: string) {
  return {
    configId,
    name: "Fast mode",
    type: "select",
    category: "speed",
    currentValue,
    options: [
      { value: "off", name: "Off" },
      { value: "on", name: "On" },
    ],
  };
}

function permissionMode(currentValue: string, values: string[]) {
  return {
    configId: "mode",
    name: "Mode",
    type: "select",
    category: "mode",
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  };
}

function collaboration(currentValue: string) {
  return {
    configId: "collaboration_mode",
    name: "Collaboration mode",
    type: "select",
    category: "collaboration_mode",
    currentValue,
    options: [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
    ],
  };
}

// Exercise the SDK and NDJSON framing over real byte streams without touching
// a CLI installation or using the user's account.
function peer(
  agent: "claude" | "codex" = "codex",
  beforeSession?: () => Promise<void>
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdio: ChildProcessWithoutNullStreams["stdio"] = [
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
  const events: AcpClientEvent[] = [];
  const client = new AcpClient(
    child,
    agent,
    (event) => events.push(event),
    beforeSession
  );
  clients.add(client);
  const lines = createInterface({ input: stdin })[Symbol.asyncIterator]();
  const read = async () =>
    JSON.parse((await lines.next()).value!) as {
      method?: string;
      id: number;
      params?: unknown;
      result?: unknown;
      error?: { code: number };
    };
  function send(row: object) {
    stdout.write(JSON.stringify({ jsonrpc: "2.0", ...row }) + "\n");
  }
  function update(update: object, id = sessionId) {
    send({ method: "session/update", params: { sessionId: id, update } });
  }
  function finish(
    id: number,
    stopReason = "end_turn",
    messageId = "prompt-" + id
  ) {
    update({ sessionUpdate: "state_update", state: "running" });
    send({ id, result: { messageId } });
    update({ sessionUpdate: "state_update", state: "idle", stopReason });
  }
  function request(id: number, chat = sessionId) {
    send({
      id,
      method: "session/request_permission",
      params: {
        sessionId: chat,
        title: "Edit README",
        subject: { type: "tool_call", toolCall: { toolCallId: "tool" } },
        options: [
          { optionId: "ok", name: "Allow this edit", kind: "allow_once" },
          { optionId: "no", name: "Reject this edit", kind: "reject_once" },
        ],
      },
    });
  }
  async function handshake({
    fork = false,
    mcp = false,
    options = false,
    quota = false,
    image = false,
  } = {}) {
    const initialize = await read();
    expect(initialize).toMatchObject({
      method: "initialize",
      params: {
        protocolVersion: 2,
        capabilities: {
          session: { rewind: {}, promptSuggestions: {} },
          elicitation: { form: {} },
        },
      },
    });
    send({
      id: initialize.id,
      result: {
        protocolVersion: 2,
        info: { name: agent, version: "1.0.0" },
        capabilities: {
          ...(quota && { quota: {} }),
          session: {
            prompt: image ? { image: {} } : {},
            mcp: { http: {}, ...(mcp && { acp: {} }) },
            ...(fork && { fork: {} }),
            ...(options && { options: {} }),
          },
        },
      },
    });
  }
  async function start(configOptions: unknown[] = models("a"), fork = false) {
    const connecting = client.start(cwd);
    await handshake({ fork });
    const create = await read();
    expect(create.method).toBe("session/new");
    expect(create.params).toEqual({ cwd, mcpServers: [] });
    send({ id: create.id, result: { sessionId, configOptions } });
    expect(await connecting).toBe(sessionId);
  }
  async function permission() {
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === "permission")).toBe(true)
    );
    return events.find((event) => event.type === "permission")!.permission;
  }
  return {
    client,
    events,
    read,
    send,
    update,
    finish,
    request,
    start,
    handshake,
    permission,
    stdout,
    child,
  };
}

function text(value: string) {
  return {
    sessionUpdate: "agent_message_chunk",
    messageId: "reply",
    content: { type: "text", text: value },
  };
}

describe("ACP v2 steering", () => {
  const busy = { sessionUpdate: "state_update", state: "running" };
  const idle = {
    sessionUpdate: "state_update",
    state: "idle",
    stopReason: "end_turn",
  };
  const echo = {
    sessionUpdate: "user_message",
    messageId: "correction",
    content: [{ type: "text", text: "blue" }],
  };
  async function working(agent: "claude" | "codex" = "claude") {
    const p = peer(agent);
    expect(p.client.supportsSteering).toBe(false);
    await p.start();
    expect(p.client.supportsSteering).toBe(true);
    const turn = p.client.prompt("edit", "u1");
    const initial = await p.read();
    p.send({ id: initial.id, result: { messageId: "original" } });
    p.update(busy);
    p.update(text("Started"));
    await vi.waitFor(() =>
      expect(p.events.some((e) => e.type === "text")).toBe(true)
    );
    return { ...p, turn, initial };
  }

  it.each(["claude", "codex"] as const)(
    "tracks one concurrent %s prompt through insertion without an extension",
    async (agent) => {
      const p = await working(agent);
      await expect(p.client.steer("stale", "u0")).rejects.toThrow(
        "Cannot steer"
      );
      await expect(p.client.steer(" ", "u1")).rejects.toThrow("96 KiB");
      await expect(p.client.steer("é".repeat(49153), "u1")).rejects.toThrow(
        "96 KiB"
      );
      const steer = p.client.steer("blue", "u1");
      const req = await p.read();
      expect(req).toMatchObject({
        method: "session/prompt",
        params: {
          sessionId,
          idempotencyKey: expect.any(String),
          prompt: [{ type: "text", text: "blue" }],
        },
      });
      expect(
        (req.params as { idempotencyKey: string }).idempotencyKey
      ).not.toBe(
        (p.initial.params as { idempotencyKey: string }).idempotencyKey
      );
      await expect(p.client.steer("duplicate", "u1")).rejects.toThrow(
        "Cannot steer"
      );
      p.update(echo);
      p.update(text("Done"));
      p.update(idle);
      p.send({ id: req.id, result: { messageId: "correction" } });
      expect(await steer).toBe("injected");
      expect(await p.turn).toBe("completed");
      expect(
        p.events.filter((e) => e.type === "text").map((e) => e.text)
      ).toEqual(["Started", "Done"]);
      await expect(p.client.steer("late", "u1")).rejects.toThrow(
        "Cannot steer"
      );
    }
  );

  it("keeps the session and Stop while a late insertion spans two foreground cycles", async () => {
    const p = await working();
    const steer = p.client.steer("blue", "u1");
    const req = await p.read();
    p.update(idle);
    p.send({ id: req.id, result: { messageId: "correction" } });
    expect(await steer).toBe("injected");
    await expect(p.client.prompt("duplicate")).rejects.toThrow("busy");
    p.update(echo);
    p.update(busy);
    p.update(text("Correction"));
    await p.client.cancel();
    expect(await p.read()).toMatchObject({ method: "session/cancel" });
    p.update({ ...idle, stopReason: "cancelled" });
    expect(await p.turn).toBe("cancelled");
    expect(p.events).toContainEqual({ type: "text", text: "Correction" });
  });

  it("returns a refused insertion to its durable queue row and completes the original turn", async () => {
    const p = await working();
    const steer = p.client.steer("blue", "u1");
    const req = await p.read();
    p.update(idle);
    p.send({ id: req.id, error: { code: -32800, message: "private" } });
    expect(await steer).toBe("cancelled");
    expect(await p.turn).toBe("completed");
    expect(JSON.stringify(p.events)).not.toContain("private");
  });

  it("never retries an ambiguous receipt or starts another prompt", async () => {
    const p = await working();
    const steer = p.client.steer("blue", "u1");
    const req = await p.read();
    p.update(echo);
    p.send({ id: req.id, result: { messageId: "other" } });
    await Promise.all([
      expect(steer).rejects.toThrow("Could not confirm steering"),
      expect(p.turn).rejects.toThrow("Could not confirm steering"),
    ]);
    expect(p.client.supportsSteering).toBe(false);
  });

  it("never turns a fresh request into a steer for foreground work observed on resume", async () => {
    const p = peer();
    const resume = p.client.start(cwd, sessionId);
    await p.handshake({ fork: true });
    const req = await p.read();
    p.update({ sessionUpdate: "replay_complete" });
    p.update(busy);
    p.send({ id: req.id, result: {} });
    await resume;
    await expect(p.client.prompt("fresh")).rejects.toThrow("already working");
    await expect(p.client.fork()).rejects.toThrow("already working");
    p.update(idle);
    p.update({ sessionUpdate: "usage_update", used: 10, size: 100 });
    await vi.waitFor(() => expect(p.events.at(-1)?.type).toBe("usage"));
    const turn = p.client.prompt("fresh");
    const prompt = await p.read();
    p.finish(prompt.id);
    await expect(turn).resolves.toBe("completed");
  });

  it("keeps a correction local before the first prompt starts", async () => {
    const p = peer();
    await p.start();
    const turn = p.client.prompt("edit", "u1");
    const first = await p.read();
    expect(await p.client.steer("blue", "u1")).toBe("promptRequired");
    p.finish(first.id);
    await turn;
  });
});

describe("AcpClient", () => {
  it.each([-32602, -32800])(
    "distinguishes pre-insertion refusal %s from an uncertain turn",
    async (code) => {
      const p = peer();
      await p.start();
      const turn = p.client.prompt("draft");
      const { id } = await p.read();
      p.send({ id, error: { code, message: "sensitive detail" } });
      const failure = await turn.catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(PromptRejected);
      expect(failure).toMatchObject({ cancelled: code === -32800 });
      expect(String(failure)).not.toContain("sensitive detail");
    }
  );
  it("applies v2 snapshots and chunks to their original messages including late clears", async () => {
    const p = peer();
    await p.start([]);
    const turn = p.client.prompt("test");
    const req = await p.read();
    const message = (messageId: string, value: string | null) =>
      p.update({
        sessionUpdate: "agent_message",
        messageId,
        content: value === null ? null : [{ type: "text", text: value }],
      });
    p.update(text("Partial"));
    message("reply", "Updated");
    p.update({ sessionUpdate: "agent_message", messageId: "reply" });
    message("next", "Final");
    p.update(text("!"));
    message("reply", null);
    p.finish(req.id);
    await turn;
    const reply: AcpMessage = {
      id: "a",
      text: "",
      tools: [],
      role: "assistant",
    };
    for (const event of p.events)
      if (event.type === "text") applyReplyText(reply, event);
    expect(reply.text).toBe("Final");
    expect(p.events.filter((e) => e.type === "text")).toHaveLength(5);
  });

  it("applies the approval's tool patch before asking and keeps its rationale ephemeral", async () => {
    const p = peer("claude");
    await p.start([]);
    const turn = p.client.prompt("test");
    const req = await p.read();
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      kind: "read",
      name: "Read",
    });
    p.send({
      id: 55,
      method: "session/request_permission",
      params: {
        sessionId,
        title: "Allow read?",
        description: "Inspect the test fixture.",
        options: [{ optionId: "no", name: "Decline", kind: "reject_once" }],
        subject: {
          type: "tool_call",
          toolCall: {
            toolCallId: "t",
            locations: [{ path: cwd + "/one.ts" }],
            rawInput: { file_path: cwd + "/one.ts" },
          },
        },
      },
    });
    const approval = await p.permission();
    expect(approval.description).toBe("Inspect the test fixture.");
    const tools = p.events.filter((e) => e.type === "tool");
    expect(tools).toHaveLength(2);
    expect(tools[1].tool).toMatchObject({
      id: tools[0].tool.id,
      kind: "read",
      locations: [{ path: "one.ts" }],
      report: { kind: "file" },
    });
    expect(p.events.at(-1)?.type).toBe("permission");
    expect(JSON.stringify(tools)).not.toContain("Inspect the test fixture.");
    p.client.answer(approval.id, "no");
    await p.read();
    p.finish(req.id);
    await turn;
  });

  it("keeps context patches per session and counts admitted child calls only once", async () => {
    const p = peer();
    await p.start([]);
    const turn = p.client.prompt("test");
    const req = await p.read();
    const meter = { sessionUpdate: "usage_update" };
    p.update({ ...meter, size: 200 });
    p.update({ ...meter, used: 55 });
    p.update({ ...meter, used: 0 });
    p.update({ ...meter, size: null });
    p.update({ ...meter, used: 22 });
    p.update({ ...meter, size: 120 });
    const count = { sessionUpdate: "token_usage", usage: { totalTokens: 7 } };
    p.update(count, "unrelated");
    p.update(count);
    p.update({
      sessionUpdate: "subagent_update",
      sessionId: "child",
      title: "Research",
      cwd,
      state: { state: "running" },
    });
    p.update(count, "child");
    p.update({ ...meter, size: 999, used: 2 }, "child");
    p.finish(req.id);
    await turn;
    expect(p.events.filter((e) => e.type.startsWith("usage"))).toEqual([
      { type: "usage", used: 55, size: 200 },
      { type: "usage", used: 0, size: 200 },
      { type: "usageCleared" },
      { type: "usage", used: 22, size: 120 },
    ]);
    expect(p.events.findLast((e) => e.type === "tokens")?.usage).toEqual({
      total: 14,
    });
  });

  it("ignores metadata-only session patches and isolates titles by session", async () => {
    const p = peer();
    await p.start([]);
    const info = { sessionUpdate: "session_info_update" };
    p.update({ ...info, title: "Ignore" }, "unrelated");
    p.update({ ...info, title: "Project review" });
    p.update({ ...info, _meta: { opaque: true } });
    p.update({ ...info, title: "untrusted\u202e" });
    p.update({ ...info, title: null });
    await vi.waitFor(() =>
      expect(
        p.events.filter((e) => e.type === "title").map((e) => e.title)
      ).toEqual(["Project review", null])
    );
  });

  it("sends a submitted frame as a separate image block only after negotiation", async () => {
    const p = peer();
    const data = "/9h7Lf/Z";
    expect(p.client.supportsImages).toBe(false);
    const opening = p.client.start(cwd);
    await p.handshake({ image: true });
    const request = await p.read();
    p.send({ id: request.id, result: { sessionId } });
    await opening;
    expect(p.client.supportsImages).toBe(true);
    const sending = p.client.prompt("Frame 22", "local-id", data);
    const prompt = await p.read();
    expect(prompt).toMatchObject({
      method: "session/prompt",
      params: {
        sessionId,
        prompt: [
          { type: "text", text: "Frame 22" },
          { type: "image", mimeType: "image/jpeg", data },
        ],
      },
    });
    p.finish(prompt.id);
    expect(await sending).toBe("completed");
    const other = peer();
    await other.start();
    await expect(
      other.client.prompt("Frame 22", "local-id", data)
    ).rejects.toThrow("cannot receive");
  });

  it("waits for signature verification before opening a session and honors cancellation", async () => {
    const check = Promise.withResolvers<void>();
    const p = peer("claude", () => check.promise);
    const write = vi.spyOn(p.child.stdin, "write");
    const startup = p.client.start(cwd);
    await Promise.resolve();
    expect(write).not.toHaveBeenCalled();
    p.client.dispose();
    check.resolve();
    await expect(startup).rejects.toThrow("The local agent disconnected");
    expect(write).not.toHaveBeenCalled();
  });

  it("rejects an unverified executable before protocol initialization", async () => {
    const p = peer("claude", async () => {
      throw new Error("Signature rejected");
    });
    const write = vi.spyOn(p.child.stdin, "write");
    await expect(p.client.start(cwd)).rejects.toThrow("Signature rejected");
    expect(write).not.toHaveBeenCalled();
  });

  it.each(["codex", "claude"] as const)(
    "reads %s account usage alongside preview without starting a session",
    async (name) => {
      const p = peer(name);
      const preview = p.client.preview(cwd);
      await p.handshake({ options: true, quota: true });
      const quota = await p.read();
      const options = await p.read();
      expect(quota).toMatchObject({ method: "quota/status", params: {} });
      expect(options.method).toBe("session/options");
      p.send({ id: options.id, result: { configOptions: models("a") } });
      expect(await preview).toMatchObject({ models: { selected: "a" } });
      const ready = p.client.pendingQuota;
      expect(ready).toBeDefined();
      expect(p.client.refreshQuota()).toBe(ready);
      const resetsAt = "2038-01-01T10:15:00+03:00";
      p.send({
        id: quota.id,
        result: {
          pools: [
            {
              poolId: "any",
              label: "Account",
              url: "https://example.org",
              description: "private",
              _meta: { secret: "private" },
              meters: [
                {
                  meterId: "one",
                  usedPercent: 0,
                  window: "PT5H",
                  resetsAt,
                  _meta: { secret: "private" },
                },
                { meterId: "cap", used: 12.4, limit: 50, unit: "USD" },
                { meterId: "left", remaining: 0, unit: "credits" },
              ],
            },
          ],
        },
      });
      await ready;
      expect(p.events).toEqual([
        {
          type: "quota",
          quota: {
            pools: [
              {
                poolId: "any",
                label: "Account",
                meters: [
                  {
                    meterId: "one",
                    usedPercent: 0,
                    window: "PT5H",
                    resetsAt: Date.parse(resetsAt),
                  },
                  { meterId: "cap", used: 12.4, limit: 50, unit: "USD" },
                  { meterId: "left", remaining: 0, unit: "credits" },
                ],
              },
            ],
          },
        },
      ]);
      expect(p.child.stdin.readableLength).toBe(0);
    }
  );

  it.each([undefined, sessionId])(
    "loads a connection snapshot after session startup (%s) and accepts complete replacements",
    async (resume) => {
      const p = peer("claude");
      const starting = p.client.start(cwd, resume);
      await p.handshake({ quota: true });
      const create = await p.read();
      expect(create.method).toBe(resume ? "session/resume" : "session/new");
      // Neither new nor restored sessions override the agent's permission
      // mode, available tools, configuration sources or normal MCP settings.
      expect(create.params).toEqual({
        cwd,
        mcpServers: [],
        ...(resume && { sessionId: resume, replayFrom: { type: "start" } }),
      });
      p.send({ id: create.id, result: resume ? {} : { sessionId } });
      expect(await starting).toBe(sessionId);
      const quota = await p.read();
      expect(quota).toMatchObject({ method: "quota/status", params: {} });
      const prompt = p.client.prompt("Continue");
      const sent = await p.read();
      expect(sent.method).toBe("session/prompt");
      p.send({ id: quota.id, result: { pools: [] } });
      const push = (pools: object[]) =>
        p.send({ method: "quota/status_update", params: { pools } });
      const pool = {
        poolId: "account",
        meters: [{ meterId: "window", usedPercent: 34.5 }],
      };
      push([pool]);
      push([]);
      p.finish(sent.id);
      expect(await prompt).toBe("completed");
      expect(p.events.filter((e) => e.type === "quota")).toEqual([
        { type: "quota", quota: { pools: [] } },
        { type: "quota", quota: { pools: [pool] } },
        { type: "quota", quota: { pools: [] } },
      ]);
    }
  );

  it("ignores unadvertised quota pushes even on a live connection", async () => {
    const p = peer();
    await p.start();
    expect(p.client.refreshQuota()).toBeUndefined();
    p.send({ method: "quota/status_update", params: { pools: [] } });
    p.update({ sessionUpdate: "usage_update", used: 1, size: 100 });
    await vi.waitFor(() => expect(p.events.at(-1)?.type).toBe("usage"));
    expect(p.events.some((e) => e.type === "quota")).toBe(false);
  });

  it("bounds a stalled quota read, ignores late results and keeps provider errors out of the chat", async () => {
    const p = peer();
    const pending = p.client.preview(cwd);
    const timeout = new AbortController();
    const spy = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(timeout.signal);
    try {
      await p.handshake({ quota: true });
      const request = await p.read();
      await pending;
      expect(request.method).toBe("quota/status");
      timeout.abort();
      await p.client.pendingQuota;
      expect((await p.read()).method).toBe("$/cancel_request");
      p.send({ id: request.id, result: { pools: [] } });
      const retry = p.client.refreshQuota();
      const second = await p.read();
      p.send({
        id: second.id,
        error: { code: -32000, message: "private detail" },
      });
      await retry;
      expect(p.events).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["claude", "codex"] as const)(
    "previews %s options with no session, tools, prompt or configuration change",
    async (name) => {
      const p = peer(name);
      const pending = p.client.preview(
        cwd,
        name === "claude" ? sessionId : undefined
      );
      await p.handshake({ options: true });
      const request = await p.read();
      expect(request.method).toBe("session/options");
      expect(request.params).toEqual(
        name === "claude" ? { cwd, sessionId } : { cwd }
      );
      p.send({
        id: request.id,
        result: {
          configOptions: [
            ...models("b"),
            effort(name === "claude" ? "effort" : "reasoning_effort", "high"),
            name === "claude"
              ? permissionMode("auto", ["auto", "plan"])
              : permissionMode("agent", ["agent", "read-only"]),
          ],
        },
      });
      expect(await pending).toMatchObject({
        models: { selected: "b" },
        effort: { selected: "high" },
        mode: { selected: name === "claude" ? "auto" : "agent" },
      });
      expect(p.events).toEqual([]);
      await expect(p.client.setChoice("model", "a")).rejects.toThrow("Connect");
      await expect(p.client.prompt("not connected")).rejects.toThrow("Connect");
      expect(p.child.stdin.readableLength).toBe(0);
    }
  );

  it.each([undefined, sessionId])(
    "never opens a chat to preview settings without session/options (%s)",
    async (id) => {
      const p = peer();
      const pending = p.client.preview(cwd, id);
      await p.handshake();
      expect(await pending).toBeUndefined();
      expect(p.child.stdin.readableLength).toBe(0);
    }
  );

  it.each([
    ["Gamma 9", "g"],
    ["g", "g"],
    ["Gamma", undefined],
    ["Best for Gamma 9", undefined],
    ["Other", undefined],
    [undefined, undefined],
  ])(
    "resolves only a unique exact model target for %s without changing its wire ID",
    async (description, id) => {
      const p = peer("claude");
      const options = [
        {
          configId: "model",
          category: "model",
          name: "Model",
          type: "select",
          currentValue: "default",
          options: [
            { value: "default", name: "Default (recommended)", description },
            { value: "g", name: "Gamma 9" },
            { value: "o1", name: "Other" },
            { value: "o2", name: "Other" },
          ],
        },
      ];
      await p.start(options);
      const update = p.events[0];
      if (update?.type !== "models") throw new Error("Missing picker");
      expect(update.models.selected).toBe("default");
      expect(update.models.resolvedDefaultId).toBe(id);
      expect(update.models.options[0]).toEqual({
        id: "default",
        name: "Default",
      });
      // Selecting a different model sends exactly that provider's id.
      const changing = p.client.setChoice("model", "o1");
      const request = await p.read();
      expect(request.params).toEqual({
        sessionId,
        configId: "model",
        type: "id",
        value: "o1",
      });
      p.send({
        id: request.id,
        result: { configOptions: [{ ...options[0], currentValue: "o1" }] },
      });
      await changing;
      expect(p.events.at(-1)).toMatchObject({ models: { selected: "o1" } });
    }
  );

  it("passes plain follow-ups only from the current session, including a late or empty set", async () => {
    const p = peer("claude");
    await p.start();
    const update = {
      sessionUpdate: "prompt_suggestions_update",
      suggestions: ["Continue", "/clear", "Continue"].map((value) => ({
        prompt: [{ type: "text", text: value }],
      })),
    };
    p.update(update, "elsewhere");
    p.update(update);
    p.update({ ...update, suggestions: [] });
    await vi.waitFor(() =>
      expect(p.events.filter((e) => e.type === "suggestions")).toEqual([
        { type: "suggestions", suggestions: ["Continue"] },
        { type: "suggestions", suggestions: [] },
      ])
    );
  });

  it("withdraws writes when Claude enters Plan on the current session", async () => {
    const p = peer("claude");
    const config = (mode: string) => [permissionMode(mode, ["auto", "plan"])];
    await p.start(config("auto"));
    const update = {
      sessionUpdate: "config_option_update",
      configOptions: config("plan"),
    };
    const pending = p.client.prompt("Plan this change");
    const request = await p.read();
    p.update(update, "other");
    p.update(update);
    p.update(update);
    p.update({ ...update, configOptions: config("auto") });
    p.finish(request.id);
    await pending;
    expect(
      p.events.filter((event) => event.type === "planStarted")
    ).toHaveLength(1);
    expect(
      p.events
        .filter((event) => event.type === "models")
        .map((event) => event.mode?.selected)
    ).toEqual(["auto", "plan", "plan", "auto"]);
  });

  it("keeps one session for consecutive prompts, projects only current text and merges partial tool updates", async () => {
    const p = peer();
    await p.start();
    const first = p.client.prompt("hello");
    const prompt = await p.read();
    expect(prompt).toMatchObject({
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "hello" }] },
    });
    await expect(p.client.prompt("concurrent")).rejects.toThrow("busy");
    await expect(p.client.setChoice("model", "b")).rejects.toThrow("busy");
    p.update(text("foreign"), "other");
    p.update(text("Checking "));
    p.update({ ...text("private"), sessionUpdate: "agent_thought_chunk" });
    p.update(text("the docs."));
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "tool",
      title: "Read file",
      status: "in_progress",
    });
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "tool",
      status: "completed",
    });
    p.finish(prompt.id);
    expect(await first).toBe("completed");
    expect(p.events.slice(1)).toEqual([
      { type: "text", text: "Checking " },
      { type: "text", text: "the docs." },
      {
        type: "tool",
        tool: {
          id: expect.any(String),
          title: "Read file",
          status: "in_progress",
        },
      },
      {
        type: "tool",
        tool: {
          id: expect.any(String),
          title: "Read file",
          status: "completed",
        },
      },
    ]);
    const second = p.client.prompt("next");
    const next = await p.read();
    expect(next).toMatchObject({
      method: "session/prompt",
      params: { sessionId },
    });
    p.finish(next.id);
    expect(await second).toBe("completed");
  });

  it.each(["acknowledgement", "idle"])(
    "waits for both insertion and the session outcome when %s arrives first",
    async (first) => {
      const p = peer();
      await p.start([]);
      const turn = p.client.prompt("Hello");
      const { id, params } = await p.read();
      expect(params).toMatchObject({ idempotencyKey: expect.any(String) });
      const ack = () => p.send({ id, result: { messageId: "inserted" } });
      const idle = () =>
        p.update({
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn",
        });
      const [early, late] = first === "idle" ? [idle, ack] : [ack, idle];
      p.update({ sessionUpdate: "state_update", state: "running" });
      early();
      p.update({ sessionUpdate: "usage_update", used: 1, size: 100 });
      await vi.waitFor(() => expect(p.events.at(-1)?.type).toBe("usage"));
      await expect(p.client.prompt("Too early")).rejects.toThrow("busy");
      late();
      await expect(turn).resolves.toBe("completed");
    }
  );

  it("merges omitted file and diff fields, clears null snapshots and drops raw tool data", async () => {
    const p = peer();
    await p.start();
    const turn = p.client.prompt("edit");
    const prompt = await p.read();
    const toolCallId = "sensitive-wire-id";
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId,
      title: "Write /project/sensitive-file",
      kind: "edit",
      locations: [
        {
          path: "/project/src/demo.ts",
          line: 9,
          _meta: { private: "sensitive-meta" },
        },
        { path: "/project/src/demo.ts", line: 9 },
      ],
      rawInput: { source: "sensitive-input" },
      rawOutput: "sensitive-output",
      content: [
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/project/src/demo.ts" }],
          patch: {
            format: "git_patch",
            text: "@@ -1 +1,2 @@\n-before\n+after\n+two\n",
          },
        },
        {
          type: "diff",
          changes: [{ operation: "add", path: "/project/src/new.ts" }],
          patch: { format: "git_patch", text: "@@ -0,0 +1 @@\n+new\n" },
        },
        {
          type: "content",
          content: { type: "text", text: "sensitive-output" },
        },
        {
          type: "content",
          content: {
            type: "image",
            data: "c2Vuc2l0aXZl",
            mimeType: "image/png",
          },
        },
      ],
    });
    const update = { sessionUpdate: "tool_call_update", toolCallId };
    p.update({ ...update, status: "in_progress" });
    p.update({ ...update, locations: [{ path: "/project/README.md" }] });
    p.update({ ...update, content: null });
    p.update({ ...update, locations: null });
    p.update({ ...update, locations: [], status: "completed" });
    p.finish(prompt.id);
    await turn;
    const tools = p.events.filter((e) => e.type === "tool").map((e) => e.tool);
    expect(JSON.stringify(tools)).not.toMatch(
      /sensitive|c2Vuc2l0aXZl|\/project\//
    );
    const base = { id: tools[0].id, title: "Edit file", kind: "edit" };
    const detail = "2 diffs · 1 → 3 lines";
    const paths = [{ path: "src/demo.ts" }, { path: "src/new.ts" }];
    const locations = [{ ...paths[0], line: 9 }, paths[1]];
    const readme = { path: "README.md" };
    expect(tools).toEqual([
      { ...base, status: "pending", locations, detail },
      { ...base, status: "in_progress", locations, detail },
      { ...base, status: "in_progress", locations: [readme, ...paths], detail },
      { ...base, status: "in_progress", locations: [readme] },
      { ...base, status: "in_progress" },
      { ...base, status: "completed" },
    ]);
    expect(tools.every(validTool)).toBe(true);
  });

  it("limits display paths to bounded workspace labels and drops command lines, credentials and URLs", async () => {
    const p = peer();
    await p.start();
    const turn = p.client.prompt("check");
    const prompt = await p.read();
    const allowed = Array.from({ length: 10 }, (_, index) => ({
      path: "docs/Section " + index + ".md",
      line: index + 1,
    }));
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd",
      kind: "execute",
      title: "curl -u user:password https://private.invalid/",
      locations: [
        ...[
          "/project-other/cert",
          "../outside",
          "/project/foo/../escape",
          "/project/.env",
          "/project/.ssh/id_rsa",
          "/project/credentials.json",
          "/project/secret.pem",
          "/project/private-key.p12",
          "/project/Bearer abc",
          "/project/a?query",
          "/project/a\nb",
          "/project/a\u202Eb",
          "https://private.invalid",
          "x".repeat(257),
        ].map((path) => ({ path })),
        ...allowed,
      ],
    });
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "fetch",
      kind: "fetch",
      title: "https://private.invalid/secret",
    });
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "custom",
      title: "sensitive",
    });
    p.finish(prompt.id);
    await turn;
    const tools = p.events.filter((e) => e.type === "tool").map((e) => e.tool);
    expect(tools).toEqual([
      {
        id: expect.any(String),
        title: "Run command",
        kind: "execute",
        locations: allowed.slice(0, 8),
        status: "pending",
      },
      {
        id: expect.any(String),
        title: "Fetch",
        kind: "fetch",
        status: "pending",
      },
      { id: expect.any(String), title: "Tool", status: "pending" },
    ]);
  });

  it("restores legacy rows but rejects arbitrary tool data, unsafe paths and invalid kinds in local history", () => {
    const row = {
      id: "tool",
      title: "Read README.md",
      status: "completed" as const,
    };
    expect(validTool(row)).toBe(true);
    expect(
      validTool({
        ...row,
        kind: "read",
        locations: [{ path: "README.md", line: 1 }],
      })
    ).toBe(true);
    for (const invalid of [
      { kind: "constructor" },
      { detail: "raw result" },
      { rawInput: "private" },
      { locations: [{ path: "../escape" }] },
      { locations: [{ path: "/outside" }] },
      { locations: [{ path: "secret.pem" }] },
      { locations: [{ path: "a", line: 0 }] },
      { locations: [{ path: "a", rawOutput: "private" }] },
      { locations: Array(9).fill({ path: "a" }) },
    ])
      expect(
        validTool({ ...row, ...invalid } as Parameters<typeof validTool>[0])
      ).toBe(false);
  });

  it("separates progress from answers without splitting streamed text within one message", async () => {
    const p = peer();
    await p.start();
    const turn = p.client.prompt("read");
    const prompt = await p.read();
    p.update(text("Checking."));
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "read",
      title: "Read",
    });
    p.update({ ...text("Fi"), messageId: "result" });
    p.update({ ...text("le."), messageId: "result" });
    p.update({ ...text("Done."), messageId: "summary" });
    p.finish(prompt.id);
    await turn;
    expect(
      p.events.map((e) => (e.type === "text" ? e.text : "")).join("")
    ).toBe("Checking.\n\nFile.\n\nDone.");
  });

  it("only selects a model offered by this peer and reports its confirmed selection", async () => {
    const p = peer("claude");
    await p.start();
    expect(p.events[0]).toEqual({
      type: "models",
      models: {
        selected: "a",
        options: [
          { id: "a", name: "Alpha" },
          { id: "b", name: "Beta" },
        ],
      },
    });
    await expect(p.client.setChoice("model", "unknown")).rejects.toThrow(
      "unavailable"
    );
    const selecting = p.client.setChoice("model", "b");
    const request = await p.read();
    expect(request).toMatchObject({
      method: "session/set_config_option",
      params: { sessionId, configId: "model", type: "id", value: "b" },
    });
    await expect(p.client.prompt("wait")).rejects.toThrow("busy");
    p.send({ id: request.id, result: { configOptions: models("b") } });
    await selecting;
    expect(p.events.at(-1)).toMatchObject({
      type: "models",
      models: { selected: "b" },
    });
  });

  it.each([
    ["codex", "reasoning_effort", "fast-mode", "ultra"],
    ["claude", "effort", "fast", "default"],
  ] as const)(
    "sets only offered %s effort and speed, waiting for confirmation",
    async (agent, effortId, speedId, level) => {
      const p = peer(agent);
      const config = (e: string, s: string) => [
        ...models("a"),
        effort(effortId, e, ["low", level]),
        speed(speedId, s),
      ];
      await p.start(config("low", "off"));
      expect(p.events[0]).toMatchObject({
        type: "models",
        effort: {
          selected: "low",
          options: [
            { id: "low", name: "LOW" },
            { id: level, name: level.toUpperCase() },
          ],
        },
        speed: {
          selected: "off",
          options: [
            { id: "off", name: "Off" },
            { id: "on", name: "On" },
          ],
        },
      });
      await expect(p.client.setChoice("effort", "medium")).rejects.toThrow(
        "unavailable"
      );
      await expect(p.client.setChoice("speed", "fast")).rejects.toThrow(
        "unavailable"
      );
      await p.client.setChoice("speed", "off");
      const changing = p.client.setChoice("effort", level);
      const request = await p.read();
      expect(request).toMatchObject({
        method: "session/set_config_option",
        params: { sessionId, configId: effortId, type: "id", value: level },
      });
      await expect(p.client.setChoice("model", "b")).rejects.toThrow("busy");
      await expect(p.client.setChoice("speed", "on")).rejects.toThrow("busy");
      expect(p.events).toHaveLength(1);
      p.send({
        id: request.id,
        result: { configOptions: config(level, "off") },
      });
      await changing;
      const enable = p.client.setChoice("speed", "on");
      const next = await p.read();
      expect(next).toMatchObject({
        method: "session/set_config_option",
        params: { sessionId, configId: speedId, type: "id", value: "on" },
      });
      p.send({ id: next.id, result: { configOptions: config(level, "on") } });
      await enable;
      expect(p.events.at(-1)).toMatchObject({
        type: "models",
        effort: { selected: level },
        speed: { selected: "on" },
      });
    }
  );

  it("changes only Claude's advertised Ultracode option and forgets it on withdrawal", async () => {
    const setting = (value: string) => ({
      ...speed("ultracode", value),
      category: "model_config",
    });
    const p = peer("claude");
    await p.start([setting("off")]);
    expect(p.events[0]).toMatchObject({ ultracode: { selected: "off" } });
    await expect(p.client.setChoice("ultracode", "auto")).rejects.toThrow(
      "unavailable"
    );
    const enable = p.client.setChoice("ultracode", "on");
    const request = await p.read();
    expect(request).toMatchObject({
      method: "session/set_config_option",
      params: { sessionId, configId: "ultracode", type: "id", value: "on" },
    });
    p.send({ id: request.id, result: { configOptions: [setting("on")] } });
    await enable;
    expect(p.events.at(-1)).toMatchObject({ ultracode: { selected: "on" } });
    const disable = p.client.setChoice("ultracode", "off");
    p.send({ id: (await p.read()).id, result: { configOptions: [] } });
    await expect(disable).rejects.toThrow("confirm");
    await expect(p.client.setChoice("ultracode", "on")).rejects.toThrow(
      "unavailable"
    );
    const codex = peer();
    await codex.start([setting("off")]);
    await expect(codex.client.setChoice("ultracode", "on")).rejects.toThrow(
      "unavailable"
    );
  });

  it.each([
    ["claude", "default", "auto"],
    ["codex", "workspace-write", "agent"],
  ] as const)(
    "reads and changes %s permissions independently of model and collaboration mode",
    async (name, from, to) => {
      const p = peer(name);
      const config = (selected: string) => [
        ...models("a"),
        permissionMode(selected, [from, to]),
        collaboration("plan"),
      ];
      await p.start(config(from));
      expect(p.events.at(-1)).toMatchObject({ mode: { selected: from } });
      await expect(p.client.setChoice("mode", "anything")).rejects.toThrow(
        "unavailable"
      );
      await p.client.setChoice("mode", from);
      const request = p.client.setChoice("mode", to);
      const change = await p.read();
      expect(change).toMatchObject({
        method: "session/set_config_option",
        params: { sessionId, configId: "mode", type: "id", value: to },
      });
      await expect(p.client.prompt("hold")).rejects.toThrow("busy");
      p.send({ id: change.id, result: { configOptions: config(to) } });
      await request;
      expect(p.events.at(-1)).toMatchObject({
        models: { selected: "a" },
        mode: { selected: to },
        ...(name === "codex" && { plan: { selected: "plan" } }),
      });
      expect("plan" in p.events.at(-1)!).toBe(name === "codex");
      p.update(
        { sessionUpdate: "config_option_update", configOptions: config(from) },
        "retired"
      );
      p.update({ sessionUpdate: "config_option_update", configOptions: [] });
      await vi.waitFor(() =>
        expect(p.events.at(-1)).toEqual({
          type: "models",
          models: { selected: "", options: [] },
        })
      );
      expect(p.events).toHaveLength(3);
      await expect(p.client.setChoice("mode", to)).rejects.toThrow(
        "unavailable"
      );
    }
  );

  it("uses Codex’s grouped permission profiles with their descriptions and exact IDs", async () => {
    const p = peer();
    const profile = "permission-profile:custom";
    const config = (currentValue: string) => [
      {
        ...permissionMode(currentValue, []),
        options: [
          {
            groupId: "sandbox-modes",
            name: "Sandbox Modes",
            options: [{ value: "read-only", name: "Read-only" }],
          },
          {
            groupId: "permission-profiles",
            name: "Permission Profiles",
            options: [
              {
                value: profile,
                name: "custom",
                description: "Scoped workspace",
              },
            ],
          },
        ],
      },
    ];
    await p.start(config("read-only"));
    expect(p.events[0]).toMatchObject({
      mode: {
        selected: "read-only",
        options: [
          { id: "read-only", name: "Read-only" },
          { id: profile, name: "custom", description: "Scoped workspace" },
        ],
      },
    });
    const change = p.client.setChoice("mode", profile);
    const request = await p.read();
    expect(request.params).toEqual({
      sessionId,
      configId: "mode",
      type: "id",
      value: profile,
    });
    p.send({ id: request.id, result: { configOptions: config(profile) } });
    await change;
    expect(p.events.at(-1)).toMatchObject({ mode: { selected: profile } });
  });

  it("reports Claude's actual mode when Auto falls back to accepting edits", async () => {
    const p = peer("claude");
    const config = (selected: string) => [
      permissionMode(selected, ["default", "auto", "acceptEdits"]),
    ];
    await p.start(config("default"));
    const change = p.client.setChoice("mode", "auto");
    p.send({
      id: (await p.read()).id,
      result: { configOptions: config("acceptEdits") },
    });
    await expect(change).rejects.toThrow("did not confirm");
    expect(p.events.at(-1)).toMatchObject({
      mode: { selected: "acceptEdits" },
    });
  });

  it.each([
    ["codex", "read-only"],
    ["claude", "plan"],
  ] as const)(
    "keeps %s in %s when another advertised permission mode is unknown",
    async (name, selected) => {
      const p = peer(name);
      await p.start([permissionMode(selected, [selected, "future-mode"])]);
      expect(p.events.at(-1)).toMatchObject({
        type: "models",
        mode: { selected, options: [{ id: selected, name: selected }] },
      });
      await expect(p.client.setChoice("mode", "future-mode")).rejects.toThrow(
        "unavailable"
      );
    }
  );

  it("rejects miscategorized, ambiguous, malformed or foreign permission modes", async () => {
    const mode = permissionMode("agent", ["agent", "workspace-write"]);
    for (const invalid of [
      [{ ...mode, configId: "permissions" }],
      [{ ...mode, category: "collaboration_mode" }],
      [mode, mode],
      [permissionMode("agent", ["agent", "agent"])],
      [permissionMode("auto", ["auto", "bypassPermissions"])],
      [permissionMode("permission-profile:", ["permission-profile:"])],
      [
        permissionMode("permission-profile::reserved", [
          "permission-profile::reserved",
        ]),
      ],
      [
        {
          ...mode,
          options: [
            { value: "agent", name: "Auto", description: "bad\nlabel" },
          ],
        },
      ],
    ]) {
      const p = peer();
      await p.start([...models("a"), ...invalid]);
      expect(p.events[0]).not.toHaveProperty("mode");
      await expect(p.client.setChoice("mode", "agent")).rejects.toThrow(
        "unavailable"
      );
    }
    const claude = peer("claude");
    await claude.start([mode]);
    await expect(
      claude.client.setChoice("mode", "workspace-write")
    ).rejects.toThrow("unavailable");
  });

  it("changes only Codex collaboration mode and follows confirmation or withdrawal", async () => {
    const p = peer();
    const mode = {
      ...collaboration("default"),
      configId: "mode",
      category: "mode",
    };
    await p.start([mode, collaboration("default")]);
    expect(p.events[0]).toMatchObject({
      type: "models",
      plan: {
        selected: "default",
        options: [
          { id: "default", name: "Default" },
          { id: "plan", name: "Plan" },
        ],
      },
    });
    await expect(p.client.setChoice("plan", "auto")).rejects.toThrow(
      "unavailable"
    );
    await p.client.setChoice("plan", "default");
    const enabling = p.client.setChoice("plan", "plan");
    const request = await p.read();
    expect(request.method).toBe("session/set_config_option");
    expect(request.params).toEqual({
      sessionId,
      configId: "collaboration_mode",
      type: "id",
      value: "plan",
    });
    await expect(p.client.prompt("wait")).rejects.toThrow("busy");
    p.send({
      id: request.id,
      result: { configOptions: [mode, collaboration("plan")] },
    });
    await enabling;
    expect(p.events.at(-1)).toMatchObject({ plan: { selected: "plan" } });
    const disabling = p.client.setChoice("plan", "default");
    const next = await p.read();
    expect(next.params).toEqual({
      sessionId,
      configId: "collaboration_mode",
      type: "id",
      value: "default",
    });
    p.send({
      id: next.id,
      result: { configOptions: [mode, collaboration("plan")] },
    });
    await expect(disabling).rejects.toThrow("did not confirm");
    expect(p.events.at(-1)).toMatchObject({ plan: { selected: "plan" } });
    p.update({ sessionUpdate: "config_option_update", configOptions: [mode] });
    await vi.waitFor(() =>
      expect(p.events.at(-1)).toEqual({
        type: "models",
        models: { selected: "", options: [] },
      })
    );
    await expect(p.client.setChoice("plan", "default")).rejects.toThrow(
      "unavailable"
    );
  });

  it("rejects Claude and any Codex setting outside the collaboration allowlist", async () => {
    const option = collaboration("default");
    const claude = peer("claude");
    await claude.start([option]);
    expect(claude.events).toEqual([]);
    await expect(claude.client.setChoice("plan", "plan")).rejects.toThrow(
      "unavailable"
    );
    for (const invalid of [
      { ...option, configId: "mode" },
      { ...option, category: "mode" },
      { ...option, category: null },
      {
        ...option,
        options: [...option.options, { value: "bypass", name: "Bypass" }],
      },
    ]) {
      const codex = peer();
      await codex.start([invalid]);
      expect(codex.events).toEqual([]);
      await expect(codex.client.setChoice("plan", "plan")).rejects.toThrow(
        "unavailable"
      );
    }
  });

  it("replaces all pickers on model change and current-session option updates", async () => {
    const p = peer();
    await p.start([
      ...models("a"),
      effort("reasoning_effort", "low"),
      speed("fast-mode", "off"),
    ]);
    const change = p.client.setChoice("model", "b");
    const request = await p.read();
    const configOptions = [
      ...models("b"),
      effort("reasoning_effort", "medium", ["medium", "new-level"]),
    ];
    p.send({ id: request.id, result: { configOptions } });
    await change;
    expect(p.events.at(-1)).not.toHaveProperty("speed");
    await expect(p.client.setChoice("speed", "on")).rejects.toThrow(
      "unavailable"
    );
    await expect(p.client.setChoice("effort", "low")).rejects.toThrow(
      "unavailable"
    );
    const selection = p.client.setChoice("effort", "new-level");
    const next = await p.read();
    expect(next.params).toMatchObject({
      configId: "reasoning_effort",
      type: "id",
      value: "new-level",
    });
    p.send({ id: next.id, result: { configOptions } });
    await expect(selection).rejects.toThrow("did not confirm");
    expect(p.events.at(-1)).toMatchObject({ effort: { selected: "medium" } });

    p.update(
      { sessionUpdate: "config_option_update", configOptions: models("a") },
      "foreign"
    );
    p.update({
      sessionUpdate: "config_option_update",
      configOptions: [speed("fast-mode", "on")],
    });
    await vi.waitFor(() =>
      expect(p.events.at(-1)).toEqual({
        type: "models",
        models: { selected: "", options: [] },
        speed: {
          selected: "on",
          options: [
            { id: "off", name: "Off" },
            { id: "on", name: "On" },
          ],
        },
      })
    );
    expect(p.events).toHaveLength(4);
    await expect(p.client.setChoice("model", "a")).rejects.toThrow(
      "unavailable"
    );
    await expect(p.client.setChoice("effort", "new-level")).rejects.toThrow(
      "unavailable"
    );
  });

  it("keeps unrelated modes, permissions, model configuration and other adapters' ids off the wire", async () => {
    const p = peer();
    await p.start([
      { ...models("a")[0], configId: "permissions" },
      { ...models("a")[0], category: "mode" },
      { ...effort("reasoning_effort", "low"), category: "model_config" },
      effort("effort", "low"),
      speed("fast", "off"),
      { ...speed("fast-mode", "off"), category: "mode" },
    ]);
    expect(p.events).toEqual([]);
    await expect(p.client.setChoice("model", "b")).rejects.toThrow(
      "unavailable"
    );
    await expect(p.client.setChoice("effort", "high")).rejects.toThrow(
      "unavailable"
    );
    await expect(p.client.setChoice("speed", "on")).rejects.toThrow(
      "unavailable"
    );
  });

  it("ignores malformed, duplicated and ambiguous selections without losing valid pickers", async () => {
    const p = peer("claude");
    await p.start([
      ...models("a"),
      effort("effort", "low", ["low", "low"]),
      speed("fast", "on"),
      speed("fast", "off"),
    ]);
    expect(p.events[0]).not.toHaveProperty("effort");
    expect(p.events[0]).not.toHaveProperty("speed");
    const change = p.client.setChoice("model", "b");
    const request = await p.read();
    p.send({
      id: request.id,
      result: {
        configOptions: [
          { ...models("b")[0], options: [null] },
          effort("effort", "missing"),
          {
            ...speed("fast", "off"),
            options: [
              { value: "off", name: "Off" },
              { value: "turbo", name: "Turbo" },
            ],
          },
        ],
      },
    });
    await expect(change).rejects.toThrow("did not confirm");
    expect(p.events.at(-1)).toEqual({
      type: "models",
      models: { selected: "", options: [] },
    });
  });

  it("closes the connection if a setting change times out", async () => {
    const p = peer();
    await p.start([effort("reasoning_effort", "low")]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const change = p.client.setChoice("effort", "high");
    await p.read();
    await Promise.all([
      expect(change).rejects.toThrow("effort change timed out"),
      vi.advanceTimersByTimeAsync(15000),
    ]);
    expect(p.events.at(-1)).toMatchObject({ type: "disconnected" });
    await expect(p.client.setChoice("effort", "high")).rejects.toThrow(
      "Connect"
    );
  });

  it("requires negotiated fork support and keeps the original conversation open", async () => {
    const unsupported = peer();
    await unsupported.start();
    expect(unsupported.client.canFork).toBe(false);
    await expect(unsupported.client.fork()).rejects.toThrow("does not support");

    const p = peer();
    await p.start([], true);
    expect(p.client.canFork).toBe(true);
    await expect(p.client.fork("unannounced")).rejects.toThrow("unavailable");
    const branch = p.client.fork();
    const request = await p.read();
    expect(request.method).toBe("session/fork");
    expect(request.params).toEqual({ sessionId, cwd, mcpServers: [] });
    await expect(p.client.prompt("busy")).rejects.toThrow("busy");
    await expect(p.client.fork()).rejects.toThrow("busy");
    p.update(text("branch history"), "new-chat");
    p.send({
      id: request.id,
      result: { sessionId: "new-chat", configOptions: models("b") },
    });
    await expect(branch).resolves.toBe("new-chat");
    expect(p.events).toEqual([]);
    const turn = p.client.prompt("source");
    const prompt = await p.read();
    expect(prompt.params).toMatchObject({ sessionId });
    await expect(p.client.fork()).rejects.toThrow("busy");
    p.finish(prompt.id);
    await turn;
  });

  function point(
    messageId: string,
    cursorId: string,
    capabilities: object = { fork: {}, rewind: {} }
  ) {
    return {
      sessionUpdate: "cursor_update",
      cursorId,
      anchor: { type: "user_message", position: "before", messageId },
      capabilities,
    };
  }

  it.each(["codex", "claude"] as const)(
    "uses %s insertion receipts and requires a matching rewind confirmation",
    async (agent) => {
      const p = peer(agent);
      await p.start([], true);
      for (const id of ["one", "two", "three"]) {
        const turn = p.client.prompt(id, "local-" + id);
        const sent = await p.read();
        p.update({
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "cancelled",
        });
        p.update({ sessionUpdate: "state_update", state: "running" });
        p.update(point("remote-" + id, id));
        p.send({ id: sent.id, result: { messageId: "remote-" + id } });
        await expect(p.client.rewind(id)).rejects.toThrow("busy");
        p.update(text("ok"));
        p.update({
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn",
        });
        expect(await turn).toBe("completed");
      }
      p.update({
        ...point("remote-three", "end"),
        anchor: {
          type: "agent_message",
          position: "after",
          messageId: "answer",
        },
      });
      p.update({
        sessionUpdate: "cursor_update",
        cursorId: "one",
        capabilities: { rewind: {} },
      });
      await vi.waitFor(() =>
        expect(
          p.events.findLast((e) => e.type === "forkPoints")?.points
        ).toHaveLength(2)
      );
      await expect(p.client.fork("one")).rejects.toThrow("unavailable");
      await expect(p.client.rewind("end")).rejects.toThrow("no longer");
      const cut = p.client.rewind("two");
      const req = await p.read();
      expect(req).toMatchObject({
        method: "session/rewind",
        params: { sessionId, cursorId: "two" },
      });
      await expect(p.client.prompt("too soon")).rejects.toThrow("busy");
      p.update({ sessionUpdate: "session_rewound", cursorId: "two" });
      p.send({ id: req.id, result: {} });
      await cut;
      expect(
        p.events.findLast((e) => e.type === "rewindPoints")?.points
      ).toEqual([{ before: "local-one", cursorId: "one" }]);
      await expect(p.client.rewind("three")).rejects.toThrow("no longer");
      const next = p.client.prompt("replacement", "replacement");
      const prompt = await p.read();
      expect(prompt.params).toMatchObject({
        sessionId,
        prompt: [{ type: "text", text: "replacement" }],
      });
      p.finish(prompt.id);
      await next;
    }
  );

  it.each([
    "refused",
    "busy",
    "unknown error",
    "missing",
    "mismatched",
    "lost",
  ] as const)(
    "distinguishes %s rewind confirmation from success",
    async (outcome) => {
      const p = peer();
      await p.start([]);
      const turn = p.client.prompt("one", "local");
      const sent = await p.read();
      p.update(point("remote", "one", { rewind: {} }));
      p.finish(sent.id, "end_turn", "remote");
      await turn;
      const cut = p.client.rewind("one");
      const req = await p.read();
      if (outcome === "mismatched")
        p.update({ sessionUpdate: "session_rewound", cursorId: "other" });
      if (outcome === "lost") p.stdout.end();
      else if (outcome === "refused")
        p.send({ id: req.id, error: { code: -32602, message: "untrusted" } });
      else if (outcome === "busy" || outcome === "unknown error")
        p.send({
          id: req.id,
          error: {
            code: -32603,
            data: { sessionId },
            message:
              outcome === "busy"
                ? `Internal error: Session ${sessionId} was not rewound: busy`
                : "Internal error: unknown",
          },
        });
      else p.send({ id: req.id, result: {} });
      await expect(cut).rejects.toThrow(
        outcome === "refused"
          ? "no longer"
          : outcome === "busy"
            ? "unchanged"
            : "could not confirm the edit"
      );
      if (outcome === "refused" || outcome === "busy") return;
      await expect(p.client.prompt("never replay")).rejects.toThrow("Connect");
    }
  );

  it.each([
    "matching",
    "superseded",
    "mismatched",
    "incomplete",
    "missing frame",
    "changed frame",
    "missing replay end",
  ] as const)(
    "verifies the entire %s replay before publishing history actions",
    async (history) => {
      const p = peer("claude");
      const start = p.client.start(cwd, sessionId, [
        { id: "one", text: "one", frameDigest: frameDigest("/9h7Lf/Z") },
        { id: "two", text: "two" },
      ]);
      await p.handshake({ fork: true });
      const request = await p.read();
      expect(request).toMatchObject({
        method: "session/resume",
        params: { sessionId, replayFrom: { type: "start" } },
      });
      p.update({
        sessionUpdate: "user_message",
        messageId: "first",
        content: [
          { type: "text", text: history === "mismatched" ? "bad" : "one" },
        ],
      });
      if (history !== "missing frame")
        p.update({
          sessionUpdate: "user_message_chunk",
          messageId: "first",
          content: {
            type: "image",
            mimeType: "image/jpeg",
            data: history === "changed frame" ? "/9h4Lf/Z" : "/9h7Lf/Z",
          },
        });
      p.update(text("replayed answer"));
      p.update(
        {
          sessionUpdate: "user_message",
          messageId: "child",
          content: [{ type: "text", text: "child" }],
        },
        "subagent"
      );
      p.update({
        sessionUpdate: "user_message",
        messageId: "second",
        content: [],
      });
      for (const value of history === "incomplete" ? ["tw"] : ["tw", "o"])
        p.update({
          sessionUpdate: "user_message_chunk",
          messageId: "second",
          content: { type: "text", text: value },
        });
      p.update({ sessionUpdate: "user_message", messageId: "first" });
      if (history === "superseded")
        p.update({
          sessionUpdate: "user_message",
          messageId: "second",
          content: [{ type: "text", text: "changed" }],
        });
      if (history === "matching")
        p.update({
          sessionUpdate: "user_message",
          messageId: "second",
          content: [{ type: "text", text: "two" }],
        });
      p.update(point("second", "cursor"));
      if (history !== "missing replay end")
        p.update({ sessionUpdate: "replay_complete" });
      p.update({ sessionUpdate: "state_update", state: "idle" });
      p.send({ id: request.id, result: {} });
      await start;
      const expected =
        history === "matching" ? [{ before: "two", cursorId: "cursor" }] : [];
      expect(
        p.events.findLast((e) => e.type === "rewindPoints")?.points
      ).toEqual(expected);
      expect(p.events.findLast((e) => e.type === "forkPoints")?.points).toEqual(
        expected
      );
      expect(p.events.some((e) => e.type === "text")).toBe(false);
      expect(p.client.canFork).toBe(expected.length > 0);
      if (expected.length) return;
      await expect(p.client.fork()).rejects.toThrow(
        "does not support branching"
      );
      await expect(p.client.rewind("cursor")).rejects.toThrow("no longer");
    }
  );

  it("requires a distinct fork receipt and closes on timeout without retry", async () => {
    const p = peer();
    await p.start([], true);
    const first = p.client.fork();
    p.send({ id: (await p.read()).id, result: { sessionId } });
    await expect(first).rejects.toThrow("did not confirm");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const hanging = p.client.fork();
    await p.read();
    await Promise.all([
      expect(hanging).rejects.toThrow("timed out"),
      vi.advanceTimersByTimeAsync(30_000),
    ]);
    expect(p.client.canFork).toBe(false);
    expect(p.events.at(-1)).toMatchObject({ type: "disconnected" });
  });

  it("projects bounded context and command metadata only for the active session", async () => {
    const p = peer();
    await p.start([]);
    const usage = { sessionUpdate: "usage_update", used: 10, size: 1000 };
    p.update(usage, "other");
    p.update({ ...usage, size: 0 });
    p.update({ ...usage, used: 1001 });
    p.update({ ...usage, cost: { amount: 1, currency: "USD" } });
    p.update({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        {
          type: "command",
          name: "review",
          description: "Read\nchanges",
          input: {
            type: "text",
            hint: "this branch",
            _meta: { private: true },
          },
        },
        { type: "command", name: "review", description: "duplicate" },
        {
          type: "skill",
          name: "$skill",
          description: "x".repeat(600),
          _meta: { path: "private" },
        },
        { type: "command", name: "plugin:go", description: "Run" },
        { type: "command", name: "space command", description: "Ignore" },
        { type: "command", name: "/bad", description: "Ignore" },
      ],
    });
    p.update({
      sessionUpdate: "available_commands_update",
      availableCommands: [],
    });
    await vi.waitFor(() =>
      expect(p.events).toEqual([
        { type: "usage", used: 10, size: 1000 },
        {
          type: "commands",
          commands: [
            {
              name: "review",
              description: "Read changes",
              hint: "this branch",
            },
            { name: "$skill", description: "x".repeat(512) },
            { name: "plugin:go", description: "Run" },
          ],
        },
        { type: "commands", commands: [] },
      ])
    );
  });

  it("loads exactly the requested session without appending replay to local history", async () => {
    const p = peer();
    const connecting = p.client.start(cwd, sessionId);
    await p.handshake();
    const load = await p.read();
    expect(load).toMatchObject({
      method: "session/resume",
      params: { sessionId, cwd, mcpServers: [], replayFrom: { type: "start" } },
    });
    p.update(text("history"));
    p.update({ sessionUpdate: "replay_complete" });
    p.send({ id: load.id, result: {} });
    await expect(connecting).resolves.toBe(sessionId);
    expect(p.events).toEqual([
      { type: "forkPoints", points: [] },
      { type: "rewindPoints", points: [] },
    ]);
  });

  it("does not fall back to a fresh session if the adapter cannot load one", async () => {
    const p = peer();
    const connecting = p.client.start(cwd, sessionId);
    await p.handshake();
    const resume = await p.read();
    expect(resume.method).toBe("session/resume");
    p.send({ id: resume.id, error: { code: -32601, message: "Unsupported" } });
    await expect(connecting).rejects.toThrow("Could not reopen");
    expect(p.child.stdin.readableLength).toBe(0);
  });

  it("binds a permission reply to its exact request, offered option, active session and turn", async () => {
    const p = peer();
    await p.start();
    const turn = p.client.prompt("edit");
    const prompt = await p.read();
    p.request(40, "other");
    expect(await p.read()).toMatchObject({
      id: 40,
      result: { outcome: { outcome: "cancelled" } },
    });
    p.send({
      id: 41,
      method: "fs/read_text_file",
      params: { sessionId, path: "/etc/hosts" },
    });
    expect(await p.read()).toMatchObject({ id: 41, error: { code: -32601 } });
    p.request(42);
    const review = await p.permission();
    expect(review.title).toBe("Edit README");
    expect(() => p.client.answer(review.id, "other")).toThrow("unavailable");
    p.client.answer(review.id, "ok");
    expect(await p.read()).toMatchObject({
      id: 42,
      result: { outcome: { outcome: "selected", optionId: "ok" } },
    });
    expect(() => p.client.answer(review.id, "ok")).toThrow("unavailable");
    expect(p.events.at(-1)).toEqual({
      type: "permissionClosed",
      id: review.id,
    });
    p.finish(prompt.id);
    expect(await turn).toBe("completed");
  });

  const planBypass = {
    optionId: "exit-plan-bypass",
    name: "Yes, and bypass permissions",
    kind: "allow_always",
  };
  const planDefault = {
    optionId: "exit-plan-default",
    name: "Yes, manually approve edits",
    kind: "allow_once",
  };
  const keepPlanning = {
    optionId: "reject",
    name: "No, keep planning",
    kind: "reject_once",
  };

  it("keeps Claude plan approval and refusal available without offering or accepting a session bypass", async () => {
    const p = peer("claude");
    await p.start();
    const turn = p.client.prompt("plan");
    const prompt = await p.read();
    const auto = {
      optionId: "exit-plan-auto",
      name: "Yes, and use auto mode",
      kind: "allow_always",
    };
    p.send({
      id: 56,
      method: "session/request_permission",
      params: {
        sessionId,
        title: "Approve Plan",
        subject: { type: "tool_call", toolCall: { toolCallId: "plan" } },
        options: [planBypass, auto, planDefault, keepPlanning],
      },
    });
    const review = await p.permission();
    expect(review.options.map((option) => option.id)).toEqual([
      "exit-plan-auto",
      "exit-plan-default",
      "reject",
    ]);
    expect(() => p.client.answer(review.id, "exit-plan-bypass")).toThrow(
      "unavailable"
    );
    p.client.answer(review.id, "exit-plan-auto");
    expect(await p.read()).toMatchObject({
      id: 56,
      result: { outcome: { outcome: "selected", optionId: "exit-plan-auto" } },
    });
    p.finish(prompt.id);
    await turn;
  });

  it("cancels Claude plan bypass requests without a safe decline and preserves a lone refusal", async () => {
    const p = peer("claude");
    await p.start();
    const turn = p.client.prompt("plan");
    const prompt = await p.read();
    const request = (id: number, options: (typeof planBypass)[]) =>
      p.send({
        id,
        method: "session/request_permission",
        params: {
          sessionId,
          title: "Approve Plan",
          subject: { type: "tool_call", toolCall: { toolCallId: "plan" } },
          options,
        },
      });
    request(57, [planBypass]);
    request(58, [planBypass, planDefault]);
    for (const id of [57, 58]) {
      expect(await p.read()).toMatchObject({
        id,
        result: { outcome: { outcome: "cancelled" } },
      });
    }
    expect(p.events.some((e) => e.type === "permission")).toBe(false);
    request(59, [planBypass, keepPlanning]);
    const review = await p.permission();
    expect(review.options).toEqual([
      { id: "reject", label: "No, keep planning", kind: "reject_once" },
    ]);
    p.client.answer(review.id, "reject");
    expect(await p.read()).toMatchObject({
      id: 59,
      result: { outcome: { outcome: "selected", optionId: "reject" } },
    });
    p.finish(prompt.id);
    await turn;
  });

  it("keeps the specific consent request separate from the retained action label", async () => {
    const p = peer();
    await p.start();
    const turn = p.client.prompt("run");
    const prompt = await p.read();
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd",
      kind: "execute",
      title: "Run pnpm test?",
    });
    p.send({
      id: 55,
      method: "session/request_permission",
      params: {
        sessionId,
        title: "Run pnpm test?",
        subject: { type: "tool_call", toolCall: { toolCallId: "cmd" } },
        options: [{ optionId: "no", name: "Reject", kind: "reject_once" }],
      },
    });
    const review = await p.permission();
    expect(review.title).toBe("Run pnpm test?");
    expect(p.events.find((e) => e.type === "tool")?.tool.title).toBe(
      "Run command"
    );
    p.client.answer(review.id, "no");
    expect(await p.read()).toMatchObject({
      id: 55,
      result: { outcome: { outcome: "selected", optionId: "no" } },
    });
    p.finish(prompt.id);
    await turn;
  });

  it("cancels pending permission requests and awaits the stop reason", async () => {
    const p = peer();
    await p.start();
    const turn = p.client.prompt("edit");
    const prompt = await p.read();
    p.request(44);
    const review = await p.permission();
    await p.client.cancel();
    const replies = [await p.read(), await p.read()];
    expect(replies).toContainEqual(
      expect.objectContaining({
        method: "session/cancel",
        params: { sessionId },
      })
    );
    expect(replies).toContainEqual(
      expect.objectContaining({
        id: 44,
        result: { outcome: { outcome: "cancelled" } },
      })
    );
    expect(() => p.client.answer(review.id, "ok")).toThrow("unavailable");
    p.finish(prompt.id, "cancelled");
    expect(await turn).toBe("cancelled");
  });

  it.each([
    ["codex", "Sign in with codex login in a terminal, then reconnect."],
    [
      "claude",
      "Claude couldn’t use your sign-in. Check your Claude account in Terminal.",
    ],
  ] as const)(
    "explains %s auth refusals without forwarding details or assuming a missing Keychain login",
    async (agent, message) => {
      const p = peer(agent);
      const connecting = p.client.start(cwd);
      await p.handshake();
      const request = await p.read();
      p.send({
        id: request.id,
        error: { code: -32000, message: "raw sensitive details" },
      });
      await expect(connecting).rejects.toMatchObject({ message });
    }
  );

  it("closes the session when the agent fails to confirm cancellation", async () => {
    const p = peer();
    await p.start();
    const turn = p.client.prompt("edit");
    await p.read();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await p.client.cancel();
    await Promise.all([
      expect(turn).rejects.toThrow("did not confirm Stop"),
      vi.advanceTimersByTimeAsync(5000),
    ]);
    expect(p.events.at(-1)).toMatchObject({ type: "disconnected" });
  });

  it("lets the peer withdraw a pending review before a stale click", async () => {
    const p = peer();
    await p.start();
    const turn = p.client.prompt("edit");
    const request = await p.read();
    p.request(64);
    const review = await p.permission();
    p.send({ method: "$/cancel_request", params: { requestId: 64 } });
    await vi.waitFor(() =>
      expect(p.events.at(-1)).toEqual({
        type: "permissionClosed",
        id: review.id,
      })
    );
    expect(() => p.client.answer(review.id, "ok")).toThrow("unavailable");
    p.finish(request.id);
    expect(await turn).toBe("completed");
  });

  it("limits startup even when the peer never responds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const p = peer();
    const connecting = p.client.start(cwd);
    await p.read();
    await Promise.all([
      expect(connecting).rejects.toThrow("timed out"),
      vi.advanceTimersByTimeAsync(30000),
    ]);
  });

  it("reports adapter exit even if a descendant holds the pipes open", async () => {
    const p = peer();
    await p.start();
    const turn = p.client.prompt("edit");
    await p.read();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    p.child.emit("exit", 1, null);
    await Promise.all([
      expect(turn).rejects.toThrow("disconnected"),
      vi.advanceTimersByTimeAsync(1000),
    ]);
  });

  it("keeps an accepted prompt when authentication fails during the turn", async () => {
    const p = peer("claude");
    await p.start();
    const turn = p.client.prompt("edit");
    const { id } = await p.read();
    p.update({ sessionUpdate: "state_update", state: "running" });
    p.send({ id, result: { messageId: "accepted" } });
    p.update({
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "error",
      error: { code: -32000, message: "private credentials" },
    });
    expect(await turn).toEqual({
      failed:
        "Claude couldn’t use your sign-in. Check your Claude account in Terminal.",
    });
  });

  it.each(["refusal", "max_turn_requests", "max_tokens", "error"])(
    "keeps %s distinct from an interrupted connection",
    async (stopReason) => {
      const p = peer();
      await p.start();
      const turn = p.client.prompt("edit");
      const { id } = await p.read();
      p.finish(id, stopReason);
      expect(await turn).toMatchObject({ failed: expect.any(String) });
    }
  );

  it.each(["eof", "oversize"])(
    "rejects uncertain turns on %s and never retries",
    async (failure) => {
      const p = peer();
      await p.start();
      const turn = p.client.prompt("edit");
      await p.read();
      if (failure === "eof") p.stdout.end();
      else p.stdout.write(Buffer.alloc(20 * 1024 * 1024 + 1, 65));
      await expect(turn).rejects.toThrow("disconnected");
      expect(p.events.at(-1)).toMatchObject({ type: "disconnected" });
      await expect(p.client.prompt("again")).rejects.toThrow("Connect");
    }
  );
});

const source = {
  name: "inspect_canvas",
  description: "Inspect this canvas",
  inputSchema: { type: "object", properties: { id: { type: "string" } } },
};
const instructions = "Use Grida to inspect the current canvas.";

function toolHost() {
  const call = vi.fn<AcpMcpTools["call"]>().mockResolvedValue({
    content: [
      { type: "text", text: "Current canvas" },
      { type: "image", mimeType: "image/png", data: "AQID" },
    ],
    structuredContent: { id: "canvas" },
  });
  return { tools: [source], instructions, call };
}

function declaration(params: unknown) {
  const { mcpServers } = params as { mcpServers: { serverId: string }[] };
  expect(mcpServers).toEqual([
    { type: "acp", name: "grida", serverId: expect.any(String) },
  ]);
  return mcpServers[0].serverId;
}

function mcpRequest(
  p: ReturnType<typeof peer>,
  serverId: string,
  id: number,
  method = "tools/call",
  session?: string,
  params?: Record<string, unknown>
) {
  p.send({
    id,
    method: "mcp/message",
    params: {
      serverId,
      requestId: "request-" + id,
      method,
      sessionId: session,
      params: withMcpRequestMeta(
        params ??
          (method === "tools/call"
            ? { name: source.name, arguments: { id: "canvas" } }
            : {})
      ),
    },
  });
}

async function withTools(agent: "codex" | "claude" = "codex", resume?: string) {
  const p = peer(agent);
  const host = toolHost();
  const connecting = p.client.start(cwd, resume, [], host);
  await p.handshake({ fork: true, mcp: true });
  const setup = await p.read();
  expect(setup.method).toBe(resume ? "session/resume" : "session/new");
  const serverId = declaration(setup.params);
  p.send({ id: setup.id, result: resume ? {} : { sessionId } });
  await connecting;
  return { ...p, serverId, host };
}

describe("Grida MCP over ACP", () => {
  it("keeps only local advertised MCP names in safe card titles", async () => {
    const p = await withTools();
    const turn = p.client.prompt("inspect");
    const prompt = await p.read();
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "a",
      title: "mcp.grida.inspect_canvas",
    });
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "b",
      name: "mcp__grida__inspect_canvas",
      title: "Inspect sensitive canvas",
    });
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "b",
      status: "completed",
    });
    p.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "c",
      title: "mcp.grida.unadvertised",
    });
    p.finish(prompt.id);
    await turn;
    expect(
      p.events.filter((e) => e.type === "tool").map((e) => e.tool.title)
    ).toEqual([
      "mcp.grida.inspect_canvas",
      "mcp__grida__inspect_canvas",
      "mcp__grida__inspect_canvas",
      "Tool",
    ]);
  });

  it("declares no server when the peer only offers HTTP", async () => {
    const p = peer();
    const host = toolHost();
    const started = p.client.start(cwd, undefined, [], host);
    await p.handshake();
    const setup = await p.read();
    expect(setup.params).toEqual({ cwd, mcpServers: [] });
    p.send({ id: setup.id, result: { sessionId } });
    await started;
    expect(p.client.hasMcpTools).toBe(false);
    mcpRequest(p, "forged", 100);
    expect(await p.read()).toMatchObject({
      id: 100,
      error: { code: McpBindingErrorCode.resourceNotFound },
    });
    expect(host.call).not.toHaveBeenCalled();
  });

  it("allows discovery during setup but requires a live turn to invoke the frozen catalog", async () => {
    const p = peer();
    const host = toolHost();
    const started = p.client.start(cwd, undefined, [], host);
    await p.handshake({ fork: true, mcp: true });
    const setup = await p.read();
    const serverId = declaration(setup.params);
    host.tools.push({ ...source, name: "unrelated" });
    mcpRequest(p, serverId, 101, "server/discover");
    expect(await p.read()).toMatchObject({
      id: 101,
      result: {
        result: {
          resultType: "complete",
          capabilities: { tools: {} },
          supportedVersions: ["2026-07-28"],
          instructions,
          ttlMs: 0,
          cacheScope: "private",
        },
      },
    });
    mcpRequest(p, serverId, 102, "tools/list");
    expect(await p.read()).toMatchObject({
      id: 102,
      result: { result: { resultType: "complete", tools: [source] } },
    });
    mcpRequest(p, serverId, 103);
    expect(await p.read()).toMatchObject({ id: 103, error: { code: -32602 } });
    p.send({ id: setup.id, result: { sessionId } });
    await started;
    expect(p.client.hasMcpTools).toBe(true);
    mcpRequest(p, serverId, 104);
    expect(await p.read()).toMatchObject({ id: 104, error: { code: -32602 } });
    expect(host.call).not.toHaveBeenCalled();
  });

  it.each(["codex", "claude"] as const)(
    "binds %s requests to one connection, root, prompt and offered tool",
    async (agent) => {
      const p = await withTools(agent, sessionId);
      const turn = p.client.prompt("inspect");
      const prompt = await p.read();
      mcpRequest(p, p.serverId, 100, "tools/call", "unrelated");
      expect(await p.read()).toMatchObject({
        id: 100,
        error: { code: -32602 },
      });
      mcpRequest(p, "other-server", 101, "tools/call", sessionId);
      expect(await p.read()).toMatchObject({
        id: 101,
        error: { code: McpBindingErrorCode.resourceNotFound },
      });
      mcpRequest(p, p.serverId, 102, "resources/read", sessionId);
      expect(await p.read()).toMatchObject({
        id: 102,
        result: { error: { code: -32601 } },
      });
      for (const params of [
        { name: "not_provisioned" },
        { name: source.name, arguments: [] },
        { name: source.name, workspace: "other" },
        { name: source.name, arguments: { data: "x".repeat(1024 * 1024) } },
      ]) {
        mcpRequest(p, p.serverId, 103, "tools/call", sessionId, params);
        expect(await p.read()).toMatchObject({
          id: 103,
          result: { error: { code: -32602 } },
        });
      }
      expect(p.host.call).not.toHaveBeenCalled();
      const session = agent === "codex" ? undefined : sessionId;
      mcpRequest(p, p.serverId, 104, "tools/call", session);
      expect(await p.read()).toMatchObject({
        id: 104,
        result: {
          result: {
            resultType: "complete",
            content: [
              { type: "text", text: "Current canvas" },
              { type: "image", mimeType: "image/png", data: "AQID" },
            ],
            isError: false,
            structuredContent: { id: "canvas" },
          },
        },
      });
      expect(p.host.call).toHaveBeenCalledWith(
        source.name,
        { id: "canvas" },
        expect.any(AbortSignal)
      );
      mcpRequest(p, p.serverId, 104, "tools/call", session);
      expect(await p.read()).toMatchObject({
        id: 104,
        result: { error: { code: -32602 } },
      });
      p.finish(prompt.id);
      await turn;
      mcpRequest(p, p.serverId, 105, "tools/call", session);
      expect(await p.read()).toMatchObject({
        id: 105,
        error: { code: -32602 },
      });
      expect(p.host.call).toHaveBeenCalledTimes(1);
    }
  );

  it.each(["codex", "claude"] as const)(
    "routes %s tool calls for the session/new root over MCP-over-ACP only during a prompt",
    async (agent) => {
      const p = await withTools(agent);
      mcpRequest(p, p.serverId, 99, "tools/list", sessionId);
      expect(await p.read()).toMatchObject({
        id: 99,
        result: { result: { tools: [source] } },
      });
      expect(p.client.hasMcpTools).toBe(true);
      const turn = p.client.prompt("inspect");
      const prompt = await p.read();
      mcpRequest(p, p.serverId, 100, "tools/call", "other");
      expect(await p.read()).toMatchObject({
        id: 100,
        error: { code: McpBindingErrorCode.invalidParams },
      });
      expect(p.host.call).not.toHaveBeenCalled();
      mcpRequest(p, p.serverId, 101, "tools/call", sessionId);
      expect(await p.read()).toMatchObject({
        id: 101,
        result: { result: { structuredContent: { id: "canvas" } } },
      });
      p.finish(prompt.id);
      await turn;
      mcpRequest(p, p.serverId, 102, "tools/call", sessionId);
      expect(await p.read()).toMatchObject({
        id: 102,
        error: { code: McpBindingErrorCode.invalidParams },
      });
      expect(p.host.call).toHaveBeenCalledTimes(1);
    }
  );

  it("only advertises Claude's catalog after tools/list on its own root registration", async () => {
    const p = await withTools("claude");
    expect(p.client.hasMcpTools).toBe(false);
    mcpRequest(p, p.serverId, 100, "tools/list", "foreign");
    expect(await p.read()).toMatchObject({
      id: 100,
      error: { code: McpBindingErrorCode.invalidParams },
    });
    expect(p.client.hasMcpTools).toBe(false);
    mcpRequest(p, p.serverId, 101, "tools/list", sessionId);
    expect(await p.read()).toMatchObject({
      id: 101,
      result: { result: { tools: [source] } },
    });
    expect(p.client.hasMcpTools).toBe(true);
    expect(p.host.call).not.toHaveBeenCalled();
  });

  it("requires explicit session attribution for Claude", async () => {
    const p = await withTools("claude");
    const turn = p.client.prompt("inspect");
    const prompt = await p.read();
    mcpRequest(p, p.serverId, 100);
    expect(await p.read()).toMatchObject({ id: 100, error: { code: -32602 } });
    expect(p.host.call).not.toHaveBeenCalled();
    p.finish(prompt.id);
    await turn;
  });

  it("gives the fork a separate discovery-only server and retires it on receipt", async () => {
    const p = await withTools();
    const copying = p.client.fork();
    const fork = await p.read();
    const branch = declaration(fork.params);
    expect(branch).not.toBe(p.serverId);
    mcpRequest(p, branch, 100, "tools/list");
    expect(await p.read()).toMatchObject({
      id: 100,
      result: { result: { tools: [source] } },
    });
    mcpRequest(p, branch, 101);
    expect(await p.read()).toMatchObject({ id: 101, error: { code: -32602 } });
    p.send({ id: fork.id, result: { sessionId: "branch" } });
    await copying;
    mcpRequest(p, branch, 102, "tools/list");
    expect(await p.read()).toMatchObject({
      id: 102,
      error: { code: McpBindingErrorCode.resourceNotFound },
    });
    expect(p.host.call).not.toHaveBeenCalled();
  });

  it("never returns thrown host details or oversized results", async () => {
    const p = await withTools();
    p.host.call
      .mockRejectedValueOnce(new Error("secret host diagnostics"))
      .mockResolvedValueOnce({
        content: [{ type: "text", text: "x".repeat(3 * 1024 * 1024) }],
      });
    const turn = p.client.prompt("inspect");
    const prompt = await p.read();
    for (const id of [100, 101]) {
      mcpRequest(p, p.serverId, id);
      const response = await p.read();
      expect(response).toMatchObject({
        id,
        result: { error: { code: -32004 } },
      });
      expect(JSON.stringify(response)).not.toContain("secret");
    }
    p.finish(prompt.id);
    await turn;
  });

  it("aborts a pending tool as soon as Stop is requested and drops late results", async () => {
    const p = await withTools();
    const pending =
      Promise.withResolvers<Awaited<ReturnType<AcpMcpTools["call"]>>>();
    p.host.call.mockReturnValueOnce(pending.promise);
    const turn = p.client.prompt("inspect");
    const prompt = await p.read();
    mcpRequest(p, p.serverId, 100);
    await vi.waitFor(() => expect(p.host.call).toHaveBeenCalledOnce());
    const signal = p.host.call.mock.calls[0][2];
    await p.client.cancel();
    expect(signal.aborted).toBe(true);
    pending.resolve({ content: [{ type: "text", text: "late" }] });
    const replies = [await p.read(), await p.read()];
    expect(replies).toContainEqual(
      expect.objectContaining({ method: "session/cancel" })
    );
    expect(replies).toContainEqual(
      expect.objectContaining({
        id: 100,
        error: expect.objectContaining({ code: -32800 }),
      })
    );
    mcpRequest(p, p.serverId, 101);
    expect(await p.read()).toMatchObject({ id: 101, error: { code: -32602 } });
    p.finish(prompt.id, "cancelled");
    expect(await turn).toBe("cancelled");
    expect(p.host.call).toHaveBeenCalledOnce();
  });

  it("ends an unresponsive call at the deadline and revokes outstanding work on disposal", async () => {
    const p = await withTools();
    p.host.call.mockImplementation(() => new Promise(() => {}));
    const turn = p.client.prompt("inspect");
    await p.read();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mcpRequest(p, p.serverId, 100);
    await vi.waitFor(() => expect(p.host.call).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(120000);
    expect(await p.read()).toMatchObject({
      id: 100,
      result: { error: { code: -32004 } },
    });
    expect(p.host.call.mock.calls[0][2].aborted).toBe(true);
    mcpRequest(p, p.serverId, 101);
    await vi.waitFor(() => expect(p.host.call).toHaveBeenCalledTimes(2));
    p.client.dispose();
    expect(p.host.call.mock.calls[1][2].aborted).toBe(true);
    expect(p.client.hasMcpTools).toBe(false);
    await expect(turn).rejects.toThrow("disconnected");
  });
});

it.each(["codex", "claude"] as const)(
  "round-trips %s built-in survey forms on the current session only",
  async (agent) => {
    const p = peer(agent);
    await p.start();
    const running = p.client.prompt("Ask for a clip");
    const turn = await p.read();
    const choice = {
      type: "string",
      oneOf: [{ const: "Dawn", title: "Dawn" }],
    };
    const properties =
      agent === "claude"
        ? {
            question_0: choice,
            question_0_custom: { type: "string", title: "Other" },
          }
        : {
            clip: {
              ...choice,
              title: "Which clip?",
              _meta: { codex: { isSecret: false, isOther: false } },
            },
          };
    const params = {
      sessionId,
      toolCallId: "ask",
      message:
        agent === "claude"
          ? "Which clip?"
          : "Codex needs your input to continue.",
      _meta: { codex: {} },
      mode: "form",
      requestedSchema: { type: "object", properties },
    };
    p.send({
      id: 80,
      method: "elicitation/create",
      params: { ...params, sessionId: "other" },
    });
    expect(await p.read()).toMatchObject({
      id: 80,
      result: { action: "cancel" },
    });
    if (agent === "claude")
      p.update({
        sessionUpdate: "tool_call_update",
        name: "AskUserQuestion",
        title: "Ask",
        toolCallId: "ask",
      });
    p.send({ id: 81, method: "elicitation/create", params });
    await vi.waitFor(() => expect(p.events.at(-1)?.type).toBe("question"));
    const question = p.events.find((e) => e.type === "question")!.question;
    expect(question.questions[0].question).toBe("Which clip?");
    p.client.answerQuestion(question.id, [["Dawn"]]);
    expect(await p.read()).toMatchObject({
      id: 81,
      result: {
        action: "accept",
        content: agent === "claude" ? { question_0: "Dawn" } : { clip: "Dawn" },
      },
    });
    expect(p.events.at(-1)).toMatchObject({
      type: "questionClosed",
      id: question.id,
    });
    expect(() => p.client.answerQuestion(question.id, [["Dawn"]])).toThrow(
      "This question is unavailable."
    );
    if (agent === "claude")
      p.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "ask",
        status: "completed",
      });
    p.finish(turn.id);
    await running;
    expect(p.events.filter((e) => e.type === "tool")).toEqual([]);
  }
);
