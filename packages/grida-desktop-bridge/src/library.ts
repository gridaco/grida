/** The catalog and its selected attachments are served by the hosted Editor. */
export namespace DesktopLibrary {
  export const path = "/desktop/library";
  export const maxRequestBytes = 4096;
  export const maxPageBytes = 512 * 1024;
  export const maxAttachmentBytes = 4 * 1024 * 1024;
  export const maxOpenImageBytes = 20 * 1024 * 1024;
  export const maxOpenSvgBytes = 256 * 1024;
  export const maxPreviewBytes = 80 * 1024;
  export const previewSide = 128;
  export const maxReferences = 8;

  const maxPageSize = 60;
  const maxQueryLength = 1000;
  const objectIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const digestPattern = /^[a-f0-9]{64}$/;
  const mimePattern =
    /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$/;
  const attachmentMimes = new Set([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
  ]);

  export type PageRequest = {
    range: [number, number];
  } & (
    | { kind: "browse"; attachmentImagesOnly?: boolean }
    | { kind: "search"; query: string }
    | { kind: "similar"; objectId: string }
  );

  export type AttachmentRequest = { kind: "attachment"; id: string };
  export type ReferencesRequest = {
    kind: "references";
    ids: readonly string[];
  };
  export type OpenReferenceRequest = {
    kind: "open_reference";
    id: string;
    sha256?: string;
  };
  export type PreviewRequest = Omit<OpenReferenceRequest, "kind"> & {
    kind: "preview";
  };
  export type Request =
    | PageRequest
    | AttachmentRequest
    | ReferencesRequest
    | OpenReferenceRequest
    | PreviewRequest;
  export type Reference = Readonly<{
    id: string;
    title: string;
    mime: string;
    href: string;
    sha256?: string;
    preview?: Readonly<{ url: string }>;
  }>;
  export type References = {
    references: readonly Reference[];
    unavailable: readonly string[];
  };
  export type Item = {
    id: string;
    title: string;
    url: string;
    width?: number;
    height?: number;
    mime: string;
    href?: Reference["href"];
    sha256?: Reference["sha256"];
    preview?: Reference["preview"];
  };
  export type Page = { items: Item[]; count?: number };
  export type Attachment = { mime: string; bytes: ArrayBuffer };
  export type OpenReference =
    | ({ kind: "ok" } & Attachment)
    | { kind: "unavailable" | "unsupported" | "changed" };

  export function parseRequest(raw: unknown): Request | undefined {
    if (!record(raw)) return;
    if (raw.kind === "attachment") {
      if (objectId(raw.id)) return { kind: raw.kind, id: raw.id };
      return;
    }
    if (raw.kind === "references") {
      const ids = parseIds(raw.ids);
      if (ids?.length) return { kind: raw.kind, ids };
      return;
    }
    if (raw.kind === "open_reference" || raw.kind === "preview") {
      if (objectId(raw.id) && (raw.sha256 === undefined || digest(raw.sha256)))
        return {
          kind: raw.kind,
          id: raw.id.toLowerCase(),
          ...(raw.sha256 && { sha256: raw.sha256 }),
        };
      return;
    }

    const range = parseRange(raw.range);
    if (!range) return;
    switch (raw.kind) {
      case "browse":
        if (
          raw.attachmentImagesOnly !== undefined &&
          typeof raw.attachmentImagesOnly !== "boolean"
        )
          return;
        return {
          kind: raw.kind,
          range,
          ...(raw.attachmentImagesOnly === true && {
            attachmentImagesOnly: true,
          }),
        };
      case "search":
        if (typeof raw.query === "string" && raw.query.length <= maxQueryLength)
          return { kind: raw.kind, range, query: raw.query };
        return;
      case "similar":
        if (objectId(raw.objectId))
          return { kind: raw.kind, range, objectId: raw.objectId };
        return;
    }
  }

  /** A catalog-owned preview handle for the authenticated Desktop bridge. */
  export function previewHref(id: string, origin: string): string {
    return `${origin}/desktop/library/preview/${id}`;
  }

  export function isHostedPreview(reference: Reference): boolean {
    const href = referenceUrl(reference.href);
    return (
      !!href &&
      attachmentMimes.has(reference.mime) &&
      reference.preview?.url === previewHref(reference.id, href.origin)
    );
  }

  export function parseReference(
    raw: unknown,
    expectedOrigin?: string
  ): Reference | undefined {
    if (!record(raw) || !objectId(raw.id)) return;
    const id = raw.id.toLowerCase();
    const href = referenceUrl(raw.href);
    if (
      !href ||
      (expectedOrigin !== undefined && href.origin !== expectedOrigin) ||
      href.href !== `${href.origin}/library/o/${id}` ||
      typeof raw.title !== "string" ||
      !raw.title.trim() ||
      raw.title.length > 256 ||
      /[\p{Cc}\p{Zl}\p{Zp}]/u.test(raw.title) ||
      typeof raw.mime !== "string" ||
      raw.mime.length > 128 ||
      !mimePattern.test(raw.mime) ||
      (raw.sha256 !== undefined && !digest(raw.sha256))
    )
      return;
    const preview = record(raw.preview) && referenceUrl(raw.preview.url);
    return {
      id,
      title: raw.title.trim(),
      mime: raw.mime.toLowerCase(),
      href: href.href,
      ...(raw.sha256 && { sha256: raw.sha256 }),
      ...(preview && { preview: { url: preview.href } }),
    };
  }

  export function parseReferences(
    raw: unknown,
    expectedOrigin?: string
  ): readonly Reference[] | undefined {
    if (!Array.isArray(raw) || !raw.length || raw.length > maxReferences)
      return;
    const references: Reference[] = [];
    for (const entry of raw) {
      const reference = parseReference(entry, expectedOrigin);
      if (!reference || references.some(({ id }) => id === reference.id))
        return;
      references.push(reference);
    }
    return references;
  }

  export async function readReferences(
    response: Response,
    ids: readonly string[],
    expectedOrigin: string
  ): Promise<References> {
    if (
      !response.ok ||
      response.redirected ||
      response.headers.get("content-type")?.split(";", 1)[0] !==
        "application/json"
    ) {
      discard(response);
      throw new Error("library_references_unavailable");
    }
    const raw: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await readBytes(response.body, maxPageBytes)
      )
    );
    if (!record(raw) || !Array.isArray(raw.references))
      throw new Error("library_references_unavailable");
    const references = raw.references.length
      ? parseReferences(raw.references, expectedOrigin)
      : [];
    const unavailable = parseIds(raw.unavailable);
    if (!references || !unavailable)
      throw new Error("library_references_unavailable");
    const available = new Map(
      references.map((reference) => [reference.id, reference])
    );
    const missing = new Set(unavailable);
    if (
      ids.length !== available.size + missing.size ||
      ids.some((id) => available.has(id) === missing.has(id))
    )
      throw new Error("library_references_unavailable");
    return {
      references: ids.flatMap((id) => available.get(id) ?? []),
      unavailable: ids.filter((id) => missing.has(id)),
    };
  }

  export async function readPage(response: Response): Promise<Page> {
    if (
      !response.ok ||
      response.redirected ||
      response.headers.get("content-type")?.split(";", 1)[0] !==
        "application/json"
    ) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error("library_page_unavailable");
    }
    const raw: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await readBytes(response.body, maxPageBytes)
      )
    );
    if (
      !record(raw) ||
      !Array.isArray(raw.items) ||
      raw.items.length > maxPageSize ||
      (raw.count !== undefined && !nonnegativeInteger(raw.count))
    )
      throw new Error("library_page_unavailable");
    return {
      items: raw.items.map((item: unknown) => {
        if (
          !record(item) ||
          !objectId(item.id) ||
          typeof item.title !== "string" ||
          !webImageUrl(item.url) ||
          typeof item.mime !== "string"
        )
          throw new Error("library_page_unavailable");
        return {
          id: item.id,
          title: item.title,
          url: item.url,
          width: dimension(item.width),
          height: dimension(item.height),
          mime: item.mime,
          ...referenceFields(parseReference(item)),
        };
      }),
      ...(raw.count !== undefined && { count: raw.count }),
    };
  }

  export async function readOpenReference(
    response: Response
  ): Promise<OpenReference> {
    if (!response.redirected && [404, 409, 415].includes(response.status)) {
      discard(response);
      return {
        kind:
          response.status === 409
            ? "changed"
            : response.status === 415
              ? "unsupported"
              : "unavailable",
      };
    }
    const mime = response.headers.get("content-type")?.split(";", 1)[0];
    if (
      !response.ok ||
      response.redirected ||
      !mime ||
      (!attachmentMimes.has(mime) && mime !== "image/svg+xml")
    ) {
      discard(response);
      throw new Error("library_reference_unavailable");
    }
    const bytes = await readBytes(
      response.body,
      mime === "image/svg+xml" ? maxOpenSvgBytes : maxOpenImageBytes
    );
    if (!bytes.byteLength) return { kind: "unavailable" };
    return { kind: "ok", mime, bytes };
  }

  export async function readPreview(
    response: Response
  ): Promise<Attachment | null> {
    const mime = response.headers.get("content-type")?.split(";", 1)[0];
    if (!response.ok || response.redirected || mime !== "image/png") {
      discard(response);
      return null;
    }
    const bytes = await readBytes(response.body, maxPreviewBytes);
    if (bytes.byteLength < 24) return null;
    const header = new DataView(bytes);
    if (
      header.getUint32(0) !== 0x89504e47 ||
      header.getUint32(4) !== 0x0d0a1a0a ||
      header.getUint32(8) !== 13 ||
      header.getUint32(12) !== 0x49484452
    )
      return null;
    const width = header.getUint32(16);
    const height = header.getUint32(20);
    return width > 0 &&
      width <= previewSide &&
      height > 0 &&
      height <= previewSide
      ? { mime, bytes }
      : null;
  }

  export async function readAttachment(
    response: Response
  ): Promise<Attachment | null> {
    const mime = response.headers.get("content-type")?.split(";", 1)[0];
    if (
      !response.ok ||
      response.redirected ||
      !mime ||
      !attachmentMimes.has(mime)
    ) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const bytes = await readBytes(response.body, maxAttachmentBytes);
    return bytes.byteLength ? { mime, bytes } : null;
  }

  export async function readBytes(
    body: ReadableStream<Uint8Array> | null,
    maxBytes: number
  ): Promise<ArrayBuffer> {
    if (!body) throw new Error("library_body_unavailable");
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    let complete = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) throw new Error("library_body_too_large");
        chunks.push(value);
      }
      complete = true;
    } finally {
      if (!complete) void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    const result = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result.buffer;
  }

  function parseRange(raw: unknown): [number, number] | undefined {
    if (!Array.isArray(raw) || raw.length !== 2) return;
    const [from, to] = raw;
    if (
      nonnegativeInteger(from) &&
      nonnegativeInteger(to) &&
      to >= from &&
      to - from < maxPageSize &&
      to < 2_147_483_647
    )
      return [from, to];
  }

  function nonnegativeInteger(value: unknown): value is number {
    return (
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    );
  }

  function dimension(value: unknown): number | undefined {
    return nonnegativeInteger(value) && value > 0 ? value : undefined;
  }

  function objectId(value: unknown): value is string {
    return typeof value === "string" && objectIdPattern.test(value);
  }

  function parseIds(raw: unknown): string[] | undefined {
    if (!Array.isArray(raw) || raw.length > maxReferences) return;
    const ids: string[] = [];
    for (const value of raw) {
      if (!objectId(value)) return;
      ids.push(value.toLowerCase());
    }
    if (new Set(ids).size === ids.length) return ids;
  }

  function digest(value: unknown): value is string {
    return typeof value === "string" && digestPattern.test(value);
  }

  function referenceUrl(value: unknown): URL | undefined {
    if (!webImageUrl(value) || typeof value !== "string" || value.length > 2048)
      return;
    const url = new URL(value);
    if (
      url.protocol === "https:" ||
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
      return url;
  }

  function referenceFields(reference: Reference | undefined) {
    if (!reference) return {};
    const { href, preview, sha256 } = reference;
    return { href, ...(preview && { preview }), ...(sha256 && { sha256 }) };
  }

  function discard(response: Response) {
    void response.body?.cancel().catch(() => undefined);
  }

  function webImageUrl(value: unknown): value is string {
    if (typeof value !== "string") return false;
    try {
      const url = new URL(value);
      return (
        (url.protocol === "https:" || url.protocol === "http:") &&
        !url.username &&
        !url.password
      );
    } catch {
      return false;
    }
  }

  function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}
