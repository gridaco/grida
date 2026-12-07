import { describe, expect, it } from "vitest";
import { DesktopLibrary } from "./library";

const firstId = "842a704f-f07c-403f-82eb-95696c65ded0";
const secondId = "db10a5c3-30ad-41cf-b2d2-8127e0e73450";
const origin = "https://editor.example";
const sha256 = "a".repeat(64);
const first = {
  id: firstId,
  title: "Sample SVG",
  mime: "image/svg+xml",
  href: `${origin}/library/o/${firstId}`,
  sha256,
};
const second = {
  ...first,
  id: secondId,
  title: "Document",
  mime: "application/pdf",
  href: `${origin}/library/o/${secondId}`,
};

describe("Library references", () => {
  it("accepts ordered catalog IDs and an optional exact content version", () => {
    expect(
      DesktopLibrary.parseRequest({
        kind: "references",
        ids: [secondId, firstId.toUpperCase()],
      })
    ).toEqual({
      kind: "references",
      ids: [secondId, firstId],
    });
    expect(
      DesktopLibrary.parseRequest({
        kind: "open_reference",
        id: firstId,
        sha256,
      })
    ).toEqual({
      kind: "open_reference",
      id: firstId,
      sha256,
    });
    expect(
      DesktopLibrary.parseRequest({
        kind: "references",
        ids: [firstId, firstId.toUpperCase()],
      })
    ).toBeUndefined();
    expect(
      DesktopLibrary.parseRequest({ kind: "open_reference", id: first.href })
    ).toBeUndefined();
    expect(
      DesktopLibrary.parseRequest({
        kind: "open_reference",
        id: firstId,
        sha256: "latest",
      })
    ).toBeUndefined();
    expect(DesktopLibrary.parseReferences([second, first], origin)).toEqual([
      second,
      first,
    ]);
    expect(
      DesktopLibrary.parseReferences([first, first], origin)
    ).toBeUndefined();
  });

  it("validates the catalog link independently of optional preview metadata", () => {
    const preview = { url: "https://assets.example/preview.webp" };
    expect(
      DesktopLibrary.parseReference({ ...first, preview }, origin)
    ).toEqual({ ...first, preview });
    expect(
      DesktopLibrary.parseReference(
        { ...first, preview: { url: "file:///image.png" } },
        origin
      )
    ).toEqual(first);
    expect(
      DesktopLibrary.parseReference({ ...first, href: second.href }, origin)
    ).toBeUndefined();
    expect(
      DesktopLibrary.parseReference(
        { ...first, href: first.href + "?open=1" },
        origin
      )
    ).toBeUndefined();
    expect(
      DesktopLibrary.parseReference(first, "https://another.example")
    ).toBeUndefined();
  });

  it("recognizes only the matching UUID-based hosted preview and accepts bounded PNG bytes", async () => {
    const url = DesktopLibrary.previewHref(firstId, origin);
    expect(
      DesktopLibrary.isHostedPreview({
        ...first,
        mime: "image/webp",
        preview: { url },
      })
    ).toBe(true);
    expect(DesktopLibrary.isHostedPreview({ ...first, preview: { url } })).toBe(
      false
    );
    expect(
      DesktopLibrary.isHostedPreview({ ...second, preview: { url } })
    ).toBe(false);
    const headers = { "content-type": "image/png" };
    await expect(
      DesktopLibrary.readPreview(new Response("not a png", { headers }))
    ).resolves.toBeNull();
    await expect(
      DesktopLibrary.readPreview(
        new Response(new Uint8Array(DesktopLibrary.maxPreviewBytes + 1), {
          headers,
        })
      )
    ).rejects.toThrow("library_body_too_large");
  });

  it("accounts for every requested ID, including unavailable catalog entries", async () => {
    await expect(
      DesktopLibrary.readReferences(
        Response.json({ references: [first], unavailable: [secondId] }),
        [secondId, firstId],
        origin
      )
    ).resolves.toEqual({ references: [first], unavailable: [secondId] });
    await expect(
      DesktopLibrary.readReferences(
        Response.json({ references: [first, second], unavailable: [] }),
        [secondId, firstId],
        origin
      )
    ).resolves.toEqual({ references: [second, first], unavailable: [] });
    await expect(
      DesktopLibrary.readReferences(
        Response.json({ references: [first], unavailable: [] }),
        [secondId, firstId],
        origin
      )
    ).rejects.toThrow("library_references_unavailable");
  });

  it("keeps old catalog page items usable when reference metadata is absent", async () => {
    const item = {
      id: firstId,
      mime: "image/svg+xml",
      title: "Sample SVG",
      url: "https://assets.example/source.svg",
    };
    const page = await DesktopLibrary.readPage(
      Response.json({ items: [item, { ...item, ...first }] })
    );
    expect(page.items[0]).not.toHaveProperty("href");
    expect(page.items[1]).toMatchObject({ href: first.href, sha256 });
    expect(page.items.every((entry) => !entry.preview)).toBe(true);
  });

  it("distinguishes changed and unsupported sources, and bounds SVG inspection bytes", async () => {
    await expect(
      DesktopLibrary.readOpenReference(new Response(null, { status: 409 }))
    ).resolves.toEqual({ kind: "changed" });
    await expect(
      DesktopLibrary.readOpenReference(new Response(null, { status: 415 }))
    ).resolves.toEqual({ kind: "unsupported" });
    const headers = { "content-type": "image/svg+xml" };
    await expect(
      DesktopLibrary.readOpenReference(new Response("<svg/>", { headers }))
    ).resolves.toMatchObject({ kind: "ok", mime: "image/svg+xml" });
    const bytes = new Uint8Array(DesktopLibrary.maxOpenSvgBytes + 1);
    await expect(
      DesktopLibrary.readOpenReference(new Response(bytes, { headers }))
    ).rejects.toThrow("library_body_too_large");
  });
});
