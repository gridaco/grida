import {
  MCP_PROTOCOL_VERSION,
  McpProtocolError,
  RequestError,
  type ClientConnection,
  type McpOperationContext,
  type McpOverAcpProvider,
  type McpServer,
} from "@agentclientprotocol/sdk/unstable";
import { claudeStdio } from "./acp-claude-mcp";
import type { AcpAgent } from "../acp-contract";

type ToolResult = {
  content: readonly (
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  )[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

/** Main captures a specific tool source and owns argument validation,
 * approval, and rechecking that source before acting and returning data. */
export type AcpMcpTools = {
  tools: readonly {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }[];
  instructions?: string;
  call(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<ToolResult>;
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function checkedResult(value: ToolResult) {
  if (
    !Array.isArray(value.content) ||
    value.content.length > 64 ||
    (value.structuredContent !== undefined && !record(value.structuredContent))
  )
    throw new Error("Invalid tool result");
  // Project only public MCP content. Do not forward host metadata or
  // attachments, local resource references, or exception details.
  const content = value.content.map((item) => {
    if (item.type === "text" && typeof item.text === "string")
      return { type: "text", text: item.text };
    if (
      item.type === "image" &&
      typeof item.data === "string" &&
      ["image/jpeg", "image/png", "image/webp"].includes(item.mimeType) &&
      item.data.length <= 3 * 1024 * 1024 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(item.data)
    )
      return { type: "image", data: item.data, mimeType: item.mimeType };
    throw new Error("Unsupported tool result");
  });
  const result = {
    resultType: "complete",
    content,
    isError: value.isError === true,
    ...(value.structuredContent && {
      structuredContent: value.structuredContent,
    }),
  };
  if (Buffer.byteLength(JSON.stringify(result)) > 3 * 1024 * 1024)
    throw new Error("Tool result too large");
  return result;
}

export type ToolRegistration = {
  declaration: McpServer;
  dispose(): void | Promise<void>;
  connected?(): Promise<boolean>;
  alive?: boolean;
};

type Turn = { controller: AbortController; requests: Set<string> };

/** A private ACP connection declares this server to exactly one root
 * session. The SDK checks the connection, server ID, request IDs and MCP
 * revision on the ACP transport. Legacy Claude uses a private stdio relay. */
export class AcpMcp {
  source?: ToolRegistration;
  private readonly definitions: AcpMcpTools["tools"];
  private readonly names: Set<string>;
  private readonly invoke: AcpMcpTools["call"];
  private readonly instructions?: string;
  private sessionId?: string;
  private disposed = false;
  private turn?: Turn;

  constructor(
    private readonly agent: AcpAgent,
    private readonly provider: McpOverAcpProvider,
    private readonly connection: ClientConnection["agent"],
    host: AcpMcpTools,
    private readonly claudeScratch?: string
  ) {
    const definitions = host.tools.map(
      ({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      })
    );
    this.names = new Set(definitions.map(({ name }) => name));
    if (
      definitions.length > 256 ||
      this.names.size !== definitions.length ||
      definitions.some(
        ({ name, description, inputSchema }) =>
          !/^[\w.-]{1,128}$/.test(name) ||
          typeof description !== "string" ||
          !record(inputSchema) ||
          inputSchema.type !== "object"
      ) ||
      Buffer.byteLength(JSON.stringify(definitions)) > 512 * 1024 ||
      (host.instructions?.length ?? 0) > 8192
    )
      throw new Error("Invalid Grida tool catalog");
    this.definitions = structuredClone(definitions);
    this.invoke = host.call.bind(host);
    this.instructions = host.instructions;
  }

  async open() {
    const registration = await this.register(false);
    if (this.disposed) {
      void registration.dispose();
      throw RequestError.requestCancelled();
    }
    this.source = registration;
  }

  attach(sessionId: string) {
    this.sessionId = sessionId;
  }

  beginTurn() {
    this.turn = { controller: new AbortController(), requests: new Set() };
  }

  endTurn() {
    const previous = this.turn;
    this.turn = undefined;
    previous?.controller.abort();
  }

  dispose() {
    this.disposed = true;
    this.endTurn();
    this.sessionId = undefined;
    void this.source?.dispose();
    this.source = undefined;
  }

  // The new chat will attach its own source on session/load. A fork may
  // negotiate the catalog but must never obtain its parent's invocation grant.
  fork() {
    return this.register(true);
  }

  private async register(discoveryOnly: boolean): Promise<ToolRegistration> {
    if (this.agent === "claude" && this.claudeScratch) {
      return claudeStdio(
        this.claudeScratch,
        {
          tools: this.definitions,
          instructions: this.instructions,
        },
        discoveryOnly
          ? undefined
          : async (params, requestId, signal) => {
              if (!this.turn || !this.sessionId)
                throw new McpProtocolError(
                  -32600,
                  "No active Grida tool turn."
                );
              const response = await this.call(
                { params, requestId, signal },
                this.turn
              );
              const { content, structuredContent, isError } = response.result;
              return { content, structuredContent, isError };
            }
      );
    }
    const admitted = new WeakMap<AbortSignal, Turn>();
    return this.provider.registerServer(this.connection, {
      name: "grida",
      maxActiveRequests: 8,
      admit: (request) => {
        if (
          request.sessionId !== undefined &&
          (discoveryOnly || request.sessionId !== this.sessionId)
        )
          request.rejectSession("The Grida tool session is unavailable.");
        if (request.method !== "tools/call") return;
        // The pinned Codex adapter omits attribution. Its unique root-only
        // registration on this private pipe identifies the session instead.
        // Claude attributes calls and must explicitly name that same root.
        if (this.agent === "claude") request.requireSession();
        const turn = this.turn;
        if (discoveryOnly || !this.sessionId || !turn)
          return request.rejectSession("No active Grida tool turn.");
        admitted.set(request.signal, turn);
      },
      handler: (request) => {
        switch (request.method) {
          case "server/discover":
            return {
              result: {
                resultType: "complete",
                supportedVersions: [MCP_PROTOCOL_VERSION],
                serverInfo: { name: "grida", version: "0.0.0" },
                capabilities: { tools: {} },
                ttlMs: 0,
                cacheScope: "private",
                ...(this.instructions && { instructions: this.instructions }),
              },
            };
          case "tools/list":
            return {
              result: { resultType: "complete", tools: this.definitions },
            };
          case "tools/call":
            return this.call(request, admitted.get(request.signal));
          default:
            throw new McpProtocolError(
              -32601,
              "Unsupported Grida tool method."
            );
        }
      },
    });
  }

  private async call(
    request: Pick<McpOperationContext, "params" | "requestId" | "signal">,
    turn?: Turn
  ) {
    if (!turn || turn !== this.turn || request.signal.aborted)
      throw RequestError.requestCancelled();
    const { params, requestId } = request;
    const name = params?.name;
    const args = params?.arguments === undefined ? {} : params.arguments;
    if (
      !params ||
      typeof name !== "string" ||
      !this.names.has(name) ||
      Object.keys(params).some(
        (key) => !["name", "arguments", "_meta"].includes(key)
      ) ||
      !record(args) ||
      requestId.length > 512 ||
      Buffer.byteLength(JSON.stringify(args)) > 1024 * 1024 ||
      turn.requests.has(requestId) ||
      turn.requests.size >= 512
    )
      throw new McpProtocolError(-32602, "Invalid Grida tool request.");
    turn.requests.add(requestId);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 120_000);
    const signal = AbortSignal.any([
      request.signal,
      turn.controller.signal,
      timeout.signal,
    ]);
    let cancel: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => reject(RequestError.requestCancelled());
      signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      const result = await Promise.race([
        this.invoke(name, args, signal),
        cancelled,
      ]);
      if (turn !== this.turn || signal.aborted)
        throw RequestError.requestCancelled();
      return { result: checkedResult(result) };
    } catch {
      if (turn !== this.turn || request.signal.aborted)
        throw RequestError.requestCancelled();
      throw new McpProtocolError(
        -32004,
        timeout.signal.aborted
          ? "The Grida tool timed out. Check the workspace before retrying."
          : "The Grida tool result could not be verified. Check the workspace before retrying."
      );
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel!);
    }
  }
}
