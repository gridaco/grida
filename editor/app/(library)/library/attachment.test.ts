import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  openLibraryReference,
  readLibraryAttachment,
  readLibraryPreview,
} from "./attachment";

const { createLibraryClient } = vi.hoisted(() => ({
  createLibraryClient: vi.fn<() => Promise<unknown>>(),
}));
vi.mock("@/lib/supabase/server", () => ({ createLibraryClient }));

const ID = "842a704f-f07c-403f-82eb-95696c65ded0";
const image = Uint8Array.of(82, 73, 70, 70, 87, 69, 66, 80);
const object = {
  path: "catalog/selected #image.webp",
  mimetype: "image/webp",
  bytes: image.byteLength,
  width: 10,
  height: 20,
  sha256: createHash("sha256").update(image).digest("hex"),
};

function catalog(asset = object, authorized = true) {
  const single = vi.fn<() => Promise<unknown>>().mockResolvedValue({
    data: asset,
    error: null,
  });
  const eq = vi.fn<(key: string, value: string) => unknown>(() => ({
    abortSignal: (_signal: AbortSignal) => ({ single }),
  }));
  createLibraryClient.mockResolvedValue({
    auth: {
      getUser: async () => ({
        data: { user: authorized ? { id: "fixture-user" } : null },
      }),
    },
    from: (_table: string) => ({ select: (_columns: string) => ({ eq }) }),
  });
  return { eq, single };
}

beforeEach(() => {
  createLibraryClient.mockReset();
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://library-fixture.invalid");
  vi.stubEnv("NEXT_PUBLIC_GRIDA_LIBRARY_STORAGE_PROVIDER", "supabase");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(["supabase", "tigris"])(
  "reads legacy attachments from Supabase with the %s provider",
  async (provider) => {
    vi.stubEnv("NEXT_PUBLIC_GRIDA_LIBRARY_STORAGE_PROVIDER", provider);
    const { eq } = catalog();
    const storage = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(image, {
        headers: {
          "content-type": "image/webp",
          "content-length": `${image.byteLength}`,
        },
      })
    );
    vi.stubGlobal("fetch", storage);

    await expect(readLibraryAttachment(ID)).resolves.toEqual({
      mime: "image/webp",
      bytes: image.buffer,
    });
    expect(eq).toHaveBeenCalledExactlyOnceWith("id", ID);
    expect(storage).toHaveBeenCalledTimes(1);
    const [target, init] = storage.mock.calls[0];
    expect(String(target)).toBe(
      "https://library-fixture.invalid/storage/v1/object/public/library/catalog/selected%20%23image.webp"
    );
    expect(init).toMatchObject({
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
    });
    expect(init?.headers).toBeUndefined();
  }
);

it("rejects URL inputs and unauthenticated catalog requests before storage", async () => {
  const { eq } = catalog(object, false);
  const storage = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", storage);

  await expect(
    readLibraryAttachment("https://outside.invalid/file")
  ).resolves.toBeNull();
  expect(createLibraryClient).not.toHaveBeenCalled();
  await expect(readLibraryAttachment(ID)).resolves.toBeNull();
  expect(eq).not.toHaveBeenCalled();
  expect(storage).not.toHaveBeenCalled();
});

it.each([
  { path: "../other/object.webp" },
  { path: "%2e%2e/other/object.webp" },
  { mimetype: "image/svg+xml" },
  { bytes: 4 * 1024 * 1024 + 1 },
  { width: 1_000_000 },
])(
  "rejects an ineligible catalog record before materializing it %j",
  async (changes) => {
    catalog({ ...object, ...changes });
    const storage = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", storage);

    await expect(readLibraryAttachment(ID)).resolves.toBeNull();
    expect(storage).not.toHaveBeenCalled();
  }
);

it("bounds bytes during streaming and refuses a changed recorded digest", async () => {
  catalog();
  const cancel = vi.fn<() => void>();
  const tooMuch = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(image.byteLength + 1));
    },
    cancel,
  });
  const headers = { "content-type": "image/webp" };
  const storage = vi.fn<typeof fetch>();
  storage.mockResolvedValueOnce(new Response(tooMuch, { headers }));
  storage.mockResolvedValueOnce(
    new Response(new Uint8Array(image.byteLength), { headers })
  );
  vi.stubGlobal("fetch", storage);

  await expect(readLibraryAttachment(ID)).resolves.toBeNull();
  expect(cancel).toHaveBeenCalledOnce();
  await expect(readLibraryAttachment(ID)).resolves.toBeNull();
});

it("rejects a redirect or a response with different content", async () => {
  catalog();
  const storage = vi.fn<typeof fetch>();
  storage.mockResolvedValueOnce(
    Response.redirect("https://outside.invalid/asset", 302)
  );
  storage.mockResolvedValueOnce(
    new Response(image, { headers: { "content-type": "text/html" } })
  );
  vi.stubGlobal("fetch", storage);

  await expect(readLibraryAttachment(ID)).resolves.toBeNull();
  await expect(readLibraryAttachment(ID)).resolves.toBeNull();
  expect(storage).toHaveBeenCalledTimes(2);
  for (const [url] of storage.mock.calls)
    expect(new URL(String(url)).hostname).toBe("library-fixture.invalid");
});

it("opens a selected source at the normal raster size limit through the configured storage provider", async () => {
  vi.stubEnv("NEXT_PUBLIC_GRIDA_LIBRARY_STORAGE_PROVIDER", "tigris");
  vi.stubEnv(
    "NEXT_PUBLIC_GRIDA_LIBRARY_ASSET_ORIGIN",
    "https://assets-fixture.invalid"
  );
  const bytes = new Uint8Array(4 * 1024 * 1024 + 1);
  bytes.set(image);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  catalog({ ...object, bytes: bytes.length, sha256 });
  const storage = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(bytes, { headers: { "content-type": object.mimetype } })
    );
  vi.stubGlobal("fetch", storage);

  await expect(readLibraryAttachment(ID)).resolves.toBeNull();
  expect(storage).not.toHaveBeenCalled();
  const result = await openLibraryReference(
    { kind: "open_reference", id: ID, sha256 },
    new AbortController().signal
  );
  expect(result.kind === "ok" ? result.bytes.byteLength : 0).toBe(bytes.length);
  expect(String(storage.mock.calls[0][0])).toBe(
    `https://assets-fixture.invalid/${sha256}.webp`
  );
});

it("refuses a replaced catalog version before fetching", async () => {
  catalog();
  const storage = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", storage);

  await expect(
    openLibraryReference(
      { kind: "open_reference", id: ID, sha256: "a".repeat(64) },
      new AbortController().signal
    )
  ).resolves.toEqual({ kind: "changed" });
  expect(storage).not.toHaveBeenCalled();
});

it("opens bounded UTF-8 SVG as original bytes, and declines unsupported formats", async () => {
  const svg = new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg"/>'
  );
  const mime = "image/svg+xml";
  const sha256 = createHash("sha256").update(svg).digest("hex");
  const svgObject = {
    ...object,
    path: "catalog/vector.svg",
    mimetype: mime,
    bytes: svg.length,
    sha256,
  };
  catalog(svgObject);
  const storage = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(svg, { headers: { "content-type": mime } })
    );
  vi.stubGlobal("fetch", storage);
  const selection = { kind: "open_reference" as const, id: ID };
  const signal = new AbortController().signal;

  await expect(openLibraryReference(selection, signal)).resolves.toEqual({
    kind: "ok",
    mime,
    bytes: svg.buffer,
  });
  catalog({ ...svgObject, mimetype: "application/pdf" });
  await expect(openLibraryReference(selection, signal)).resolves.toEqual({
    kind: "unsupported",
  });
  expect(storage).toHaveBeenCalledOnce();
});

it("returns a bounded, derived PNG for an authenticated WebP catalog asset", async () => {
  const webp = Uint8Array.from(
    Buffer.from(
      "UklGRqQAAABXRUJQVlA4IJgAAADwDQCdASosAZYAPm02mUmkIqKhICgAgA2JaW7hdrEe3AfgAAAT2Ae+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtWAAA/v9PN///56ZrzB/Xh//+YJG6r9+ADglKIEAAAAAAAA==",
      "base64"
    )
  );
  const sha256 = createHash("sha256").update(webp).digest("hex");
  catalog({ ...object, width: 300, height: 150, bytes: webp.length, sha256 });
  const storage = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(webp, { headers: { "content-type": object.mimetype } })
    );
  vi.stubGlobal("fetch", storage);

  const preview = await readLibraryPreview(
    { kind: "preview", id: ID, sha256 },
    new AbortController().signal
  );
  expect(preview.kind).toBe("ok");
  if (preview.kind !== "ok") throw new Error("missing preview");
  expect(preview.mime).toBe("image/png");
  const header = new DataView(preview.bytes);
  expect(Array.from(new Uint8Array(preview.bytes, 0, 8))).toEqual([
    137, 80, 78, 71, 13, 10, 26, 10,
  ]);
  expect([header.getUint32(16), header.getUint32(20)]).toEqual([128, 64]);
  expect(storage).toHaveBeenCalledOnce();
});
