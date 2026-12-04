import type { ChatModels } from "@grida/ai/catalogue";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import { OPENAI_PROJECT_PROVIDER_ID } from "@grida/ai/providers";
/**
 * GRIDA-SEC-004 — main-process client for the services sidecar.
 *
 * The renderer-side bridge (preload) is what the user-facing code calls.
 * This module is the **main process** equivalent — used by the open-file
 * flow (Finder double-click, deep-link, second-instance argv) to
 * register a path with the agent server BEFORE a BrowserWindow exists for it.
 *
 * Sequence for a Finder open:
 *
 *   1. Electron fires `open-file` (macOS) or argv contains the path
 *      (Win/Linux).
 *   2. Main process calls `servicesSidecarClient.registerPath(path)` → agent server
 *      returns a `docId`.
 *   3. Main records the path through its selected recent-file owner.
 *   4. Main process spawns a BrowserWindow loading
 *      `${EDITOR_BASE_URL}/desktop/file?docId=${docId}` (or similar).
 *   5. The renderer reads the docId from the URL and calls
 *      `bridge.files.read(docId)` to load content.
 *
 * Why this exists separately from the preload bridge: the main process
 * isn't a renderer — it's plain Node, no `window`, no `contextBridge`,
 * no preload closure. It needs to call the same `/files/register` and
 * `/recent/touch` endpoints, but with its own auth-and-origin
 * machinery. We deliberately pin to `127.0.0.1` and forge the
 * `Origin`/`Referer` headers to satisfy the agent server's `originGuard` —
 * the guard exists to keep browsers out, but it doesn't know that the
 * main process isn't a browser. The forged headers are not a security
 * weakness because the main process is on the same side of the trust
 * boundary as the sidecar (both subprocess of the same Electron
 * launch), and the sidecar's Basic Auth password is the actual gate.
 */

import {
  getServicesSidecarInfo,
  nativeAgentByokSettings,
  nativeAgentEndpointNetwork,
  type ServicesSidecarInfo,
} from "./services-sidecar-supervisor";
import type { ProtectedRoots } from "@grida/daemon/server";
import { NativeProviderSelection } from "./native-provider-selection";
import type { NativeWorkspaceCatalog } from "./native-workspace-catalog";
import { WorkspaceLifecycle } from "./workspace-lifecycle";
import { NativeWorkspaceReads } from "./native-workspace-reads";
import { NativeWorkspaceWrites } from "./native-workspace-writes";
import type { WorkspaceFileWorkers } from "./workspace-file-worker";
import { EDITOR_BASE_URL } from "../env";
import { MediaTransport } from "@grida/ai-host/media-transport";
import type { Workspace } from "@grida/daemon";
import type {
  EndpointProviderConfig,
  ProbedEndpointModel,
} from "@grida/ai-host";

const EDITOR_ORIGIN = new URL(EDITOR_BASE_URL).origin;
const REFERER = `${EDITOR_ORIGIN}/desktop`;

export namespace servicesSidecarClient {
  export function readSelectedDocument(docId: string) {
    return client().files.read(docId);
  }

  export function writeSelectedDocument(docId: string, content: string) {
    return client().files.write(docId, content);
  }

  /** Main-owned transport methods bound to the current sidecar launch. */
  export function media(): Pick<
    MediaTransport.Client,
    | "handshake"
    | "secrets"
    | "providers"
    | "images"
    | "video"
    | "threeD"
    | "rigging"
    | "modelGeneration"
    | "audio"
  > {
    return client();
  }
  let catalog: NativeWorkspaceCatalog | undefined;
  let workspaceWorkers: WorkspaceFileWorkers | undefined;
  let workspaceProtectedRoots: Pick<ProtectedRoots, "overlaps"> | undefined;
  let nativeReads: NativeWorkspaceReads | undefined;
  let nativeWrites: NativeWorkspaceWrites | undefined;

  export function setWorkspaceCatalog(
    owner: NativeWorkspaceCatalog,
    options: {
      workers?: WorkspaceFileWorkers;
      protectedRoots?: Pick<ProtectedRoots, "overlaps">;
    } = {}
  ): void {
    if (catalog) throw new Error("workspace_catalog_already_bound");
    catalog = owner;
    workspaceWorkers = options.workers;
    workspaceProtectedRoots = options.protectedRoots;
  }
  export class ServicesSidecarNotReadyError extends Error {
    constructor() {
      super("services sidecar info not available (not started yet)");
      this.name = "ServicesSidecarNotReadyError";
    }
  }

  /**
   * Registers `path` with the agent server. Same path → same `docId` (the
   * server's normalized-path reverse map guarantees this), so calling
   * twice from a Finder re-open is safe and returns the existing docId
   * — main-process code can then look up the corresponding window and
   * focus it instead of opening a new one.
   */
  export async function registerPath(filePath: string): Promise<string> {
    if (workspaceProtectedRoots?.overlaps(filePath))
      throw new Error("file-overlaps-protected-root");
    const data = await client().files.register(filePath);
    return data.doc_id;
  }

  export const recent = {
    list: () => client().recent.list(),
    touch: (filePath: string) => client().recent.touch(filePath),
    pin: (filePath: string, pinned: boolean) =>
      client().recent.pin(filePath, pinned),
    forget: (filePath: string) => client().recent.forget(filePath),
  };

  let workspaceMembershipChanged: (() => Promise<void>) | undefined;
  export function onWorkspaceMembershipChange(listener: () => Promise<void>) {
    workspaceMembershipChanged = listener;
  }

  async function workspaceOpened(opening: Promise<Workspace>) {
    const workspace = await opening;
    await workspaceMembershipChanged?.();
    return workspace;
  }

  export const workspaces = new WorkspaceLifecycle({
    list: listWorkspaces,
    openSelected: (root, identity) =>
      workspaceOpened(
        catalog
          ? catalog.openSelected(root, identity)
          : client().workspaces.open(root)
      ),
    reopen: (root, recoveryIdentity) =>
      workspaceOpened(
        catalog
          ? catalog.reopen(root, recoveryIdentity)
          : client().workspaces.open(root, !recoveryIdentity)
      ),
  });

  export function openWorkspace(root: string) {
    return workspaces.openSelected(root);
  }

  export async function listWorkspaces(): Promise<Workspace[]> {
    return catalog ? await catalog.list() : await client().workspaces.list();
  }

  export async function findWorkspace(id: string): Promise<Workspace | null> {
    return catalog
      ? await catalog.find(id)
      : ((await listWorkspaces()).find((entry) => entry.id === id) ?? null);
  }

  export function reopenWorkspace(root: string) {
    return workspaces.reopen(root);
  }

  export async function createWorkspace(name?: string): Promise<Workspace> {
    const workspace = catalog
      ? await catalog.create(name)
      : await client().workspaces.create({ name });
    await workspaceMembershipChanged?.();
    return workspace;
  }

  export async function pinWorkspace(
    id: string,
    pinned: boolean
  ): Promise<void> {
    if (catalog) return await catalog.pin(id, pinned);
    await client().workspaces.pin(id, pinned);
  }

  export async function forgetWorkspace(id: string): Promise<void> {
    if (catalog) await catalog.forget(id);
    else await client().workspaces.forget(id);
    await workspaceMembershipChanged?.();
  }

  export async function readWorkspaceFile(
    id: string,
    relative: string,
    kind: "text" | "bytes",
    signal: AbortSignal
  ) {
    const reads = nativeWorkspaceReader();
    if (reads) return await reads.read(id, relative, kind, signal);
    return kind === "text"
      ? await client().workspaces.read_file(id, relative)
      : await client().workspaces.read_file_bytes(id, relative);
  }

  export async function readWorkspaceDirectory(
    id: string,
    relative: string,
    signal: AbortSignal
  ) {
    const reads = nativeWorkspaceReader();
    return reads
      ? await reads.list(id, relative, signal)
      : await client().workspaces.readdir(id, relative);
  }

  export async function searchWorkspacePaths(
    id: string,
    query: string,
    signal: AbortSignal
  ) {
    const reads = nativeWorkspaceReader();
    return reads ? await reads.searchPaths(id, query, signal) : null;
  }

  export async function readWorkspaceSvgDocument(
    id: string,
    relative: string,
    signal: AbortSignal
  ) {
    const reads = nativeWorkspaceReader();
    return reads
      ? await reads.readSvgDocument(id, relative, signal)
      : await client().workspaces.read_svg_document(id, relative);
  }

  function nativeWorkspaceReader(): NativeWorkspaceReads | undefined {
    if (!workspaceWorkers) return undefined;
    if (!catalog) throw new Error("workspace_read_catalog_unavailable");
    return (nativeReads ??= new NativeWorkspaceReads(
      catalog,
      workspaceWorkers
    ));
  }

  export async function writeWorkspaceFile(
    id: string,
    relative: string,
    content: string,
    expectedMtime: number | undefined,
    signal: AbortSignal,
    check: () => void
  ) {
    if (workspaceWorkers) {
      if (!catalog) throw new Error("workspace_write_catalog_unavailable");
      const writes = (nativeWrites ??= new NativeWorkspaceWrites(
        catalog,
        workspaceWorkers
      ));
      return await writes.save(
        id,
        relative,
        content,
        expectedMtime,
        signal,
        check
      );
    }
    check();
    return await client().workspaces.write_file(
      id,
      relative,
      content,
      expectedMtime
    );
  }

  /** Main-owned endpoint operations keep native grant approval and the
   * sidecar's persisted config on the same side of the renderer boundary. */
  export async function listProviderEndpoints(): Promise<
    EndpointProviderConfig[]
  > {
    return await client().providers.list_endpoints();
  }

  export async function listGatewayModels() {
    return (await client().providers.gg_models()).models;
  }

  export function nativeConfiguredEndpoint(
    providerId: string,
    modelId?: string,
    llamaCppInputCount?: true
  ) {
    const transport = client();
    return NativeProviderSelection.configuredEndpoint(
      providerId,
      modelId,
      {
        list: transport.providers.list_endpoints,
        hasKey: transport.secrets.has,
        network: nativeAgentEndpointNetwork,
        credentialHome: nativeAgentByokSettings().credentialHome,
      },
      llamaCppInputCount
    );
  }

  export function nativeBuiltInByok(
    providerId: string,
    modelId: string,
    binding?: ChatModels.Binding,
    modelCatalogue?: ModelCatalogueSnapshot
  ) {
    const transport = client();
    return NativeProviderSelection.builtInByok(
      providerId,
      modelId,
      {
        ...nativeAgentByokSettings(providerId === OPENAI_PROJECT_PROVIDER_ID),
        hasKey: transport.secrets.has,
        imageRequest: (init) => transport.fetch("/images/generate", init),
        modelCatalogue,
      },
      binding
    );
  }

  export async function setProviderEndpoint(
    config: EndpointProviderConfig
  ): Promise<void> {
    await client().providers.set_endpoint(config);
  }

  export async function deleteProviderEndpoint(id: string): Promise<void> {
    await client().providers.delete_endpoint(id);
  }

  export async function probeProviderEndpoint(baseUrl: string): Promise<{
    source: "ollama" | "openai";
    models: ProbedEndpointModel[];
  }> {
    return await client().providers.probe_endpoint(baseUrl);
  }

  /** Best-effort cleanup for the short-lived hosted-AI session when the
   * controller signs the shared Grida account out. */
  export async function clearGridaGatewaySession(): Promise<void> {
    await client().gg.clear_session();
  }

  export const gridaGatewaySession = {
    set: (session: Parameters<MediaTransport.Client["gg"]["set_session"]>[0]) =>
      client().gg.set_session(session),
    status: () => client().gg.status(),
  };

  /**
   * Low-level authenticated fetch against the sidecar from the main process —
   * same Basic-Auth + forged Origin/Referer as every call above, returning the
   * raw `Response` so the caller can stream the body straight through. Used by
   * the `grida-workspace://` media protocol handler to proxy the
   * streamed `GET /workspaces/file` route (forwarding the renderer's Range
   * header) WITHOUT the renderer ever holding the credential. Throws
   * {@link ServicesSidecarNotReadyError} before the sidecar is up.
   */
  export async function fetch(
    path: string,
    init?: RequestInit
  ): Promise<Response> {
    return await client().fetch(path, init);
  }
}

// Per-launch Authorization header is fixed; cache it alongside the
// resolved base URL so we don't rebuild the base64 string on every
// agent server call from the main process. Invalidates if the supervisor
// re-spawns under a different password (defensive — never expected).
let cached: {
  info: ServicesSidecarInfo;
  client: MediaTransport.Client;
} | null = null;
function client(): MediaTransport.Client {
  const live = getServicesSidecarInfo();
  if (!live) throw new servicesSidecarClient.ServicesSidecarNotReadyError();
  if (cached?.info !== live) {
    cached = {
      info: live,
      client: new MediaTransport.Client({
        base_url: MediaTransport.baseUrl(live.port),
        password: live.password,
        origin: EDITOR_ORIGIN,
        referer: REFERER,
      }),
    };
  }
  return cached.client;
}
