import type { DesktopLibrary } from "@grida/desktop-bridge";
import { DesktopLibraryClient } from "@/lib/desktop/library-client";
import type {
  LibraryExplorerPage,
  LibraryExplorerSource,
} from "@/kits/library-explorer";

export type DesignLibraryPin = DesktopLibrary.Item;
export type DesignLibraryPage = {
  items: DesignLibraryPin[];
  count: number | undefined;
};

export const DESIGN_SEARCH_PAGE = 30;

export async function resolveLibraryExplorerPage(
  source: LibraryExplorerSource,
  range: [number, number]
): Promise<LibraryExplorerPage> {
  const { items } = await DesktopLibraryClient.page({ ...source, range });
  // Catalog estimates cannot stop the explorer before it reaches a short page.
  return { items, exactCount: undefined };
}

export async function resolveDesignBrowsePage(
  range: [number, number],
  options: { attachmentImagesOnly?: boolean } = {}
): Promise<DesignLibraryPage> {
  const { items, count } = await DesktopLibraryClient.page({
    kind: "browse",
    range,
    ...options,
  });
  return { items, count };
}
