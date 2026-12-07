// GRIDA-SEC-004 — selected catalog identities resolve through Main's account scope.
import { DesktopLibrary } from "@grida/desktop-bridge";
import type { DesktopWorkbenchServices } from "./desktop-workbench-services";
import type { NativeSelectedImages } from "./native-selected-images";

/** One native worker's bounded Library access and temporary image custody. */
export class NativeLibraryReferences {
  static readonly capability = "co.grida/session/library-references";
  static readonly readMethod = "_co.grida/library/read-reference";
  static readonly releaseMethod = "_co.grida/library/release-reference";

  private readonly lifetime = new AbortController();
  private readonly staged = new Map<string, ReferenceRequest>();

  constructor(
    private readonly service: NativeLibraryReferences.Service,
    private readonly images: Pick<NativeSelectedImages, "capture" | "complete">
  ) {}

  async canonical(references: readonly DesktopLibrary.Reference[]) {
    const ids = references.map(({ id }) => id);
    const result = await this.service.libraryReferences(
      ids,
      AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(10_000)])
    );
    this.lifetime.signal.throwIfAborted();
    const canonical = new Map(result.references.map((item) => [item.id, item]));
    const unavailable = references
      .filter(({ id, sha256 }) => {
        const item = canonical.get(id);
        return !item || (sha256 !== undefined && item.sha256 !== sha256);
      })
      .map(({ id }) => id);
    if (unavailable.length)
      throw new Error(`library_reference_unavailable:${unavailable.join(",")}`);
    return result.references;
  }

  async read(raw: unknown, requestSignal: AbortSignal) {
    const request = readRequest(raw);
    if (!request || this.staged.size >= 16) return { error: "unavailable" };
    const key = requestKey(request);
    if (this.staged.has(key)) return { error: "unavailable" };
    this.staged.set(key, request);
    const signal = AbortSignal.any([
      requestSignal,
      this.lifetime.signal,
      AbortSignal.timeout(15_000),
    ]);
    let keep = false;
    let captured = false;
    try {
      const opened = await this.service.openLibraryReference(
        request.id,
        signal,
        request.sha256
      );
      signal.throwIfAborted();
      if (this.staged.get(key) !== request) return { error: "unavailable" };
      if (opened.kind !== "ok") return { error: opened.kind };
      if (opened.mime === "image/svg+xml") {
        if (opened.bytes.byteLength > 64 * 1024)
          return { error: "unsupported" };
        return {
          mime: opened.mime,
          text: new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(opened.bytes),
        };
      }
      const selectedImage = await this.images.capture(request.sessionId, key, {
        name: `Library ${request.id}`,
        bytes: opened.bytes,
      });
      captured = true;
      signal.throwIfAborted();
      if (this.staged.get(key) !== request) return { error: "unavailable" };
      keep = true;
      return { selectedImage };
    } catch {
      return { error: "unavailable" };
    } finally {
      if (!keep) {
        if (this.staged.get(key) === request) this.staged.delete(key);
        if (captured)
          await this.images.complete(request.sessionId, key).catch(() => {});
      }
    }
  }

  async release(raw: unknown) {
    const request = readRequest(raw);
    if (!request) return { error: "unavailable" };
    const key = requestKey(request);
    if (this.staged.delete(key))
      await this.images.complete(request.sessionId, key);
    return {};
  }

  close() {
    this.lifetime.abort();
    for (const request of this.staged.values())
      void this.release(request).catch(() => {});
  }
}

export namespace NativeLibraryReferences {
  export type Service = Pick<
    DesktopWorkbenchServices,
    "libraryReferences" | "openLibraryReference"
  >;
}

type ReferenceRequest = {
  sessionId: string;
  requestId: string;
  id: string;
  sha256?: string;
};

function readRequest(raw: unknown): ReferenceRequest | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { sessionId, requestId, id, sha256, ...extra } = raw as Record<
    string,
    unknown
  >;
  if (
    Object.keys(extra).length ||
    typeof sessionId !== "string" ||
    !/^[a-zA-Z0-9_.:-]{1,192}$/.test(sessionId) ||
    typeof requestId !== "string" ||
    !/^[a-zA-Z0-9_.:/-]{1,192}$/.test(requestId) ||
    typeof id !== "string" ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
    (sha256 !== undefined &&
      (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)))
  )
    return;
  return { sessionId, requestId, id, ...(sha256 && { sha256 }) };
}

function requestKey(request: ReferenceRequest) {
  return JSON.stringify([
    "library",
    request.sessionId,
    request.requestId,
    request.id,
  ]);
}
