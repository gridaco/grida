import type { DesktopLibrary } from "@grida/desktop-bridge";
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
}
