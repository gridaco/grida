/**
 * GRIDA-SEC-004 — `/workspaces/*` routes.
 *
 * Two surfaces in one file:
 *
 *   1. Registry: `list`, `find`, `open`, `pin`, `forget`. The welcome page
 *      lists "Recent Workspaces." A workspace route resolves one registered id.
 *   2. Filesystem (workspace-scoped, opaque-id addressing):
 *      `readdir`, `readfile`, `writefile`. Client talks in
 *      `{workspaceId, relPath}` — agent host resolves against the
 *      workspace's `root` and enforces containment in `workspace/fs.ts`.
 *
 * Why route the workspace fs through `/workspaces/*` rather than
 * `/files/*`: `/files/*` is opaque-docId-addressed because the client
 * isn't supposed to know the path. For a workspace tree the client
 * already knows the workspace root (it shows it in the title bar) —
 * an opaque docId per file would force a register-on-every-click dance
 * for no privacy gain. `{workspaceId, relPath}` is the natural shape.
 *
 * Auth/Origin/Referer guards from the global middleware apply.
 */
import { Readable } from "node:stream";
import type { Context, Hono } from "hono";
import type { Workspace, WorkspaceRegistry } from "../../workspaces";
import { workspaceFs } from "../../workspaces/fs";
import { workspaceFileResponse } from "../workspace-file-response";
import { body, v } from "../validate";

/**
 * Buffered binary resources cross the loopback route as base64-in-JSON, so
 * they still need a finite ceiling. Keep this separate from the 1 MiB
 * source-text budget: 8 MiB covers ordinary generated images without making
 * whole-file buffering the general media transport.
 */
export const MAX_BUFFERED_WORKSPACE_RESOURCE_BYTES = 8 * 1024 * 1024;

/**
 * Resolve a workspace by id, or return a 404 JSON response. Caller
 * does `if (ws instanceof Response) return ws;` to short-circuit.
 */
async function requireWorkspace(
  c: Context,
  registry: Pick<WorkspaceRegistry, "findById">,
  id: string
): Promise<Workspace | Response> {
  const ws = await registry.findById(id);
  if (ws) return ws;
  return c.json(
    { error: "workspace not found", code: "workspace-not-found" },
    404
  );
}

export function registerWorkspacesRoutes(
  app: Hono,
  registry: WorkspaceRegistry
) {
  app.post("/workspaces/list", async (c) => c.json(await registry.list()));

  app.post("/workspaces/find", async (c) => {
    const r = await body(c, {
      id: v.matching(/^[a-f0-9]{16}$/, "invalid workspace id"),
    });
    if (!r.ok) return r.res;
    return c.json(await registry.findById(r.data.id));
  });

  app.post("/workspaces/open", async (c) => {
    const r = await body(c, {
      path: v.string,
      registered_only: v.optional(v.boolean),
    });
    if (!r.ok) return r.res;
    try {
      const workspace = await registry.open(r.data.path, {
        registeredOnly: r.data.registered_only,
      });
      return c.json(workspace);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "couldn't open workspace";
      return c.json({ error: message }, 400);
    }
  });

  // POST /workspaces/create { name? } → Workspace | 400
  // GRIDA-SEC-004 — auto-create a fresh EMPTY project under the host's managed
  // root. `name` is slugified; the registry mints + realpath-contains +
  // registers, writing NO document (the agent creates that). 400 on a host
  // without a managed root wired (`projects-root-not-configured`).
  app.post("/workspaces/create", async (c) => {
    const r = await body(c, { name: v.optional(v.string) });
    if (!r.ok) return r.res;
    try {
      const workspace = await registry.createProject({ name: r.data.name });
      return c.json(workspace);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "couldn't create project";
      return c.json({ error: message }, 400);
    }
  });

  app.post("/workspaces/pin", async (c) => {
    const r = await body(c, { id: v.string, pinned: v.boolean });
    if (!r.ok) return r.res;
    await registry.pin(r.data.id, r.data.pinned);
    return c.json({});
  });

  app.post("/workspaces/forget", async (c) => {
    const r = await body(c, { id: v.string });
    if (!r.ok) return r.res;
    await registry.forget(r.data.id);
    return c.json({});
  });
  registerWorkspaceFileRoutes(app, registry);
}

export function registerWorkspaceFileRoutes(
  app: Hono,
  registry: Pick<WorkspaceRegistry, "findById">
) {
  // ── filesystem surface ─────────────────────────────────────────

  // POST /workspaces/readdir { workspaceId, relPath? } → entries[]
  // Lists immediate children of relPath. relPath defaults to ""
  // (workspace root). Returns 404 when workspaceId is unknown
  // (forgotten or never opened); 400 on path escape; 500 on
  // unexpected fs errors. ENOENT/ENOTDIR/EACCES surface as 4xx via
  // their Node `code`.
  app.post("/workspaces/readdir", async (c) => {
    const r = await body(c, {
      workspace_id: v.string,
      rel_path: v.optional(v.stringAllowEmpty),
    });
    if (!r.ok) return r.res;
    const workspace = await requireWorkspace(c, registry, r.data.workspace_id);
    if (workspace instanceof Response) return workspace;
    try {
      const entries = await workspaceFs.readDir(
        workspace,
        r.data.rel_path ?? ""
      );
      return c.json(entries);
    } catch (err) {
      return mapFsError(err, c);
    }
  });

  // POST /workspaces/readfile { workspace_id, rel_path, svg_document? }
  app.post("/workspaces/readfile", async (c) => {
    const r = await body(c, {
      workspace_id: v.string,
      rel_path: v.string,
      svg_document: v.optional(v.boolean),
    });
    if (!r.ok) return r.res;
    const workspace = await requireWorkspace(c, registry, r.data.workspace_id);
    if (workspace instanceof Response) return workspace;
    try {
      const result = r.data.svg_document
        ? await workspaceFs.readSvgDocument(workspace, r.data.rel_path)
        : await workspaceFs.readFile(workspace, r.data.rel_path);
      return c.json(result);
    } catch (err) {
      return mapFsError(err, c);
    }
  });

  // POST /workspaces/readfilebytes { workspaceId, relPath }
  //   → {base64, size, mtime}
  // Buffered resource fallback for consumers that cannot use the streamed
  // /workspaces/file route. Its 8 MiB cap is intentionally distinct from the
  // 1 MiB source-text policy; no UTF-8 check applies.
  app.post("/workspaces/readfilebytes", async (c) => {
    const r = await body(c, {
      workspace_id: v.string,
      rel_path: v.string,
    });
    if (!r.ok) return r.res;
    const workspace = await requireWorkspace(c, registry, r.data.workspace_id);
    if (workspace instanceof Response) return workspace;
    try {
      const result = await workspaceFs.readFileBytes(
        workspace,
        r.data.rel_path,
        { max_bytes: MAX_BUFFERED_WORKSPACE_RESOURCE_BYTES }
      );
      return c.json(result);
    } catch (err) {
      return mapFsError(err, c);
    }
  });

  // GET /workspaces/file?workspace_id=&rel_path=  → streamed file bytes
  //
  // GRIDA-SEC-004 — the streamed sibling of /readfilebytes for the desktop
  // media viewer. Unlike the base64 POST routes this NEVER buffers the
  // whole file: it stats for size, honors a Range request, and pipes a
  // `fs.createReadStream` straight to the response (constant memory, no size
  // cap). The desktop `grida-workspace://` privileged protocol proxies to this
  // route, forwarding the inbound Range header + the same Basic-Auth the other
  // workspace reads use — containment is the same `workspaceFs` check, so the
  // Electron main process gains no independent fs authority. GET (not POST) so
  // Range/caching semantics are conventional; still behind the global
  // Auth/Origin/Referer middleware.
  app.get("/workspaces/file", async (c) => {
    const workspaceId = c.req.query("workspace_id");
    const relPath = c.req.query("rel_path");
    if (!workspaceId || relPath === undefined) {
      return c.json({ error: "workspace_id and rel_path are required" }, 400);
    }
    const workspace = await requireWorkspace(c, registry, workspaceId);
    if (workspace instanceof Response) return workspace;

    let file: Awaited<ReturnType<typeof workspaceFs.openFile>>;
    try {
      file = await workspaceFs.openFile(workspace, relPath);
    } catch (err) {
      return mapFsError(err, c);
    }

    try {
      return await workspaceFileResponse(relPath, c.req.header("range"), {
        size: file.size,
        close: file.close,
        stream: (offset, length) =>
          Readable.toWeb(
            file.stream({ start: offset, end: offset + length - 1 })
          ) as unknown as ReadableStream<Uint8Array>,
      });
    } catch (err) {
      await file.close();
      return mapFsError(err, c);
    }
  });

  // POST /workspaces/writefile
  //   { workspaceId, relPath, content, expected_mtime? } → {mtime}
  // expected_mtime is the optimistic-concurrency token:
  // when present and the file on disk has advanced past it, the write is
  // rejected with 409 `modified-since` carrying the current mtime.
  app.post("/workspaces/writefile", async (c) => {
    const r = await body(c, {
      workspace_id: v.string,
      rel_path: v.string,
      content: v.stringAllowEmpty,
      expected_mtime: v.optional(v.number),
    });
    if (!r.ok) return r.res;
    const workspace = await requireWorkspace(c, registry, r.data.workspace_id);
    if (workspace instanceof Response) return workspace;
    try {
      const result = await workspaceFs.writeFile(
        workspace,
        r.data.rel_path,
        r.data.content,
        { expected_mtime: r.data.expected_mtime }
      );
      return c.json(result);
    } catch (err) {
      return mapFsError(err, c);
    }
  });
}

/**
 * Translate a thrown fs error into a structured 4xx/5xx JSON response.
 * `workspaceFs.Exception` carries our policy errors (escape, oversize,
 * binary, etc.); raw Node errors with `code` map to ENOENT/EACCES/etc.
 */
function mapFsError(err: unknown, c: Context) {
  if (err instanceof workspaceFs.Exception) {
    const status =
      err.detail.code === "path-escapes-workspace"
        ? 403
        : err.detail.code === "modified-since"
          ? 409
          : 400;
    return c.json(
      {
        error: err.detail.code,
        code: err.detail.code,
        rel_path: err.detail.rel_path,
        size: err.detail.size,
        mtime: err.detail.mtime,
      },
      status
    );
  }
  const nodeErr = err as NodeJS.ErrnoException;
  if (nodeErr && typeof nodeErr.code === "string") {
    if (nodeErr.code === "ENOENT")
      return c.json({ error: "not found", code: "enoent" }, 404);
    if (nodeErr.code === "EACCES" || nodeErr.code === "EPERM")
      return c.json({ error: "permission denied", code: nodeErr.code }, 403);
    // O_NOFOLLOW open of a (race-)swapped symlink target — treat as an escape.
    if (nodeErr.code === "ELOOP")
      return c.json({ error: "symlink not allowed", code: "eloop" }, 403);
    if (nodeErr.code === "ENOTDIR")
      return c.json({ error: "not a directory", code: "enotdir" }, 400);
    if (nodeErr.code === "EISDIR")
      return c.json({ error: "is a directory", code: "eisdir" }, 400);
  }
  console.error("[grida-daemon] workspaces fs error:", err);
  return c.json({ error: "internal error" }, 500);
}
