import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopLibrary } from "@grida/desktop-bridge";

const { page } = vi.hoisted(() => ({
  page: vi.fn<
    (request: DesktopLibrary.PageRequest) => Promise<DesktopLibrary.Page>
  >(),
}));

vi.mock("@/lib/desktop/library-client", () => ({
  DesktopLibraryClient: { page },
}));

import {
  resolveDesignBrowsePage,
  resolveLibraryExplorerPage,
} from "./design-search";

beforeEach(() => {
  page.mockReset();
  page.mockResolvedValue({ items: [], count: 0 });
});

describe("resolveDesignBrowsePage", () => {
  it("keeps the general reference gallery unfiltered", async () => {
    await resolveDesignBrowsePage([0, 29]);

    expect(page).toHaveBeenCalledWith({ kind: "browse", range: [0, 29] });
  });

  it("requests only model-attachable raster images for the composer picker", async () => {
    await resolveDesignBrowsePage([0, 29], { attachmentImagesOnly: true });

    expect(page).toHaveBeenCalledWith({
      kind: "browse",
      range: [0, 29],
      attachmentImagesOnly: true,
    });
  });
});

describe("resolveLibraryExplorerPage", () => {
  const item: DesktopLibrary.Item = {
    id: "452ca2ce-a15b-4548-b9bb-c71081101411",
    title: "Editorial poster",
    url: "https://example.com/poster.png",
    width: 1200,
    height: 1600,
    mime: "image/png",
  };

  const sources = [
    { kind: "browse" },
    { kind: "search", query: "red editorial poster" },
    { kind: "similar", objectId: item.id },
  ] as const;

  it.each(sources)(
    "pages $kind without promoting an estimate to a bound",
    async (source) => {
      page.mockResolvedValue({ items: [item], count: 631 });

      await expect(
        resolveLibraryExplorerPage(source, [30, 59])
      ).resolves.toEqual({
        items: [item],
        exactCount: undefined,
      });
      expect(page).toHaveBeenCalledWith({ ...source, range: [30, 59] });
    }
  );

  it.each(sources)(
    "propagates $kind failures to the explorer",
    async (source) => {
      const failure = new Error("library unavailable");
      page.mockRejectedValue(failure);

      await expect(resolveLibraryExplorerPage(source, [0, 29])).rejects.toThrow(
        failure
      );
    }
  );
});
