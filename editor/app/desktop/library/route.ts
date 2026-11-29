// GRIDA-SEC-004 — bounded account-scoped Library reads for Desktop.
import { DesktopLibrary } from "@grida/desktop-bridge";
import { browse, search, similar } from "@/app/(library)/library/actions";
import { readLibraryAttachment } from "@/app/(library)/library/attachment";
import { IMAGE_ATTACHMENT_POLICY } from "@/lib/agent-chat/image-attachment";
import { createClient } from "@/lib/supabase/server";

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

    const client = await createClient();
    const { data, error } = await client.auth.getUser();
    if (error || !data.user)
      return new Response(null, { status: 401, headers });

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
      })),
      count: "count" in result ? (result.count ?? undefined) : undefined,
    };
    return Response.json(page, { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
