import type { BrowserWindow } from "electron";
import { EventEmitter } from "node:events";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { workspaceMediaUrl } from "../bridge/workspace-media";
import { BUNDLED_RENDERER_BASE_URL } from "./bundled-renderer-origin";
import { installWindowContextMenu } from "./window-context-menu";

type Item = { label: string; click(): void | Promise<void> };
const native = vi.hoisted(() => ({
  popup: vi.fn<(items: Item[]) => void>(),
  reveal: vi.fn<(file: string) => void>(),
  error: vi.fn<() => void>(),
}));
vi.mock("electron", () => ({
  Menu: {
    buildFromTemplate: (items: Item[]) => ({
      popup: () => native.popup(items),
    }),
  },
  shell: { showItemInFolder: native.reveal },
  dialog: { showMessageBox: native.error },
}));
vi.mock("./services-sidecar-client", () => ({
  servicesSidecarClient: { findWorkspace: async () => ({ root: "/project" }) },
}));

const id = "0123456789abcdef";
const page = BUNDLED_RENDERER_BASE_URL + "/desktop/workspace?id=" + id;
const relative = "exports/My #1.gif";
const srcURL = workspaceMediaUrl(id, relative);

function preview() {
  const mainFrame = { url: page };
  const copyImageAt = vi.fn<(x: number, y: number) => void>();
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () => new Response("G", { status: 206 })
  );
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame,
    copyImageAt,
    session: { fetch },
    getURL: () => mainFrame.url,
    isDestroyed: () => false,
  });
  installWindowContextMenu({
    webContents,
    isDestroyed: () => false,
  } as unknown as BrowserWindow);
  function open(overrides = {}) {
    webContents.emit(
      "context-menu",
      {},
      {
        frame: mainFrame,
        mediaType: "image",
        hasImageContents: true,
        srcURL,
        x: 12,
        y: 34,
        ...overrides,
      }
    );
    return native.popup.mock.lastCall?.[0] ?? [];
  }
  return { open, mainFrame, copyImageAt, fetch };
}

beforeEach(() => {
  vi.clearAllMocks();
});

it("copies the displayed image and rechecks only the selected file on reveal", async () => {
  const { open, fetch, copyImageAt } = preview();
  const [copy, reveal] = open();
  expect(copy.label).toBe("Copy Image");
  copy.click();
  expect(copyImageAt).toHaveBeenCalledWith(12, 34);
  expect(fetch).not.toHaveBeenCalled();
  await reveal.click();
  expect(fetch).toHaveBeenCalledWith(
    srcURL,
    expect.objectContaining({
      headers: { Range: "bytes=0-0" },
      cache: "no-store",
    })
  );
  expect(native.reveal).toHaveBeenCalledExactlyOnceWith(
    path.join("/project", relative)
  );
});

it("offers only copy for non-file previews", () => {
  const { open } = preview();
  for (const srcURL of [
    "https://example.org/a.png",
    "blob:example",
    "data:image/png;base64,AA==",
  ]) {
    expect(open({ srcURL }).map((item) => item.label)).toEqual(["Copy Image"]);
  }
});

it("ignores other frames, untrusted pages, unavailable images and foreign paths", () => {
  const { open, mainFrame } = preview();
  open({ frame: { url: page } });
  open({ hasImageContents: false });
  open({ srcURL: workspaceMediaUrl("aaaaaaaaaaaaaaaa", "a.png") });
  open({ srcURL: workspaceMediaUrl(id, "../a.png") });
  open({ srcURL: srcURL.replace("exports/", "exports%2F") });
  open({ srcURL: "file:///outside.png" });
  mainFrame.url = page.replace(
    BUNDLED_RENDERER_BASE_URL,
    "https://example.org"
  );
  open();
  expect(native.popup).not.toHaveBeenCalled();
});

it("handles missing files and discards a reveal after navigation", async () => {
  const { open, mainFrame, fetch } = preview();
  fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await open()[1].click();
  expect(native.error).toHaveBeenCalledOnce();
  const pending = open()[1].click();
  mainFrame.url = page + "&session=other";
  await pending;
  expect(native.reveal).not.toHaveBeenCalled();
  expect(native.error).toHaveBeenCalledOnce();
});
