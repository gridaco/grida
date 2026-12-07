import { expect, it, vi } from "vitest";
import { DesktopAccountSession } from "./account-session";
import { DesktopWorkbenchServices } from "./desktop-workbench-services";

vi.mock("./services-sidecar-client", () => ({ servicesSidecarClient: {} }));

const origin = "https://editor.example";
const id = "842a704f-f07c-403f-82eb-95696c65ded0";
const sha256 = "a".repeat(64);
const reference = {
  id,
  title: "Sample",
  mime: "image/svg+xml",
  href: `${origin}/library/o/${id}`,
  sha256,
};

function client(response: Response) {
  const fetchHosted = vi
    .fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockResolvedValue(response);
  const account = new DesktopAccountSession({
    base_url: origin,
    fetch: fetchHosted,
  });
  const subject = vi.spyOn(account, "currentSubject").mockReturnValue("owner");
  return {
    service: new DesktopWorkbenchServices(origin, account, fetchHosted),
    fetchHosted,
    subject,
  };
}

it("resolves catalog IDs through the fixed authenticated API with no asset URL", async () => {
  const { service, fetchHosted } = client(
    Response.json({ references: [reference], unavailable: [] })
  );
  const signal = new AbortController().signal;
  await expect(service.libraryReferences([id], signal)).resolves.toEqual({
    references: [reference],
    unavailable: [],
  });
  expect(fetchHosted).toHaveBeenCalledExactlyOnceWith(
    `${origin}/desktop/library`,
    expect.objectContaining({
      credentials: "include",
      redirect: "manual",
      body: JSON.stringify({ kind: "references", ids: [id] }),
    })
  );
  await expect(
    service.openLibraryReference(reference.href, signal)
  ).rejects.toThrow("library_request_invalid");
});

it("opens the selected source by ID and content version", async () => {
  const { service, fetchHosted } = client(new Response(null, { status: 409 }));
  await expect(
    service.openLibraryReference(id, new AbortController().signal, sha256)
  ).resolves.toEqual({ kind: "changed" });
  expect(fetchHosted).toHaveBeenCalledExactlyOnceWith(
    `${origin}/desktop/library`,
    expect.objectContaining({
      body: JSON.stringify({ kind: "open_reference", id, sha256 }),
    })
  );
});

it("requests a preview from the fixed API and returns only its PNG bytes", async () => {
  const png = Uint8Array.from(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1QAAAABJRU5ErkJggg==",
      "base64"
    )
  );
  const mime = "image/png";
  const { service, fetchHosted } = client(
    new Response(png, { headers: { "content-type": mime } })
  );
  await expect(
    service.libraryPreview(id, new AbortController().signal, sha256)
  ).resolves.toEqual({ bytes: png.buffer, mime });
  expect(fetchHosted).toHaveBeenCalledExactlyOnceWith(
    `${origin}/desktop/library`,
    expect.objectContaining({
      body: JSON.stringify({ kind: "preview", id, sha256 }),
    })
  );
});

it("refuses an off-origin catalog link and an account change in flight", async () => {
  const signal = new AbortController().signal;
  const { service } = client(
    Response.json({
      references: [
        { ...reference, href: `https://other.example/library/o/${id}` },
      ],
      unavailable: [],
    })
  );
  await expect(service.libraryReferences([id], signal)).rejects.toThrow(
    "library_references_unavailable"
  );

  const revoked = client(
    Response.json({ references: [reference], unavailable: [] })
  );
  revoked.subject
    .mockReturnValueOnce("owner")
    .mockReturnValue("another-account");
  await expect(revoked.service.libraryReferences([id], signal)).rejects.toThrow(
    "account_unavailable"
  );
});
