/**
 * Contract pins — DaemonServer lifecycle + the GRIDA-SEC-004 HTTP
 * perimeter (Basic Auth / Referer / Origin), exercised through both a REAL
 * loopback socket and standard Request delivery against the same production
 * middleware stack (cors → referer → auth, see `http/server.ts`).
 *
 * Maps to docs/wg/ai/grida/architecture.md §Test pins:
 *   - describe("DaemonServer lifecycle")            — start / stop / idempotent
 *     + the tenant drain-before-cleanup ordering of the seam.
 *   - describe("HTTP wire — perimeter ...") and standard Request delivery —
 *     the auth/referer/origin subset of the "HTTP wire" block. Tenant-route
 *     pins (run/stream/events/sessions) live in tenant package tests.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DaemonServer } from "./daemon-server";
import type { MediaPersistence } from "./media";
import { DaemonTransport } from "./transport";
import { WorkspaceRegistry } from "./workspaces";
import type { DaemonTenant } from "./http/server";
import type { DaemonCapabilities } from "./protocol/handshake";

const PASSWORD = "test-password-abc123";
// A referer under the host-declared client path — clears the
// referer guard. The origin header alone is browser-CORS territory.
const VALID_REFERER = "https://client.example/client/doc";
const VALID_ORIGIN = "https://client.example";
const HTTP_ACCESS = {
  allowed_origins: [VALID_ORIGIN],
  allowed_referer_paths: ["/client"],
} as const;

async function makeDaemon(
  opts: {
    capabilities?: Partial<DaemonCapabilities>;
    tenants?: readonly DaemonTenant[];
    port?: number;
    media_root?: string;
    managed_projects?: boolean;
  } = {}
): Promise<{ daemon: DaemonServer; base_dir: string }> {
  const baseDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "grida-daemon-test-")
  );
  const daemon = new DaemonServer({
    password: PASSWORD,
    capabilities: opts.capabilities,
    tenants: opts.tenants,
    user_data_path: baseDir,
    projects_root: opts.managed_projects
      ? path.join(baseDir, "projects")
      : undefined,
    media_root: opts.media_root,
    http_access: HTTP_ACCESS,
    port: opts.port ?? 0,
  });
  return { daemon, base_dir: baseDir };
}

function authedHeaders(): Record<string, string> {
  return {
    authorization: DaemonTransport.buildBasicAuthHeader(PASSWORD),
    referer: VALID_REFERER,
    origin: VALID_ORIGIN,
  };
}

function request(
  pathname: string,
  headers: Record<string, string> = authedHeaders()
): Request {
  return new Request(`http://daemon.invalid${pathname}`, {
    method: "POST",
    headers,
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("DaemonServer lifecycle", () => {
  let daemon: DaemonServer;
  let baseDir: string;

  beforeEach(async () => {
    ({ daemon, base_dir: baseDir } = await makeDaemon());
  });
  afterEach(async () => {
    await daemon.stop();
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it("start() binds HTTP and returns when ready", async () => {
    const starting = daemon.start();
    await Promise.all([starting, daemon.start()]);
    const port = daemon.port;
    expect(port).toBeGreaterThan(0);
    await expect(daemon.start()).resolves.toBeUndefined();
    expect(daemon.port).toBe(port);

    // A fully-authorized request reaches the handshake handler — proof
    // the socket is bound AND the middleware stack is wired.
    const res = await fetch(`http://127.0.0.1:${daemon.port}/handshake`, {
      method: "POST",
      headers: authedHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { protocol: number };
    expect(body.protocol).toBe(1);
  });

  it("stop() is idempotent", async () => {
    await daemon.start();
    await daemon.stop();
    await expect(daemon.stop()).resolves.toBeUndefined();
    expect(() => daemon.port).toThrow("requires a bound listener");
  });
});

describe("DaemonServer listener-independent lifecycle", () => {
  it("starts without binding a socket and accepts standard Requests", async () => {
    // Occupying the configured port proves `listen: false` does not merely
    // hide a listener: startup must succeed without attempting a bind.
    const occupied = createServer();
    await new Promise<void>((resolve, reject) => {
      occupied.once("error", reject);
      occupied.listen(0, "127.0.0.1", resolve);
    });
    const occupiedPort = (occupied.address() as AddressInfo).port;
    const { daemon, base_dir } = await makeDaemon({ port: occupiedPort });

    try {
      await daemon.start({ listen: false });
      expect(() => daemon.port).toThrow("requires a bound listener");

      const res = await daemon.fetch(request("/handshake"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { protocol: number };
      expect(body.protocol).toBe(1);
    } finally {
      await daemon.stop();
      await new Promise<void>((resolve, reject) => {
        occupied.close((err) => (err ? reject(err) : resolve()));
      });
      await fs.rm(base_dir, { recursive: true, force: true });
    }
  });

  it("refuses request delivery outside a running lifecycle", async () => {
    const { daemon, base_dir } = await makeDaemon();
    try {
      await expect(daemon.fetch(request("/handshake"))).rejects.toThrow(
        "requires a running daemon"
      );

      await daemon.start({ listen: false });
      await daemon.stop();

      await expect(daemon.fetch(request("/handshake"))).rejects.toThrow(
        "requires a running daemon"
      );
      await expect(daemon.start({ listen: false })).rejects.toThrow(
        "after shutdown began"
      );
    } finally {
      await daemon.stop();
      await fs.rm(base_dir, { recursive: true, force: true });
    }
  });

  it("keeps the first start mode immutable and same-mode starts idempotent", async () => {
    const { daemon, base_dir } = await makeDaemon();
    try {
      const starting = daemon.start({ listen: false });
      await expect(daemon.start()).rejects.toThrow("cannot change listen mode");
      await starting;
      await expect(daemon.start({ listen: false })).resolves.toBeUndefined();
    } finally {
      await daemon.stop();
      await fs.rm(base_dir, { recursive: true, force: true });
    }
  });

  it("drains and cleans a socketless tenant exactly once", async () => {
    const order: string[] = [];
    const tenant: DaemonTenant = {
      register: (app) => {
        app.post("/tenant/ping", (c) => c.json({ ok: true }));
        return {
          drain: () => order.push("drain"),
          cleanup: () => order.push("cleanup"),
        };
      },
    };
    const { daemon, base_dir } = await makeDaemon({ tenants: [tenant] });
    try {
      await daemon.start({ listen: false });
      const res = await daemon.fetch(request("/tenant/ping"));
      expect(res.status).toBe(200);

      const stopping = daemon.stop();
      await expect(daemon.fetch(request("/tenant/ping"))).rejects.toThrow(
        "requires a running daemon"
      );
      await Promise.all([stopping, daemon.stop()]);
      expect(order).toEqual(["drain", "cleanup"]);
      expect(() => daemon.port).toThrow("requires a bound listener");
    } finally {
      await daemon.stop();
      await fs.rm(base_dir, { recursive: true, force: true });
    }
  });

  it("serializes shutdown racing socketless startup", async () => {
    const order: string[] = [];
    const tenant: DaemonTenant = {
      register: () => ({
        drain: () => order.push("drain"),
        cleanup: () => order.push("cleanup"),
      }),
    };
    const { daemon, base_dir } = await makeDaemon({ tenants: [tenant] });
    try {
      const starting = daemon.start({ listen: false });
      const stopping = daemon.stop();
      await Promise.all([starting, stopping, daemon.stop()]);

      expect(order).toEqual(["drain", "cleanup"]);
      await expect(daemon.fetch(request("/handshake"))).rejects.toThrow(
        "requires a running daemon"
      );
    } finally {
      await daemon.stop();
      await fs.rm(base_dir, { recursive: true, force: true });
    }
  });

  it("aborts a pending direct handler before tenant cleanup", async () => {
    const entered = deferred();
    const order: string[] = [];
    const tenant: DaemonTenant = {
      register: (app) => {
        app.post("/tenant/pending", async (c) => {
          entered.resolve();
          await new Promise<void>((resolve) => {
            c.req.raw.signal.addEventListener(
              "abort",
              () => {
                order.push("request-abort");
                resolve();
              },
              { once: true }
            );
          });
          return c.json({ ok: true });
        });
        return {
          drain: () => order.push("drain"),
          cleanup: () => order.push("cleanup"),
        };
      },
    };
    const { daemon, base_dir } = await makeDaemon({ tenants: [tenant] });
    try {
      await daemon.start({ listen: false });
      const response = daemon.fetch(request("/tenant/pending"));
      await entered.promise;

      const stopping = daemon.stop();
      await expect(response).rejects.toThrow("DaemonServer stopped");
      await stopping;

      expect(order).toEqual(["drain", "request-abort", "cleanup"]);
    } finally {
      await daemon.stop();
      await fs.rm(base_dir, { recursive: true, force: true });
    }
  });

  it("waits for returned response-body cancellation before tenant cleanup", async () => {
    const cancelStarted = deferred();
    const allowCancel = deferred();
    const order: string[] = [];
    const tenant: DaemonTenant = {
      register: (app) => {
        app.post("/tenant/stream", () => {
          const body = new ReadableStream<Uint8Array>({
            start: (controller) => {
              controller.enqueue(new Uint8Array([1]));
            },
            cancel: async () => {
              order.push("body-cancel");
              cancelStarted.resolve();
              await allowCancel.promise;
              order.push("body-cancelled");
            },
          });
          return new Response(body);
        });
        return {
          drain: () => order.push("drain"),
          cleanup: () => order.push("cleanup"),
        };
      },
    };
    const { daemon, base_dir } = await makeDaemon({ tenants: [tenant] });
    try {
      await daemon.start({ listen: false });
      await daemon.fetch(request("/tenant/stream"));

      const stopping = daemon.stop();
      await cancelStarted.promise;
      expect(order).toEqual(["drain", "body-cancel"]);

      allowCancel.resolve();
      await stopping;
      expect(order).toEqual([
        "drain",
        "body-cancel",
        "body-cancelled",
        "cleanup",
      ]);
    } finally {
      allowCancel.resolve();
      await daemon.stop();
      await fs.rm(base_dir, { recursive: true, force: true });
    }
  });
});

describe("DaemonServer tenant seam", () => {
  it("supplies persistence-only media authority when configured", async () => {
    const seen: Array<MediaPersistence | null> = [];
    const tenant: DaemonTenant = {
      register: (_app, services) => {
        seen.push(services.media);
        return {};
      },
    };
    const mediaBase = await fs.mkdtemp(
      path.join(os.tmpdir(), "grida-daemon-media-test-")
    );
    const absent = await makeDaemon({ tenants: [tenant] });
    const configured = await makeDaemon({
      tenants: [tenant],
      media_root: path.join(mediaBase, "media"),
    });
    try {
      await absent.daemon.start({ listen: false });
      await configured.daemon.start({ listen: false });
      expect(seen[0]).toBeNull();
      expect(Object.isFrozen(seen[1]!)).toBe(true);
      expect(Object.keys(seen[1]!)).toEqual(["save"]);
      expect("resolvePath" in seen[1]!).toBe(false);
      const input = {
        file_name: "scene.glb",
        media_type: "model/gltf-binary",
        bytes: new Uint8Array([1, 2, 3]),
      };
      const operationId = "ca22db2f6b6f4167a1c4465893de271a";
      const saved = await seen[1]!.save(input, operationId);
      expect(saved).toMatchObject({
        file_name: "scene.glb",
        media_type: "model/gltf-binary",
      });
      await expect(seen[1]!.save(input, operationId)).resolves.toEqual(saved);
    } finally {
      await absent.daemon.stop();
      await configured.daemon.stop();
      await fs.rm(absent.base_dir, { recursive: true, force: true });
      await fs.rm(configured.base_dir, { recursive: true, force: true });
      await fs.rm(mediaBase, { recursive: true, force: true });
    }
  });

  it("stop() drains tenant work BEFORE tenant cleanup, then refuses connections", async () => {
    // Stands in for a tenant: `drain` aborts in-flight upstream work;
    // `cleanup` releases tenant stores. The seam contract is the ordering —
    // work reacting to the abort must still find its store open (see
    // DaemonServer.stop()).
    const order: string[] = [];
    const tenant: DaemonTenant = {
      register: (app) => {
        app.post("/tenant/ping", (c) => c.json({ ok: true }));
        return {
          capabilities: {
            images: true,
            three_d: true,
            music: true,
            sound_effects: false,
            text_to_speech: true,
          },
          drain: () => order.push("drain"),
          cleanup: () => order.push("cleanup"),
        };
      },
    };
    const { daemon, base_dir } = await makeDaemon({ tenants: [tenant] });
    try {
      await daemon.start();
      const base = `http://127.0.0.1:${daemon.port}`;

      // The tenant route is mounted behind the same perimeter. Valid
      // referer/origin so the request clears the referer guard and the
      // missing credential isolates the auth 401 (not a referer 403).
      const unauthed = await fetch(`${base}/tenant/ping`, {
        method: "POST",
        headers: { referer: VALID_REFERER, origin: VALID_ORIGIN },
      });
      expect(unauthed.status).toBe(401);
      const authed = await fetch(`${base}/tenant/ping`, {
        method: "POST",
        headers: authedHeaders(),
      });
      expect(authed.status).toBe(200);

      // The tenant's capability flags merge into the handshake response.
      const handshake = await fetch(`${base}/handshake`, {
        method: "POST",
        headers: authedHeaders(),
      });
      const body = (await handshake.json()) as {
        capabilities: DaemonCapabilities;
        supports: string[];
      };
      expect(body.capabilities.images).toBe(true);
      expect(body.capabilities.secrets).toBe(false);
      expect(body.capabilities.three_d).toBe(true);
      expect(body.capabilities.music).toBe(true);
      expect(body.capabilities.sound_effects).toBe(false);
      expect(body.capabilities.text_to_speech).toBe(true);
      expect(body.supports).toContain("images@1");
      expect(body.supports).toContain("three-d@1");
      expect(body.supports).toContain("music@1");
      expect(body.supports).not.toContain("sound-effects@1");
      expect(body.supports).toContain("text-to-speech@1");

      const port = daemon.port;
      await daemon.stop();
      expect(order).toEqual(["drain", "cleanup"]);
      await expect(
        fetch(`http://127.0.0.1:${port}/handshake`, {
          method: "POST",
          headers: authedHeaders(),
        })
      ).rejects.toThrow("fetch failed");
    } finally {
      await daemon.stop();
      await fs.rm(base_dir, { recursive: true, force: true });
    }
  });

  it("a bare daemon (no tenants) serves only its own capabilities", async () => {
    const { daemon, base_dir } = await makeDaemon();
    try {
      await daemon.start();
      const base = `http://127.0.0.1:${daemon.port}`;
      const res = await fetch(`${base}/handshake`, {
        method: "POST",
        headers: authedHeaders(),
      });
      const body = (await res.json()) as {
        capabilities: DaemonCapabilities;
        supports: string[];
      };
      expect(body.capabilities.files).toBe(true);
      expect(body.capabilities.recent).toBe(true);
      expect(body.capabilities.workspaces).toBe(true);
      expect("agent" in body.capabilities).toBe(false);
      expect("sessions" in body.capabilities).toBe(false);
      expect("shell" in body.capabilities).toBe(false);
      expect(body.capabilities.secrets).toBe(false);
      expect(body.capabilities.three_d).toBe(false);
      expect(body.capabilities.music).toBe(false);
      expect(body.capabilities.sound_effects).toBe(false);
      expect(body.capabilities.text_to_speech).toBe(false);
      expect(body.supports).toContain("files@1");
      expect(body.supports).not.toContain("agent@1");
      expect(body.supports).not.toContain("three-d@1");
      expect(body.supports).not.toContain("music@1");
      expect(body.supports).not.toContain("sound-effects@1");
      expect(body.supports).not.toContain("text-to-speech@1");

      // Daemon-owned route groups answer; tenant groups are absent (404,
      // not 401 — the perimeter clears first, then no route matches).
      const workspaces = await fetch(`${base}/workspaces/list`, {
        method: "POST",
        headers: authedHeaders(),
      });
      expect(workspaces.status).toBe(200);
      const agentRun = await fetch(`${base}/agent/run`, {
        method: "POST",
        headers: authedHeaders(),
      });
      expect(agentRun.status).toBe(404);
    } finally {
      await daemon.stop();
      await fs.rm(base_dir, { recursive: true, force: true });
    }
  });
});

describe("HTTP wire — perimeter (auth/referer/origin)", () => {
  // GRIDA-SEC-004 layer 2 — the daemon HTTP perimeter, through a real
  // socket. A reviewer should be able to break any single check and
  // see exactly one of these go red.
  let daemon: DaemonServer;
  let baseDir: string;
  let base: string;

  beforeEach(async () => {
    ({ daemon, base_dir: baseDir } = await makeDaemon());
    await daemon.start();
    base = `http://127.0.0.1:${daemon.port}`;
  });
  afterEach(async () => {
    await daemon.stop();
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it("rejects requests without Basic Auth", async () => {
    // Valid referer so the request clears the referer guard and reaches
    // the auth guard — isolating the 401 from a 403.
    const res = await fetch(`${base}/handshake`, {
      method: "POST",
      headers: { referer: VALID_REFERER, origin: VALID_ORIGIN },
    });
    expect(res.status).toBe(401);
  });

  it("rejects requests with wrong Referer / Origin", async () => {
    // Wrong Referer path on an allowed origin → 403,
    // even with valid auth: the referer guard runs before auth.
    const wrongReferer = await fetch(`${base}/handshake`, {
      method: "POST",
      headers: {
        authorization: DaemonTransport.buildBasicAuthHeader(PASSWORD),
        referer: "https://client.example/blog/post",
        origin: VALID_ORIGIN,
      },
    });
    expect(wrongReferer.status).toBe(403);

    // Disallowed Origin: the server-side guards still pass, but CORS
    // withholds Access-Control-Allow-Origin so a browser blocks the
    // response. Pin the ACAO presence/absence — that IS the origin
    // boundary at the wire.
    const badOrigin = await fetch(`${base}/handshake`, {
      method: "POST",
      headers: {
        authorization: DaemonTransport.buildBasicAuthHeader(PASSWORD),
        referer: VALID_REFERER,
        origin: "https://evil.example.com",
      },
    });
    expect(badOrigin.headers.get("access-control-allow-origin")).toBeNull();

    const goodOrigin = await fetch(`${base}/handshake`, {
      method: "POST",
      headers: {
        authorization: DaemonTransport.buildBasicAuthHeader(PASSWORD),
        referer: VALID_REFERER,
        origin: VALID_ORIGIN,
      },
    });
    expect(goodOrigin.headers.get("access-control-allow-origin")).toBe(
      VALID_ORIGIN
    );
  });
});

describe("standard Request delivery — perimeter (auth/referer/origin)", () => {
  let daemon: DaemonServer;
  let baseDir: string;

  beforeEach(async () => {
    ({ daemon, base_dir: baseDir } = await makeDaemon());
    await daemon.start({ listen: false });
  });
  afterEach(async () => {
    await daemon.stop();
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it("rejects requests without Basic Auth", async () => {
    const res = await daemon.fetch(
      request("/handshake", {
        referer: VALID_REFERER,
        origin: VALID_ORIGIN,
      })
    );
    expect(res.status).toBe(401);
  });

  it("rejects a request outside the allowed Referer path", async () => {
    const res = await daemon.fetch(
      request("/handshake", {
        authorization: DaemonTransport.buildBasicAuthHeader(PASSWORD),
        referer: "https://client.example/blog/post",
        origin: VALID_ORIGIN,
      })
    );
    expect(res.status).toBe(403);
  });

  it("applies the same CORS origin policy as the HTTP adapter", async () => {
    const badOrigin = await daemon.fetch(
      request("/handshake", {
        authorization: DaemonTransport.buildBasicAuthHeader(PASSWORD),
        referer: VALID_REFERER,
        origin: "https://evil.example.com",
      })
    );
    expect(badOrigin.headers.get("access-control-allow-origin")).toBeNull();

    const goodOrigin = await daemon.fetch(request("/handshake"));
    expect(goodOrigin.headers.get("access-control-allow-origin")).toBe(
      VALID_ORIGIN
    );
  });
});

it("finds registered workspaces on a cold daemon without initializing its default", async () => {
  const { daemon, base_dir } = await makeDaemon({ managed_projects: true });
  try {
    const root = path.join(base_dir, "existing-workspace");
    await fs.mkdir(root);
    const workspace = await new WorkspaceRegistry(base_dir).open(root);
    await daemon.start({ listen: false });
    const client = new DaemonTransport.Client({
      base_url: "http://daemon.invalid",
      password: PASSWORD,
      origin: VALID_ORIGIN,
      referer: VALID_REFERER,
      fetch: (input, init) => daemon.fetch(new Request(input, init)),
    });
    const unauthorized = await daemon.fetch(
      new Request("http://daemon.invalid/workspaces/find", {
        method: "POST",
        headers: {
          origin: VALID_ORIGIN,
          referer: VALID_REFERER,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: workspace.id }),
      })
    );
    expect(unauthorized.status).toBe(401);
    await expect(
      Promise.all([
        client.workspaces.find(workspace.id),
        client.workspaces.find(workspace.id),
      ])
    ).resolves.toEqual([workspace, workspace]);
    await expect(
      client.workspaces.find("0000000000000000")
    ).resolves.toBeNull();
    await expect(client.workspaces.find(root)).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      fs.access(path.join(base_dir, "projects"))
    ).rejects.toMatchObject({ code: "ENOENT" });
    const listed = await client.workspaces.list();
    expect(listed.find((entry) => entry.is_default)).toMatchObject({
      name: "projects",
    });
  } finally {
    await daemon.stop();
    await fs.rm(base_dir, { recursive: true, force: true });
  }
});
