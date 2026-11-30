/** The catalog and its selected attachments are served by the hosted Editor. */
export namespace DesktopLibrary {
  export const path = "/desktop/library";
  export const maxRequestBytes = 4096;
  export const maxPageBytes = 512 * 1024;
  export const maxAttachmentBytes = 4 * 1024 * 1024;

  const maxPageSize = 60;
  const maxQueryLength = 1000;
  const objectIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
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
  export type Request = PageRequest | AttachmentRequest;
  export type Item = {
    id: string;
    title: string;
    url: string;
    width?: number;
    height?: number;
    mime: string;
  };
  export type Page = { items: Item[]; count?: number };
  export type Attachment = { mime: string; bytes: ArrayBuffer };

  export function parseRequest(raw: unknown): Request | undefined {
    if (!record(raw)) return;
    if (raw.kind === "attachment") {
      if (objectId(raw.id)) return { kind: raw.kind, id: raw.id };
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
        };
      }),
      ...(raw.count !== undefined && { count: raw.count }),
    };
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
