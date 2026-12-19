// GRIDA-SEC-004 — only the private, attached execution owner may supply a peer.
import path from "node:path";
import {
  parseNativeChatDelivery,
  parseNativeChatDeliveryAction,
  type NativeChatDelivery,
} from "@grida/desktop-bridge";
import type { NativeChatSelections } from "./native-chat-selections";
import { isChatModelIdentifier, type ChatModels } from "@grida/ai/catalogue";

type Row = Record<string, unknown>;
type Mutation = {
  cwd: string;
  requestId: string;
  origin?: NativeChatDelivery;
  write: Row & ({ action: "create" } | { action: "send"; threadId: string });
  defaultSelection?: NativeChatSelections.Selection;
};

/** Private stdio contract. Requests carry intent, never launch paths or credentials. */
export namespace NativeChatRoutes {
  export const capability = "co.grida/chat/coordination";
  export const routes = "co.grida/chat/routes";
  export const roots = "co.grida/chat/workspaces";
  export const route = "_co.grida/chat/route";
  export const inspect = "_co.grida/chat/query";
  export const lifecycleCapability = "co.grida/chat/lifecycle";
  export const lifecycle = `_${lifecycleCapability}`;

  export type Delivery = ({ kind: "deliver" } | { kind: "receipt" }) & {
    cwd: string;
    mutation: Mutation;
  };
  export type Request = Delivery | { kind: "query"; cwd: string; query: Row };
  export type PreparedRoute = {
    connectionId: string | null;
    model: string;
    retained?: ChatModels.Retained;
  };
  export type Reply = {
    result: Row;
    check(): void;
    preparedRoute?: PreparedRoute;
  };
  export type Handler = (
    params: unknown,
    signal: AbortSignal
  ) => Promise<Reply>;
  export type Local = (request: Request, signal: AbortSignal) => Promise<Reply>;

  /** This input has no provenance, model overrides, read transcript or settings lane. */
  export function local(value: unknown): Request {
    const row = fields(value, ["version", "cwd", "request"]);
    if (row.version !== 1) throw invalid();
    return parse(row.cwd, row.request);
  }

  export function peer(value: unknown, root: string) {
    const row = fields(value, ["caller", "cwd", "request"]);
    const caller = fields(row.caller, [
      "cwd",
      "sessionId",
      "turnId",
      "operationId",
    ]);
    if (
      caller.cwd !== root ||
      !identity(caller.sessionId) ||
      !identity(caller.turnId) ||
      !identity(caller.operationId)
    )
      throw invalid();
    return {
      sessionId: caller.sessionId,
      request: parse(row.cwd, row.request, {
        cwd: root,
        sessionId: caller.sessionId,
      }),
    };
  }

  function parse(
    cwd: unknown,
    value: unknown,
    caller?: { cwd: string; sessionId: string }
  ): Request {
    if (!directory(cwd)) throw invalid();
    const request = fields(value, ["kind", "query", "mutation"]);
    const kind = request.kind;
    if (kind === "query" && !("mutation" in request)) {
      const query = parseQuery(request.query, cwd, !!caller);
      return { kind, cwd, query };
    }
    if ((kind !== "deliver" && kind !== "receipt") || "query" in request)
      throw invalid();
    const mutation = fields(request.mutation, [
      "cwd",
      "requestId",
      "write",
      ...(caller ? ["origin"] : []),
    ]);
    const { requestId } = mutation;
    if (mutation.cwd !== cwd || !identity(requestId)) throw invalid();
    const origin = caller && parseNativeChatDelivery(mutation.origin);
    if (
      caller &&
      (!origin ||
        origin.workspace !== caller.cwd ||
        origin.session !== caller.sessionId ||
        origin.delivery !== requestId)
    )
      throw invalid();
    const write = fields(mutation.write, [
      "action",
      "message",
      "threadId",
      "ownerId",
      "title",
      ...(caller ? ["cwd", "model", "reasoningEffort", "speed"] : []),
    ]);
    const { action, cwd: destination, ...details } = write;
    if (
      (action !== "create" && action !== "send") ||
      (destination != null && destination !== cwd) ||
      (action === "create" && ("threadId" in write || "ownerId" in write)) ||
      (action === "send" && ("title" in write || "speed" in write))
    )
      throw invalid();
    // Rust serializes optional fields as null on private stdio. The human
    // contract only accepts absent fields or their declared values.
    if (caller)
      for (const key of Object.keys(details))
        if (details[key] === null) delete details[key];
    const parsed = parseNativeChatDeliveryAction({
      tool: action === "create" ? "create_thread" : "send_message_to_thread",
      cwd,
      ...details,
    });
    if (!parsed || (!caller && parsed.message.includes("\0"))) throw invalid();
    const target =
      parsed.tool === "create_thread"
        ? { ...write, action: "create" as const }
        : { ...write, action: "send" as const, threadId: parsed.threadId };
    return {
      kind,
      cwd,
      mutation: { cwd, requestId, write: target, ...(origin && { origin }) },
    };
  }

  function parseQuery(value: unknown, cwd: string, peer: boolean): Row {
    const query = object(value);
    const { action } = query;
    const keys =
      action === "list"
        ? ["archived", "limit", "cursor", "includeCatalogRevision"]
        : action === "status"
          ? ["threadId", "ownerId", "afterCursor", "inputId"]
          : action === "read" && peer
            ? [
                "threadId",
                "ownerId",
                "metadataOnly",
                "includeCatalogRevision",
                "turnLimit",
                "turnCursor",
                "itemLimit",
                "itemCursor",
                "includeOutputs",
                "outputLimit",
              ]
            : null;
    if (!keys) throw invalid();
    fields(query, ["action", ...keys, ...(peer ? ["cwd"] : [])]);
    if (query.cwd != null && query.cwd !== cwd) throw invalid();
    if (action !== "list" && !identity(query.threadId)) throw invalid();
    for (const key of keys) {
      const field = query[key];
      if (field === undefined || (peer && field === null)) continue;
      if (key.endsWith("Id")) {
        if (!identity(field)) throw invalid();
      } else if (key === "cursor" || key.endsWith("Cursor")) {
        if (
          typeof field !== "string" ||
          !field ||
          Buffer.byteLength(field) > 4096
        )
          throw invalid();
      } else if (key === "limit" || key.endsWith("Limit")) {
        const limit =
          key === "limit"
            ? 32
            : key === "turnLimit"
              ? 10
              : key === "itemLimit"
                ? 100
                : 20_000;
        if (
          typeof field !== "number" ||
          !Number.isInteger(field) ||
          field < 1 ||
          field > limit
        )
          throw invalid();
      } else if (typeof field !== "boolean") throw invalid();
    }
    return query;
  }

  export function queryResult(
    request: Extract<Request, { kind: "query" }>,
    raw: unknown
  ) {
    const result = scoped(raw, request.cwd, request.query);
    if (request.query.action === "list") {
      fields(result, [
        "cwd",
        "ownerId",
        "archived",
        "threads",
        "nextCursor",
        "truncated",
      ]);
      if (
        !Array.isArray(result.threads) ||
        result.threads.length >
          (typeof request.query.limit === "number"
            ? request.query.limit
            : 10) ||
        result.archived !== (request.query.archived ?? false)
      )
        throw unavailable();
      const seen = new Set<string>();
      for (const entry of result.threads) {
        const row = fields(entry, [
          "threadId",
          "title",
          "archived",
          "lastMessageAtMs",
          "catalogRevision",
          "status",
          "preview",
          "truncated",
        ]);
        if (
          !identity(row.threadId) ||
          seen.has(row.threadId) ||
          (row.catalogRevision !== undefined &&
            (typeof row.catalogRevision !== "number" ||
              !Number.isSafeInteger(row.catalogRevision) ||
              row.catalogRevision < 0)) ||
          row.archived !== result.archived
        )
          throw unavailable();
        seen.add(row.threadId);
      }
    } else if (result.threadId !== request.query.threadId) {
      throw unavailable();
    } else if (request.query.action === "status") {
      fields(result, [
        "cwd",
        "ownerId",
        "threadId",
        "turnId",
        "cursor",
        "changed",
        "revision",
        "position",
        "status",
        "wakeReason",
        "stale",
        "cursorReset",
        "admissionPaused",
        "inputId",
        "inputMatched",
        "inputPosition",
        "lastAssistantMessage",
        "lastTool",
        "truncated",
      ]);
      if ((result.inputId ?? null) !== (request.query.inputId ?? null))
        throw unavailable();
      if (result.lastTool != null) fields(result.lastTool, ["id", "tool"]);
    } else if (
      result.catalogRevision !== undefined &&
      (typeof result.catalogRevision !== "number" ||
        !Number.isSafeInteger(result.catalogRevision) ||
        result.catalogRevision < 0)
    ) {
      throw unavailable();
    }
    return result;
  }

  export function deliveryResult(
    operation: "prepare" | "commit" | "receipt",
    mutation: Mutation,
    raw: unknown,
    prepared?: Row
  ) {
    const { write } = mutation;
    const result = scoped(raw, mutation.cwd, write);
    fields(result, [
      "cwd",
      "ownerId",
      "threadId",
      "requestId",
      "created",
      "settings",
      "status",
      "error",
      "inputId",
      "turnId",
      "position",
      "disposition",
      "resume",
    ]);
    if (
      !identity(result.threadId) ||
      result.requestId !== mutation.requestId ||
      (write.action === "send" && result.threadId !== write.threadId) ||
      (prepared &&
        (result.threadId !== prepared.threadId ||
          result.ownerId !== prepared.ownerId)) ||
      result.created !==
        (write.action === "create" && result.status !== "missing") ||
      (result.settings !== "applied" && result.settings !== "unchanged") ||
      typeof result.status !== "string" ||
      !["prepared", "accepted", "failed", "unconfirmed", "missing"].includes(
        result.status
      ) ||
      (result.status === "prepared" && operation !== "prepare") ||
      (result.status === "missing" && operation !== "receipt") ||
      (result.error !== undefined &&
        (typeof result.error !== "string" ||
          !/^[a-z0-9_]{1,96}$/.test(result.error))) ||
      (result.turnId != null && !identity(result.turnId)) ||
      (result.position !== undefined &&
        (typeof result.position !== "number" ||
          !Number.isSafeInteger(result.position) ||
          result.position < 0)) ||
      (result.status === "accepted" &&
        (!identity(result.inputId) ||
          (mutation.origin
            ? result.disposition !== "started" &&
              result.disposition !== "steered"
            : result.disposition !== "queued")))
    )
      throw unavailable();
    return result;
  }

  /** Only the providerless catalog supplies this private recovery binding. */
  export function catalogDeliveryReceipt(mutation: Mutation, raw: unknown) {
    const value = scoped(raw, mutation.cwd, mutation.write);
    const { preparedRoute, ...publicResult } = value;
    const result = deliveryResult("receipt", mutation, publicResult);
    if (preparedRoute === undefined) return { result };
    const capture = fields(preparedRoute, [
      "connectionId",
      "model",
      "retainedWireModel",
      "retainedImageInput",
      "retainedSpeed",
    ]);
    const {
      connectionId,
      model,
      retainedWireModel,
      retainedImageInput,
      retainedSpeed,
    } = capture;
    if (
      result.settings !== "applied" ||
      result.status !== "unconfirmed" ||
      (connectionId !== null &&
        (typeof connectionId !== "string" ||
          !/^[a-f0-9]{64}$/.test(connectionId))) ||
      !isChatModelIdentifier(model) ||
      (retainedWireModel !== undefined &&
        !isChatModelIdentifier(retainedWireModel)) ||
      (retainedImageInput !== undefined &&
        (retainedWireModel === undefined ||
          typeof retainedImageInput !== "boolean")) ||
      (retainedSpeed !== undefined &&
        (retainedWireModel === undefined ||
          (retainedSpeed !== "fast" && retainedSpeed !== "ultrafast")))
    )
      throw unavailable();
    const bound: PreparedRoute = {
      connectionId,
      model,
      ...(typeof retainedWireModel === "string" && {
        retained: {
          wireModel: retainedWireModel,
          imageInput: retainedImageInput as boolean | undefined,
          speed: retainedSpeed as ChatModels.Retained["speed"],
        },
      }),
    };
    return { result, preparedRoute: bound };
  }

  /** Bind preparation, first observation and acceptance to one captured owner. */
  export async function deliver(
    request: Delivery,
    owner: {
      check(): void;
      attach(id: string): Promise<() => void>;
      call(method: string, mutation: Mutation): Promise<unknown>;
    }
  ): Promise<Row> {
    const { mutation } = request;
    let attached: (() => void) | undefined;
    const call = async (
      operation: "prepare" | "commit" | "receipt",
      prepared?: Row
    ) => {
      owner.check();
      attached?.();
      const raw = await owner.call(`_co.grida/chat/${operation}`, mutation);
      owner.check();
      attached?.();
      return deliveryResult(operation, mutation, raw, prepared);
    };
    if (request.kind === "receipt") return call("receipt");
    const prepared = await call("prepare");
    if (prepared.status !== "prepared") return prepared;
    try {
      attached = await owner.attach(prepared.threadId as string);
      owner.check();
      attached();
    } catch {
      return {
        ...prepared,
        status: "failed",
        error: "chat_attachment_unavailable",
      };
    }
    // A lost acknowledgement is never permission to submit a second time.
    const committed = await call("commit", prepared).catch(() => undefined);
    if (committed && committed.status !== "unconfirmed") return committed;
    const observed = await call("receipt", prepared).catch(() => undefined);
    if (
      observed &&
      (observed.status === "accepted" || observed.status === "failed")
    )
      return observed;
    // Preserve known creation and settings facts even if the reader failed.
    return (
      committed ?? {
        ...prepared,
        status: "unconfirmed",
        error: "chat_delivery_unconfirmed",
      }
    );
  }

  function scoped(value: unknown, cwd: string, request: Row) {
    const row = object(value);
    if (
      row.cwd !== cwd ||
      !identity(row.ownerId) ||
      (request.ownerId != null && request.ownerId !== row.ownerId) ||
      Buffer.byteLength(JSON.stringify(row)) > 8000
    )
      throw unavailable();
    return row;
  }

  function object(value: unknown): Row {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw invalid();
    return value as Row;
  }

  function fields(value: unknown, allowed: readonly string[]) {
    const row = object(value);
    if (Object.keys(row).some((key) => !allowed.includes(key))) throw invalid();
    return row;
  }

  function directory(value: unknown): value is string {
    return (
      typeof value === "string" &&
      path.isAbsolute(value) &&
      path.resolve(value) === value &&
      !/\p{Control}|\p{Surrogate}/u.test(value) &&
      Buffer.byteLength(value) <= 4096
    );
  }

  function identity(value: unknown): value is string {
    return (
      typeof value === "string" && /^[A-Za-z0-9_.:@/-]{1,256}$/.test(value)
    );
  }

  function invalid() {
    return new Error("invalid_request");
  }

  export function unavailable() {
    return new Error("chat_scope_unavailable");
  }
}
