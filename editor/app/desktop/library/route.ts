// GRIDA-SEC-004 — bounded account-scoped Library reads for Desktop.
import { DesktopLibrary } from "@grida/desktop-bridge";
import { browse, search, similar } from "@/app/(library)/library/actions";
import {
  openLibraryReference,
  readLibraryAttachment,
  readLibraryPreview,
} from "@/app/(library)/library/attachment";
import {
  IMAGE_ATTACHMENT_POLICY,
  isSupportedImageType,
} from "@/lib/agent-chat/image-attachment";
import { createLibraryClient } from "@/lib/supabase/server";

const headers = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
};

/** Catalog queries and attachments scoped to the Editor account session. */
export async function POST(request: Request): Promise<Response> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0] !== "application/json"
  )
    return new Response(null, { status: 415, headers });
  let input: DesktopLibrary.Request | undefined;
  try {
    const bytes = await DesktopLibrary.readBytes(
      request.body,
      DesktopLibrary.maxRequestBytes
    );
    input = DesktopLibrary.parseRequest(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    );
  } catch {
    return new Response(null, { status: 400, headers });
  }
  if (!input) return new Response(null, { status: 400, headers });

  try {
    if (input.kind === "attachment") {
      // The shared Library reader verifies account, catalog ID, type, size,
      // dimensions, and any retained digest before returning bytes.
      const attachment = await readLibraryAttachment(input.id);
      return attachment
        ? new Response(attachment.bytes, {
            headers: { ...headers, "content-type": attachment.mime },
          })
        : new Response(null, { status: 404, headers });
    }

    if (input.kind === "open_reference" || input.kind === "preview") {
      const result =
        input.kind === "preview"
          ? await readLibraryPreview(input, request.signal)
          : await openLibraryReference(input, request.signal);
      if (result.kind === "ok")
        return new Response(result.bytes, {
          headers: { ...headers, "content-type": result.mime },
        });
      const status = {
        changed: 409,
        signed_out: 401,
        unsupported: 415,
        unavailable: 404,
      }[result.kind];
      return new Response(null, { status, headers });
    }

    const client = await createLibraryClient();
    const { data, error } = await client.auth.getUser();
    if (error || !data.user)
      return new Response(null, { status: 401, headers });

    const origin = new URL(request.url).origin;
    if (input.kind === "references") {
      const { data: rows, error } = await client
        .from("object")
        .select("id,title,alt,mimetype,sha256")
        .in("id", input.ids)
        .abortSignal(
          AbortSignal.any([request.signal, AbortSignal.timeout(8000)])
        );
      if (error) throw error;
      const catalog = new Map(rows.map((item) => [item.id, item]));
      const references: DesktopLibrary.Reference[] = [];
      const unavailable: string[] = [];
      for (const id of input.ids) {
        const item = catalog.get(id);
        const reference = item && catalogReference(item, origin);
        if (reference) references.push(reference);
        else unavailable.push(id);
      }
      return Response.json(
        { references, unavailable } satisfies DesktopLibrary.References,
        { headers }
      );
    }

    const { range } = input;
    const result =
      input.kind === "browse"
        ? await browse({
            range,
            ...(input.attachmentImagesOnly && {
              mimetypes: [...IMAGE_ATTACHMENT_POLICY.acceptMimes],
            }),
          })
        : input.kind === "search"
          ? await search({ text: input.query, range })
          : await similar(input.objectId, { range });
    if ("error" in result && result.error) throw result.error;
    const page: DesktopLibrary.Page = {
      items: (result.data ?? []).map((item) => ({
        id: item.id,
        title: item.title ?? item.alt ?? "Untitled",
        url: item.url,
        width: item.width ?? undefined,
        height: item.height ?? undefined,
        mime: item.mimetype,
        ...catalogReference(item, origin),
      })),
      count: "count" in result ? (result.count ?? undefined) : undefined,
    };
    return Response.json(page, { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

function catalogReference(
  item: {
    id: string;
    title: string | null;
    alt: string | null;
    mimetype: string;
    sha256: string | null;
  },
  origin: string
): DesktopLibrary.Reference | undefined {
  const title =
    (item.title ?? item.alt ?? "")
      .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
      .slice(0, 256)
      .toWellFormed()
      .trim() || "Untitled";
  // A catalog object's original URL is not a thumbnail.
  return DesktopLibrary.parseReference(
    {
      id: item.id,
      title,
      mime: item.mimetype,
      href: `${origin}/library/o/${item.id}`,
      ...(item.sha256 && { sha256: item.sha256 }),
      ...(isSupportedImageType(item.mimetype) && {
        preview: { url: DesktopLibrary.previewHref(item.id, origin) },
      }),
    },
    origin
  );
}
