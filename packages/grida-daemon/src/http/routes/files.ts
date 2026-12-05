/**
 * GRIDA-SEC-004 — `/files/*` routes.
 *
 * `register` is the ONLY route that accepts a path. Driven through a
 * host-adapter file-open or file-create capability. Idempotent:
 * same path → same docId.
 *
 * Read/write operate on docIds exclusively — the client never sends
 * a path through this surface. A compromised client with the basic-
 * auth token can only act on docIds previously handed out by
 * `register`, which the host adapter gates.
 *
 * Errors:
 * Known selection and save failures carry a path-free message and code.
 */

import type { Hono } from "hono";
import { filesIo } from "../../files/io";
import { FileRegistry } from "../../files/registry";
import { SvgDocumentRead } from "../../files/svg-document";
import type { FileRegistrationIdentity } from "../../protocol/resources";
import { body, v, type Validator } from "../validate";

const identityPart = (value: unknown): value is string =>
  typeof value === "string" && /^-?\d{1,24}$/.test(value);

function fileIdentity(
  value: unknown
): value is FileRegistrationIdentity["identity"] {
  if (!value || typeof value !== "object") return false;
  const { device, inode, birthTimeNs } = value as Record<string, unknown>;
  return (
    identityPart(device) && identityPart(inode) && identityPart(birthTimeNs)
  );
}

const registrationIdentity: Validator<FileRegistrationIdentity> = (value) => {
  if (value && typeof value === "object") {
    const { identity, parentIdentity } = value as Record<string, unknown>;
    if (fileIdentity(identity) && fileIdentity(parentIdentity))
      return { ok: true, value: { identity, parentIdentity } };
  }
  return { ok: false, error: "must identify a file and its parent" };
};

export function registerFilesRoutes(app: Hono, registry: FileRegistry) {
  app.post("/files/register", async (c) => {
    const r = await body(c, {
      path: v.string,
      require_existing: v.optional(v.boolean),
      expected: v.optional(registrationIdentity),
    });
    if (!r.ok) return r.res;
    try {
      return c.json({
        doc_id: registry.registerPath(r.data.path, {
          requireExisting: r.data.require_existing,
          expected: r.data.expected,
        }),
      });
    } catch (err) {
      if (err instanceof FileRegistry.Error)
        return c.json({ error: err.message, code: err.code }, status(err));
      throw err;
    }
  });

  app.post("/files/read", async (c) => {
    const r = await body(c, { doc_id: v.string });
    if (!r.ok) return r.res;
    try {
      return c.json(await filesIo.readFile(registry, r.data.doc_id));
    } catch (err) {
      if (err instanceof filesIo.DocIdNotFoundError) {
        return c.json({ error: "docId not registered" }, 404);
      }
      if (err instanceof SvgDocumentRead.TooLarge) {
        return c.json({ error: err.message, code: "file-too-large" }, 400);
      }
      if (err instanceof FileRegistry.Error)
        return c.json({ error: err.message, code: err.code }, status(err));
      throw err;
    }
  });

  app.post("/files/write", async (c) => {
    const r = await body(c, { doc_id: v.string, content: v.stringAllowEmpty });
    if (!r.ok) return r.res;
    try {
      return c.json(
        await filesIo.writeFile(registry, r.data.doc_id, r.data.content)
      );
    } catch (err) {
      if (err instanceof filesIo.DocIdNotFoundError) {
        return c.json({ error: "docId not registered" }, 404);
      }
      if (err instanceof FileRegistry.Error)
        return c.json({ error: err.message, code: err.code }, status(err));
      throw err;
    }
  });

  // External-file-change watcher deferred. SSE plumbing requires
  // chokidar (a sizable dep); revisit alongside any future
  // streaming-file work.
  app.post("/files/watch", (c) => c.json({ error: "not implemented" }, 501));
}

function status(error: FileRegistry.Error) {
  switch (error.code) {
    case "file-missing":
      return 404;
    case "file-invalid":
      return 400;
    case "file-changed":
      return 409;
    case "file-unavailable":
      return 503;
    case "save-unverified":
      return 500;
  }
}
