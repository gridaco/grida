// GRIDA-SEC-004 — only Main's admitted workspace registry supplies paths to the catalog host.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  DesktopChatCatalogPage,
  DesktopChatCatalogQuery,
  NativeChatReference,
  NativeChatReferenceMetadata,
  NativeChatReadChange,
  NativeChatRetainedTranscriptPage,
  NativeChatTranscriptOutline,
} from "@grida/desktop-bridge";
import {
  readNativeSessionList,
  RetainedTranscriptReplay,
  TranscriptOutline,
} from "./native-agent-chat";
import { NativeAgentProcess } from "./native-agent-process";
import { ChatStartupTiming } from "./chat-startup-timing";
import { NativeChatRoutes } from "./native-chat-routes";

type Location = {
  id: string;
  cwd: string;
  stateDir: string;
  /** A regular workspace grant captured by Main, never written to the manifest. */
  checkRoute?: () => void;
};
type Connection = Pick<
  NativeAgentProcess,
  "connected" | "request" | "close" | "terminated"
> &
  Partial<
    Pick<
      NativeAgentProcess,
      | "acceptsCatalogTranscript"
      | "acceptsTranscriptOutline"
      | "acceptsChatCoordination"
    >
  >;
type Options = {
  directory: string;
  locations(): Promise<Location[]>;
  location(id: string): Promise<Location>;
  resolve(id: string): Promise<{ root: string }>;
  start(
    registry: string,
    changed: (detail: unknown) => void,
    sessionUpdate: (detail: unknown) => void
  ): Promise<Connection | null>;
};
type Observer = { workspaceId?: string; changed: () => void };

function referenceStatus(
  archived: boolean,
  status: unknown
): NativeChatReferenceMetadata["status"] {
  if (archived) return "archived";
  switch (status) {
    case "idle":
    case "interrupted":
    case "needsAnswer":
    case "needsApproval":
    case "paused":
    case "running":
      return status;
  }
}

/** One catalog connection per Desktop profile, shared by its windows. */
export class LiveChatCatalog {
  static readonly workspaceLimit = 256;

  private readonly manifest: string;
  private readonly observers = new Set<Observer>();
  private generation = 0;
  private fullGeneration = -1;
  private manifestGeneration = -1;
  private locations = new Map<string, Location>();
  private registryWrite = Promise.resolve();
  private fullSync?: Promise<void>;
  private readonly transcripts = new Map<string, RetainedTranscriptReplay>();
  private transcriptReads = 0;
  private referenceReads = 0;
  private connection?: Connection;
  private subscribed?: Connection;
  private observation = Promise.resolve();
  private opening?: Promise<Connection | null>;
  private unsupported = false;
  private recovery?: ReturnType<typeof setTimeout>;
  private retryMs = 100;
  private closed = false;
  private disposed = false;
  private teardown?: Promise<void>;

  constructor(private readonly options: Options) {
    this.manifest = path.join(options.directory, "catalog-workspaces.json");
  }

  async membershipChanged() {
    this.generation++;
    try {
      if (this.fullGeneration >= 0 || this.fullSync) await this.sync();
      else
        await this.writeManifest(async () => {
          if (
            !this.closed &&
            this.manifestGeneration >= 0 &&
            this.manifestGeneration !== this.generation
          )
            await this.replaceLocations([], this.generation);
        });
    } catch {
      // A failed admission lookup revokes the manifest until a later verified read.
      this.invalidate();
    }
  }

  private async publish(locations: Location[]) {
    const workspaces = locations.map(({ cwd, stateDir }) => ({
      cwd,
      stateDir,
    }));
    const temporary = this.manifest + "." + randomUUID();
    try {
      await fs.writeFile(temporary, JSON.stringify({ workspaces }), {
        flag: "wx",
        mode: 0o600,
      });
      await fs.rename(temporary, this.manifest);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  private async sync(route?: string) {
    if (this.closed) throw new Error("chat_catalog_unavailable");
    // A drive absent during registration can return without a membership
    // event. Share one fresh registry read on a miss, never resolve the path.
    const cached = this.fullGeneration === this.generation;
    if (cached && (route === undefined || this.locations.has(route))) return;
    if (!this.fullSync) {
      this.fullSync = this.writeRegistry(cached).finally(() => {
        this.fullSync = undefined;
      });
    }
    await this.fullSync;
    if (this.closed) throw new Error("chat_catalog_unavailable");
    if (this.fullGeneration !== this.generation) await this.sync();
  }

  private async writeRegistry(refresh: boolean) {
    while (
      !this.closed &&
      (refresh || this.fullGeneration !== this.generation)
    ) {
      refresh = false;
      const generation = this.generation;
      try {
        const locations = await this.options.locations();
        await this.writeManifest(async () => {
          if (generation !== this.generation || this.closed) return;
          await this.replaceLocations(locations, generation);
          this.fullGeneration = generation;
        });
      } catch (error) {
        if (generation !== this.generation) continue;
        await this.writeManifest(async () => {
          if (
            this.closed ||
            this.generation !== generation ||
            (this.manifestGeneration === generation &&
              this.fullGeneration !== generation)
          )
            return;
          this.locations.clear();
          this.fullGeneration = -1;
          this.manifestGeneration = -1;
          await this.publish([]).catch(() =>
            fs.rm(this.manifest, { force: true })
          );
        });
        throw error;
      }
    }
  }

  private writeManifest(write: () => Promise<void>) {
    const pending = this.registryWrite.then(write);
    this.registryWrite = pending.catch(() => {});
    return pending;
  }

  private async replaceLocations(locations: Location[], generation: number) {
    if (
      new Set(locations.map(({ cwd }) => cwd)).size !== locations.length ||
      new Set(locations.map(({ id }) => id)).size !== locations.length
    )
      throw NativeChatRoutes.unavailable();
    const next = new Map<string, Location>();
    const current = this.fullGeneration === generation;
    let changed = !current || this.locations.size !== locations.length;
    for (const location of locations) {
      const previous = this.locations.get(location.cwd);
      // A miss for another root must not revoke a pending route. Keep its
      // original directory guard pinned while admission remains unchanged.
      const unchanged =
        current &&
        previous?.id === location.id &&
        previous.stateDir === location.stateDir &&
        Boolean(previous.checkRoute) === Boolean(location.checkRoute);
      if (!unchanged) changed = true;
      next.set(location.cwd, unchanged ? previous : location);
    }
    if (!changed) return;
    await this.publish(locations);
    this.locations = next;
    this.manifestGeneration = generation;
  }

  /** Pin a canonical destination to one admission in the complete registry.
   * Paths from requests are comparison keys only, never filesystem grants. */
  async captureRoute(cwd: string) {
    await this.sync(cwd);
    const generation = this.generation;
    const location = this.locations.get(cwd);
    const checkDirectory = location?.checkRoute;
    if (!location || !checkDirectory) throw NativeChatRoutes.unavailable();
    const check = () => {
      if (
        this.closed ||
        generation !== this.generation ||
        this.fullGeneration !== generation ||
        this.locations.get(cwd) !== location
      )
        throw NativeChatRoutes.unavailable();
      checkDirectory();
    };
    const validate = async () => {
      check();
      if ((await this.options.resolve(location.id)).root !== cwd)
        throw NativeChatRoutes.unavailable();
      check();
    };
    await validate();
    return { id: location.id, check, validate };
  }

  /** Read only through the providerless catalog, including for live stores.
   * There is no fallback to execution or detached writer commands. */
  async queryChat(
    request: Exclude<NativeChatRoutes.Request, { kind: "deliver" }>,
    check: () => void
  ): Promise<NativeChatRoutes.Reply> {
    check();
    const child = await this.connect();
    if (!child?.acceptsChatCoordination) throw NativeChatRoutes.unavailable();
    const current = () => {
      check();
      if (
        !child.connected ||
        this.connection !== child ||
        !child.acceptsChatCoordination
      )
        throw NativeChatRoutes.unavailable();
    };
    current();
    if (request.kind === "receipt") {
      const { mutation } = request;
      if (
        mutation.origin ||
        mutation.defaultSelection ||
        mutation.cwd !== request.cwd
      )
        throw NativeChatRoutes.unavailable();
      const raw = await child.request("_co.grida/chat/receipt", mutation, 8000);
      current();
      return {
        result: NativeChatRoutes.deliveryResult("receipt", mutation, raw),
        check: current,
      };
    }
    const result = await child.request(
      NativeChatRoutes.inspect,
      { cwd: request.cwd, query: request.query },
      8000
    );
    current();
    return {
      result: NativeChatRoutes.queryResult(request, result),
      check: current,
    };
  }

  /** Resolve both ends against the current registry and project display metadata. */
  async resolveReference(
    from: string,
    reference: NativeChatReference,
    check: () => void
  ) {
    if (this.referenceReads >= 16) throw NativeChatRoutes.unavailable();
    this.referenceReads++;
    try {
      check();
      const target = await this.captureRoute(reference.workspace);
      const sender = [...this.locations.values()].find(({ id }) => id === from);
      if (!sender) throw NativeChatRoutes.unavailable();
      const source =
        from === target.id ? target : await this.captureRoute(sender.cwd);
      const current = () => {
        check();
        target.check();
        source.check();
        if (source.id !== from) throw NativeChatRoutes.unavailable();
      };
      const { result, check: active } = await this.queryChat(
        {
          kind: "query",
          cwd: reference.workspace,
          query: {
            action: "read",
            metadataOnly: true,
            ownerId: reference.owner,
            threadId: reference.session,
          },
        },
        current
      );
      if (
        typeof result.archived !== "boolean" ||
        (result.title !== null &&
          (typeof result.title !== "string" ||
            Buffer.byteLength(result.title) > 1024 ||
            /\p{Control}|\p{Surrogate}/u.test(result.title)))
      )
        throw NativeChatRoutes.unavailable();
      if (source !== target) await source.validate();
      await target.validate();
      active();
      const status = referenceStatus(result.archived, result.status);
      return {
        result: {
          workspaceId: target.id,
          sessionId: reference.session,
          title: result.title,
          ...(status !== undefined && { status }),
        },
        check: active,
      };
    } finally {
      this.referenceReads--;
    }
  }

  private async admitTranscript(workspaceId: string) {
    if (this.closed) throw new Error("chat_catalog_unavailable");
    const generation = this.generation;
    const location = await this.options.location(workspaceId);
    await this.writeManifest(async () => {
      if (this.closed || generation !== this.generation)
        throw new Error("chat_catalog_unavailable");
      const current = this.locations.get(location.cwd);
      if (
        this.manifestGeneration === generation &&
        current?.id === workspaceId &&
        current.stateDir === location.stateDir
      )
        return;
      // Queue only publication so the requested workspace can be read even
      // while a different caller is still verifying a full catalog.
      const locations =
        this.manifestGeneration === generation
          ? [...this.locations.values()].filter(
              (entry) => entry.id !== workspaceId && entry.cwd !== location.cwd
            )
          : [];
      if (locations.length >= LiveChatCatalog.workspaceLimit)
        throw new Error("native_chat_catalog_workspace_limit");
      await this.replaceLocations([...locations, location], generation);
    });
    return { cwd: location.cwd, generation };
  }

  private invalidate(detail?: unknown) {
    const cwds = (detail as { cwds?: unknown } | null)?.cwds;
    const ids = Array.isArray(cwds)
      ? new Set(cwds.map((cwd) => this.locations.get(cwd)?.id))
      : null;
    for (const observer of this.observers) {
      if (!observer.workspaceId || !ids || ids.has(observer.workspaceId))
        observer.changed();
    }
  }

  private connect(): Promise<Connection | null> {
    if (this.closed)
      return Promise.reject(new Error("chat_catalog_unavailable"));
    if (this.unsupported) return Promise.resolve(null);
    if (this.connection?.connected) return Promise.resolve(this.connection);
    return (this.opening ??= this.open().finally(() => {
      this.opening = undefined;
    }));
  }

  private async open() {
    const child = await this.options.start(
      this.manifest,
      (detail) => this.invalidate(detail),
      (detail) => {
        const id = RetainedTranscriptReplay.requestId(detail);
        if (id) this.transcripts.get(id)?.receive(detail);
      }
    );
    if (!child) {
      this.unsupported = true;
      return null;
    }
    try {
      if (this.closed) throw new Error("chat_catalog_unavailable");
      this.connection = child;
      this.retryMs = 100;
      void child.terminated.then(() => {
        if (this.connection !== child) return;
        this.connection = undefined;
        this.reconnect();
      });
      return child;
    } catch (error) {
      if (this.connection === child) this.connection = undefined;
      await child.close();
      throw error;
    }
  }

  /** Order subscribe/unsubscribe when windows open or close during an ACP request. */
  private updateObservation(child: Connection) {
    const update = this.observation.then(async () => {
      if (this.closed || this.connection !== child || !child.connected) return;
      if (this.observers.size && this.subscribed !== child) {
        await child.request("_co.grida/catalog/subscribe", {});
        this.subscribed = child;
      } else if (!this.observers.size && this.subscribed === child) {
        await child.request("_co.grida/catalog/unsubscribe", {});
        this.subscribed = undefined;
      }
    });
    this.observation = update.catch(() => {});
    return update;
  }

  private reconnect() {
    if (this.closed || this.recovery || !this.observers.size) return;
    this.recovery = setTimeout(() => {
      this.recovery = undefined;
      if (!this.observers.size) return;
      void this.sync()
        .then(() => this.connect())
        .then(async (child) => {
          if (child) await this.updateObservation(child);
        })
        .then(
          () => this.invalidate(),
          () => this.reconnect()
        );
    }, this.retryMs);
    this.recovery.unref();
    this.retryMs = Math.min(this.retryMs * 2, 5000);
  }

  async observe(workspaceId: string | undefined, changed: () => void) {
    if (workspaceId) await this.options.resolve(workspaceId);
    if (this.unsupported) return null;
    if (this.observers.size >= 64) throw new Error("native_chat_catalog_busy");
    const observer = { workspaceId, changed };
    this.observers.add(observer);
    try {
      await this.sync();
      const child = await this.connect();
      if (child) {
        await this.updateObservation(child);
        return () => {
          this.observers.delete(observer);
          if (!this.observers.size && this.connection)
            void this.updateObservation(this.connection).catch(() => {});
        };
      }
    } catch (error) {
      this.observers.delete(observer);
      throw error;
    }
    this.observers.delete(observer);
    return null;
  }

  list(
    query: DesktopChatCatalogQuery,
    check: () => void
  ): Promise<DesktopChatCatalogPage | null> {
    return this.readPage(query, check, true);
  }

  private async readPage(
    query: DesktopChatCatalogQuery,
    check: () => void,
    refreshMembership: boolean
  ): Promise<DesktopChatCatalogPage | null> {
    if (this.unsupported) return null;
    await this.sync();
    const connection = await this.connect();
    if (!connection) return null;
    const cwd = query.workspaceId
      ? (await this.options.resolve(query.workspaceId)).root
      : undefined;
    // A removable workspace can return without another registration event.
    if (cwd && this.locations.get(cwd)?.id !== query.workspaceId) {
      this.generation++;
      await this.sync();
    }
    const generation = this.generation;
    check();
    const raw = await connection
      .request("session/list", {
        ...(cwd && { cwd }),
        ...(query.cursor && { cursor: query.cursor }),
        _meta: {
          "co.grida/catalogOrder": "messageActivity",
          "co.grida/catalogLimit": query.limit ?? 32,
        },
      })
      .catch((error) => {
        if (
          error instanceof Error &&
          ["invalid_session_cursor", "catalog_scope_changed"].includes(
            error.message
          )
        )
          throw new Error("native_chat_catalog_cursor_invalid");
        throw error;
      });
    const page = readNativeSessionList(
      raw,
      cwd ?? new Set(this.locations.keys()),
      query.cursor ?? null
    );
    const rows = page.sessions.map((row) => {
      const location = this.locations.get(row.cwd);
      if (!location || (query.workspaceId && location.id !== query.workspaceId))
        throw new Error("chat_catalog_unavailable");
      return {
        workspaceId: location.id,
        sessionId: row.sessionId,
        title: row.title,
        lastMessageAtMs: row.lastMessageAtMs ?? null,
        lastActivityAtMs: row.lastActivityAtMs,
        readState: row.readState,
        running:
          row.running ??
          page.runningSessionIds?.includes(row.sessionId) ??
          false,
        inputNeeded:
          row.inputNeeded ??
          page.inputNeededSessionIds?.includes(row.sessionId),
      };
    });
    const roots = new Set(page.sessions.map((row) => row.cwd));
    if (cwd) roots.add(cwd);
    for (const root of roots) {
      const id = this.locations.get(root)?.id;
      if (!id) throw new Error("chat_catalog_unavailable");
      try {
        if ((await this.options.resolve(id)).root !== root)
          throw new Error("chat_catalog_unavailable");
      } catch (error) {
        // An external drive may disappear without a registry event. Publish
        // the verified grants before querying the surviving workspaces again.
        if (cwd || !refreshMembership) throw error;
        this.generation++;
        await this.sync();
        if (this.locations.get(root)?.id === id) throw error;
        if (query.cursor) throw new Error("native_chat_catalog_cursor_invalid");
        check();
        return this.readPage(query, check, false);
      }
    }
    check();
    if (this.closed || generation !== this.generation)
      throw new Error("native_chat_catalog_cursor_invalid");
    return {
      entries: rows,
      nextCursor: page.nextCursor,
      ...(page.hasUnreadChats !== undefined && {
        hasUnreadChats: page.hasUnreadChats,
      }),
    };
  }

  async setReadState(
    workspaceId: string,
    sessionId: string,
    change: NativeChatReadChange,
    check: () => void
  ) {
    if (this.unsupported)
      throw new Error("native_chat_catalog_query_unavailable");
    await this.sync();
    const child = await this.connect();
    if (!child) throw new Error("native_chat_catalog_query_unavailable");
    const { root: cwd } = await this.options.resolve(workspaceId);
    if (this.locations.get(cwd)?.id !== workspaceId)
      throw new Error("chat_catalog_unavailable");
    check();
    const { kind: action, ...basis } = change;
    await child.request("_co.grida/session/read-state", {
      cwd,
      sessionId,
      action,
      ...basis,
    });
    check();
  }

  async transcriptPage(
    workspaceId: string,
    sessionId: string,
    before: string | undefined,
    check: () => void
  ): Promise<NativeChatRetainedTranscriptPage | null> {
    return this.readTranscript(workspaceId, check, async (child, cwd) => {
      const replay = new RetainedTranscriptReplay(sessionId);
      const request = replay.request(cwd, before);
      this.transcripts.set(replay.requestId, replay);
      try {
        const raw = await child.request(
          "_co.grida/catalog/transcript",
          request
        );
        return () => replay.finish(raw);
      } finally {
        this.transcripts.delete(replay.requestId);
      }
    });
  }

  async transcriptOutline(
    workspaceId: string,
    sessionId: string,
    before: string | undefined,
    check: () => void
  ): Promise<NativeChatTranscriptOutline | null> {
    return this.readTranscript(workspaceId, check, async (child, cwd) => {
      if (!child.acceptsTranscriptOutline) return null;
      const raw = await child.request("_co.grida/catalog/transcript-outline", {
        cwd,
        ...TranscriptOutline.request(sessionId, before),
      });
      return () => TranscriptOutline.read(raw);
    });
  }

  private async readTranscript<T>(
    workspaceId: string,
    check: () => void,
    read: (child: Connection, cwd: string) => Promise<(() => T) | null>
  ): Promise<T | null> {
    if (this.unsupported) return null;
    const { cwd, generation } = await ChatStartupTiming.measure(
      "catalog-admission",
      () => this.admitTranscript(workspaceId)
    );
    check();
    const child = await ChatStartupTiming.measure("catalog-connect", () =>
      this.connect()
    );
    if (!child?.acceptsCatalogTranscript) return null;
    if (this.closed || generation !== this.generation)
      throw new Error("chat_catalog_unavailable");
    check();
    if (this.transcriptReads >= 16) return null;
    this.transcriptReads++;
    try {
      // Drop the response before decoding it if this workspace was revoked.
      const finish = await ChatStartupTiming.measure("catalog-transcript", () =>
        read(child, cwd)
      );
      if (
        this.closed ||
        this.connection !== child ||
        (await this.options.resolve(workspaceId)).root !== cwd ||
        generation !== this.generation
      )
        throw new Error("chat_catalog_unavailable");
      check();
      return finish ? finish() : null;
    } finally {
      this.transcriptReads--;
    }
  }

  reset(shutdown = false) {
    this.closed = true;
    this.disposed ||= shutdown;
    return (this.teardown ??= this.closeConnection().finally(() => {
      this.teardown = undefined;
      if (this.disposed) this.observers.clear();
      else {
        this.closed = false;
        this.reconnect();
      }
    }));
  }

  private async closeConnection() {
    clearTimeout(this.recovery);
    this.recovery = undefined;
    await this.fullSync?.catch(() => {});
    await this.registryWrite;
    await this.opening?.catch(() => {});
    const child = this.connection;
    this.connection = undefined;
    await child?.close();
    this.subscribed = undefined;
    this.locations.clear();
    this.fullGeneration = -1;
    this.manifestGeneration = -1;
    this.generation++;
    await fs.rm(this.manifest, { force: true });
  }
}
