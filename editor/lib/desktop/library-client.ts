import { DesktopLibrary } from "@grida/desktop-bridge";
import { getDesktopBridge } from "./bridge";

export namespace DesktopLibraryClient {
  export async function page(input: DesktopLibrary.PageRequest) {
    const library = getDesktopBridge()?.library;
    if (!library) throw new Error("library_page_unavailable");
    return library.page(input);
  }

  export async function attachment(id: string) {
    const library = getDesktopBridge()?.library;
    if (!library) throw new Error("library_image_unavailable");
    return library.attachment(id);
  }

  export async function preview(id: string, sha256?: string): Promise<Blob> {
    const library = getDesktopBridge()?.library;
    const result = await library?.preview?.(id, sha256);
    if (
      result?.mime !== "image/png" ||
      !result.bytes.byteLength ||
      result.bytes.byteLength > DesktopLibrary.maxPreviewBytes
    )
      throw new Error("library_preview_unavailable");
    return new Blob([result.bytes], { type: result.mime });
  }
}
