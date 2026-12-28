// GRIDA-SEC-004 — Main's scoped MCP launch against the actual native process.
import fs from "node:fs/promises";
import { EventEmitter } from "node:events";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import type { NativeChatAcceptance } from "@grida/desktop-bridge";
import { DesktopAccountSession } from "./account-session";
import { NativeGatewayConnection } from "./native-gateway-connection";
import { NativeMcpLaunch } from "./native-mcp-launch";
import { NativeChatIpc } from "./native-chat-ipc";
import { NativeWorkspaceCatalog } from "./native-workspace-catalog";

const sidecar = vi.hoisted(() => ({
  selectNativeChat:
    vi.fn<typeof import("./services-sidecar-supervisor").selectNativeChat>(),
  nativeAgentGatewayApiKeySettings:
    vi.fn<
      typeof import("./services-sidecar-supervisor").nativeAgentGatewayApiKeySettings
    >(),
  nativeAgentGatewayConnection:
    vi.fn<
      typeof import("./services-sidecar-supervisor").nativeAgentGatewayConnection
    >(),
  findWorkspace:
    vi.fn<
      typeof import("./services-sidecar-client").servicesSidecarClient.findWorkspace
    >(),
}));
vi.mock("./services-sidecar-supervisor", () => sidecar);
vi.mock("./services-sidecar-client", () => ({
  servicesSidecarClient: sidecar,
}));

const resources = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;
const token = "fixture.local.peer.bearer";
const toolName = "mcp_local_lookup";
const editorTool = "workbench_list_tabs";
const searchTool = "tool_search";

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "retains separate editor and allowlisted MCP authority through selected Act compaction",
  async () => {
    const earlier = `Earlier workspace context ${"a".repeat(105_000)}`;
    const recent = "Keep this recent workspace message verbatim.";
    const summary = "Compacted workspace setup.";
    const selectedActCalls = [
      {
        id: "fixture-workbench-search",
        name: searchTool,
        args: { query: "active", source: "workbench" },
      },
      { id: "fixture-editor-call", name: editorTool, args: {} },
      {
        id: "fixture-mcp-call",
        name: toolName,
        args: { label: "sample" },
      },
    ];
    const releaseSummary = Promise.withResolvers<void>();
    const base = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-native-desktop-mcp-")
    );
    const source = {
      userDataPath: path.join(base, "agent"),
      desktopUserDataPath: path.join(base, "browser"),
      providerHome: path.join(base, "agent"),
      mediaRoot: path.join(base, "media"),
    };
    const root = path.join(base, "workspace");
    const other = path.join(base, "other");
    const methods: string[] = [];
    const toolCalls: unknown[] = [];
    const faults: unknown[] = [];
    const server = http.createServer(async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const rpc = JSON.parse(Buffer.concat(chunks).toString());
        expect(request.url).toBe("/mcp");
        expect(request.method).toBe("POST");
        expect(request.headers.authorization).toBe(`Bearer ${token}`);
        expect(request.headers["mcp-protocol-version"]).toBe("2026-07-28");
        expect(request.headers["mcp-method"]).toBe(rpc.method);
        methods.push(rpc.method);
        let result: unknown;
        switch (rpc.method) {
          case "server/discover":
            result = {
              resultType: "complete",
              supportedVersions: ["2026-07-28"],
              capabilities: { tools: {} },
              ttlMs: 0,
              cacheScope: "private",
            };
            break;
          case "tools/list":
            result = {
              resultType: "complete",
              tools: ["lookup", "unselected"].map((name) => ({
                name,
                inputSchema: { type: "object" },
              })),
            };
            break;
          case "tools/call":
            toolCalls.push({
              nameHeader: request.headers["mcp-name"],
              params: rpc.params,
            });
            result = {
              resultType: "complete",
              content: [{ type: "text", text: "Exact local result" }],
            };
            break;
          default:
            throw new Error("unexpected fixture MCP method");
        }
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      } catch (error) {
        faults.push(error);
        response.writeHead(500).end();
      }
    });
    let agent: import("./native-desktop-agent").NativeDesktopAgent | undefined;
    try {
      await Promise.all(
        [root, other, source.userDataPath, source.desktopUserDataPath].map(
          (directory) => fs.mkdir(directory, { mode: 0o700 })
        )
      );
      // Trigger compaction with the fixture history regardless of the default model.
      await fs.writeFile(
        path.join(source.providerHome, "config.toml"),
        "schema_version = 1\nmodel_auto_compact_token_limit = 16000\n",
        { mode: 0o600 }
      );
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject).listen(0, "127.0.0.1", resolve);
      });
      const address = server.address()!;
      if (typeof address === "string")
        throw new Error("fixture socket address missing");
      await fs.writeFile(
        path.join(source.desktopUserDataPath, "native-mcp.bearer"),
        token,
        { mode: 0o600 }
      );
      const mcp = await NativeMcpLaunch.configure(
        [
          `--native-chat-mcp-root=${root}`,
          `--native-chat-mcp-endpoint=http://127.0.0.1:${address.port}/mcp`,
          "--native-chat-mcp-source=local",
          "--native-chat-mcp-tool=lookup",
        ],
        source.desktopUserDataPath,
        "gateway"
      );
      sidecar.selectNativeChat.mockReturnValue({
        ...source,
        configHome: source.providerHome,
      });
      const catalog = new NativeWorkspaceCatalog({
        browserData: source.desktopUserDataPath,
        projectsRoot: path.join(base, "projects"),
        protectedPaths: [source.userDataPath],
      });
      const selected = await catalog.openSelected(root);
      const unselected = await catalog.openSelected(other);
      sidecar.findWorkspace.mockImplementation((id) => catalog.find(id));
      let organizationId = 12;
      const offers: string[][] = [];
      const selectedToolOffers: { name: string; offered: string[] }[] = [];
      const bodies: string[] = [];
      const warmupOffers: string[][] = [];
      const warmupReceipts: NativeChatAcceptance[] = [];
      const summaryRequests: { names: string[]; body: string }[] = [];
      let held:
        | {
            accepted: NativeChatAcceptance;
            retry: NativeChatAcceptance;
            receipt: NativeChatAcceptance;
          }
        | undefined;
      const origin = "https://gateway.example.test";
      sidecar.nativeAgentGatewayConnection.mockImplementation(async () =>
        NativeGatewayConnection.open({
          origin,
          account: {
            withGatewayGrant: async (_, accept) =>
              accept({
                token: "fixture.gateway.bearer",
                subject: "synthetic-user",
                organizationId,
                expiresAt: Date.now() + 120_000,
                isCurrent: () => true,
              }),
          },
          network: {
            prepare: (target, headers) => {
              expect(target).toBe(`${origin}/api/v1/ai/chat/completions`);
              expect(headers.get("authorization")).toBe(
                "Bearer fixture.gateway.bearer"
              );
              return async (body) => {
                const text = body.toString();
                const request = JSON.parse(text);
                const names = (request.tools ?? []).map(
                  (item: { function: { name: string } }) => item.function.name
                );
                const last = request.messages.at(-1)?.content;
                if (last === earlier || last === recent) {
                  warmupOffers.push(names);
                  return stream(
                    { content: "Retained workspace answer." },
                    "stop"
                  );
                }
                if (
                  text.includes(
                    "Summarize the supplied conversation for future continuation."
                  )
                ) {
                  summaryRequests.push({ names, body: text });
                  await releaseSummary.promise;
                  return stream({ content: summary }, "stop");
                }
                bodies.push(text);
                offers.push(names);
                const results = request.messages.filter(
                  (item: { role: string }) => item.role === "tool"
                );
                const next = names.includes(toolName)
                  ? selectedActCalls[results.length]
                  : undefined;
                if (next) {
                  selectedToolOffers.push({ name: next.name, offered: names });
                  return stream(
                    {
                      tool_calls: [
                        {
                          index: 0,
                          id: next.id,
                          type: "function",
                          function: {
                            name: next.name,
                            arguments: JSON.stringify(next.args),
                          },
                        },
                      ],
                    },
                    "tool_calls"
                  );
                }
                return stream({ content: "Synthetic completion" }, "stop");
              };
            },
          },
        })
      );
      const { NativeDesktopAgent } = await import("./native-desktop-agent");
      agent = await NativeDesktopAgent.prepareFresh(
        new DesktopAccountSession({
          base_url: origin,
          fetch: vi.fn<typeof fetch>(),
        }),
        resources!,
        {
          provider: "gateway",
          onLifecycle: () => {},
          openExternal: vi.fn<(url: string) => Promise<void>>(),
          mcp,
        }
      );
      const desktop = agent;
      async function send(workspaceId: string, mode: "act" | "plan") {
        await desktop.ensure(workspaceId);
        const active = desktop.current(workspaceId)!;
        const frame = { url: `${origin}/desktop/workspace?id=${workspaceId}` };
        const sender = Object.assign(new EventEmitter(), {
          mainFrame: frame,
          isDestroyed: () => false,
          isLoadingMainFrame: () => false,
        });
        const event = {
          sender,
          senderFrame: frame,
        } as unknown as IpcMainInvokeEvent;
        const ipc = new NativeChatIpc(origin, () => active);
        const session = await ipc.create(event);
        const waitForCompletion = (accepted: NativeChatAcceptance) =>
          vi.waitFor(
            async () => {
              const { snapshot } = await ipc.observe(
                event,
                session.attachmentId
              );
              expect(snapshot.latest?.status).toBe("succeeded");
              const receipt = await ipc.inputReceipt(
                event,
                session.attachmentId,
                accepted.inputId
              );
              expect(receipt).toMatchObject({
                disposition: "completed",
                turnId: snapshot.latest?.turnId,
                inputPosition: accepted.inputPosition,
              });
            },
            { timeout: 5000 }
          );
        const compact = workspaceId === selected.id && mode === "act";
        if (compact) {
          for (const [id, text] of [
            ["earlier", earlier],
            ["recent", recent],
          ]) {
            const started = await ipc.submit(
              event,
              session.attachmentId,
              id,
              text,
              "plan"
            );
            warmupReceipts.push(started);
            await waitForCompletion(started);
          }
        }
        ipc.publishEditorSurfaces(
          event,
          session.attachmentId,
          { active: "/poster.svg", open: ["/poster.svg"], truncated: false },
          1
        );
        const accepted = await ipc.submit(
          event,
          session.attachmentId,
          `test-${mode}`,
          "A harmless local lookup",
          mode
        );
        if (compact) {
          await vi.waitFor(
            () => {
              if (summaryRequests.length !== 1)
                throw new Error(
                  `Expected one held summary, received ${summaryRequests.length}`
                );
            },
            { timeout: 5000 }
          );
          held = {
            accepted,
            retry: await ipc.submit(
              event,
              session.attachmentId,
              "test-act",
              "A harmless local lookup",
              mode
            ),
            receipt: await ipc.inputReceipt(
              event,
              session.attachmentId,
              "test-act"
            ),
          };
          releaseSummary.resolve();
        }
        await waitForCompletion(accepted);
      }
      await send(unselected.id, "act");
      expect(methods).toEqual([]);
      await send(selected.id, "plan");
      expect(methods).toEqual(["server/discover", "tools/list"]);
      await send(selected.id, "act");
      expect(selectedToolOffers.map(({ name }) => name)).toEqual(
        selectedActCalls.map(({ name }) => name)
      );
      for (const { name, offered } of selectedToolOffers)
        expect(offered).toContain(name);
      expect(warmupReceipts.map((receipt) => receipt.disposition)).toEqual([
        "claimed",
        "claimed",
      ]);
      expect(warmupOffers.flat()).not.toContain(toolName);
      expect(warmupOffers.flat()).not.toContain(editorTool);
      expect(summaryRequests).toHaveLength(1);
      expect(summaryRequests[0].names).toEqual([]);
      expect(summaryRequests[0].body).toContain(earlier);
      expect(summaryRequests[0].body).not.toContain(recent);
      expect(summaryRequests[0].body).not.toContain("A harmless local lookup");
      expect(held?.accepted).toMatchObject({
        inputId: "test-act",
        disposition: "queued",
        turnId: null,
      });
      expect(held?.retry).toEqual(held?.accepted);
      expect(held?.receipt).toEqual(held?.accepted);
      expect(methods).toEqual(["server/discover", "tools/list", "tools/call"]);
      expect(toolCalls).toMatchObject([
        {
          nameHeader: "lookup",
          params: { name: "lookup", arguments: { label: "sample" } },
        },
      ]);
      expect(faults).toEqual([]);
      expect(offers[0]).toContain(searchTool);
      expect(bodies[0]).toContain("- workbench:");
      expect(bodies[1]).not.toContain("- workbench:");
      expect(offers[2]).toContain(searchTool);
      expect(bodies[2]).toContain("- workbench:");
      expect(
        offers.map((names) => names.filter((name) => name.startsWith("mcp_")))
      ).toEqual([[], [], [toolName], [toolName], [toolName], [toolName]]);
      expect(
        offers.map((names) =>
          names.filter(
            (name) =>
              name.startsWith("surface_") ||
              name.startsWith("workbench_") ||
              name.startsWith("svg_")
          )
        )
      ).toEqual([[], [], [], [editorTool], [editorTool], [editorTool]]);
      const results = JSON.parse(bodies.at(-1)!)
        .messages.filter((item: { role: string }) => item.role === "tool")
        .map((item: { content: string }) => JSON.parse(item.content));
      expect(results.slice(0, 2)).toMatchObject([
        {
          status: "succeeded",
          structured: {
            matches: [{ kind: "tool", name: editorTool, source: "workbench" }],
          },
        },
        {
          status: "succeeded",
          structured: {
            activeTabId: expect.any(String),
            tabs: [
              { kind: "file", tabId: expect.any(String), path: "poster.svg" },
            ],
            truncated: false,
          },
        },
      ]);
      expect(bodies.at(-1)).toContain("Exact local result");
      expect(bodies.at(-1)).toContain(summary);
      expect(bodies.at(-1)).toContain(recent);
      expect(bodies.at(-1)).not.toContain(earlier);
      expect(bodies.join("")).not.toContain(token);
      await desktop.clearAccount();
      organizationId = 13;
      await expect(desktop.ensure(selected.id)).rejects.toThrow(
        "native_desktop_mcp_gateway_scope_changed"
      );
      expect(methods).toHaveLength(3);
    } finally {
      releaseSummary.resolve();
      try {
        await agent?.close();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await fs.rm(base, { recursive: true, force: true });
      }
    }
  },
  25_000
);

function stream(delta: object, finishReason: string): Response {
  const event = (delta: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  return new Response(
    event(delta, null) + event({}, finishReason) + "data: [DONE]\n\n",
    {
      headers: { "content-type": "text/event-stream" },
    }
  );
}
