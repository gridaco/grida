import { afterEach, expect, it, vi } from "vitest";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  createLibraryClient: vi.fn<() => Promise<unknown>>(),
  openLibraryReference:
    vi.fn<
      typeof import("@/app/(library)/library/attachment").openLibraryReference
    >(),
  readLibraryAttachment:
    vi.fn<
      typeof import("@/app/(library)/library/attachment").readLibraryAttachment
    >(),
  readLibraryPreview:
    vi.fn<
      typeof import("@/app/(library)/library/attachment").readLibraryPreview
    >(),
}));
vi.mock("@/lib/supabase/server", () => ({
  createLibraryClient: mocks.createLibraryClient,
}));
vi.mock("@/app/(library)/library/actions", () => ({
  browse: vi.fn<() => void>(),
  search: vi.fn<() => void>(),
  similar: vi.fn<() => void>(),
}));
vi.mock("@/app/(library)/library/attachment", () => ({
  readLibraryAttachment: mocks.readLibraryAttachment,
  readLibraryPreview: mocks.readLibraryPreview,
  openLibraryReference: mocks.openLibraryReference,
}));

const origin = "https://editor.example";
const first = "842a704f-f07c-403f-82eb-95696c65ded0";
const second = "db10a5c3-30ad-41cf-b2d2-8127e0e73450";
const raster = "7f794011-7556-41a0-8ef4-7e8410302872";
const sha256 = "a".repeat(64);

function post(input: unknown) {
  return POST(
    new Request(`${origin}/desktop/library`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    })
  );
}

afterEach(() => vi.resetAllMocks());

it("looks up reference metadata by catalog ID without opening the original", async () => {
  const catalog = {
    abortSignal: async () => ({
      data: [
        {
          id: second,
          title: null,
          alt: "Catalog cover",
          mimetype: "application/pdf",
          sha256,
        },
        {
          id: raster,
          title: "WebP asset",
          alt: null,
          mimetype: "image/webp",
          sha256,
        },
      ],
      error: null,
    }),
  };
  const find = vi.fn<
    (column: string, ids: readonly string[]) => typeof catalog
  >(() => catalog);
  mocks.createLibraryClient.mockResolvedValue({
    auth: { getUser: async () => ({ data: { user: { id: "owner" } } }) },
    from: () => ({ select: () => ({ in: find }) }),
  });

  const response = await post({
    kind: "references",
    ids: [first, second, raster],
  });
  expect(response.status).toBe(200);
  expect(find).toHaveBeenCalledExactlyOnceWith("id", [first, second, raster]);
  expect(await response.json()).toEqual({
    references: [
      {
        id: second,
        title: "Catalog cover",
        mime: "application/pdf",
        href: `${origin}/library/o/${second}`,
        sha256,
      },
      {
        id: raster,
        title: "WebP asset",
        mime: "image/webp",
        href: `${origin}/library/o/${raster}`,
        sha256,
        preview: { url: `${origin}/desktop/library/preview/${raster}` },
      },
    ],
    unavailable: [first],
  });
  expect(mocks.readLibraryAttachment).not.toHaveBeenCalled();
  expect(mocks.openLibraryReference).not.toHaveBeenCalled();
  expect(mocks.readLibraryPreview).not.toHaveBeenCalled();
});

it("serves an explicitly requested catalog preview separately from the original", async () => {
  const bytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  mocks.readLibraryPreview.mockResolvedValue({
    kind: "ok",
    mime: "image/png",
    bytes: bytes.buffer,
  });
  const input = { kind: "preview", id: first, sha256 };
  const response = await post(input);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(await response.arrayBuffer()).toEqual(bytes.buffer);
  expect(mocks.readLibraryPreview).toHaveBeenCalledExactlyOnceWith(
    input,
    expect.any(AbortSignal)
  );
  expect(mocks.openLibraryReference).not.toHaveBeenCalled();
});

it("denies unauthenticated lookups before reading catalog metadata", async () => {
  const from = vi.fn<() => void>();
  mocks.createLibraryClient.mockResolvedValue({
    auth: { getUser: async () => ({ data: { user: null } }) },
    from,
  });
  const response = await post({ kind: "references", ids: [first] });
  expect(response.status).toBe(401);
  expect(from).not.toHaveBeenCalled();
});

it("returns an explicit status when the original no longer matches the reference", async () => {
  mocks.openLibraryReference.mockResolvedValue({ kind: "changed" });
  const input = { kind: "open_reference", id: first, sha256 };
  const response = await post(input);
  expect(response.status).toBe(409);
  expect(mocks.openLibraryReference).toHaveBeenCalledExactlyOnceWith(
    input,
    expect.any(AbortSignal)
  );
});
