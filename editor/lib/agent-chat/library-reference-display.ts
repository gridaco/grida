import {
  DesktopLibrary,
  type NativeChatDisplayPart,
  type NativeChatMessageContext,
} from "@grida/desktop-bridge";
import { LibraryStorage } from "../library/storage";

/** The presentation projection shared by draft, message, and tool cards. */
export namespace LibraryReferenceDisplay {
  export const part = { kind: "library.references", version: 1 } as const;

  export function parts(
    context: NativeChatMessageContext
  ): readonly NativeChatDisplayPart[] {
    return context.libraryReferences?.length
      ? [
          ...context.displayParts,
          { ...part, data: { references: context.libraryReferences } },
        ]
      : context.displayParts;
  }

  export function read(value: unknown): readonly DesktopLibrary.Reference[] {
    return DesktopLibrary.parseReferences(value) ?? [];
  }

  export function thumbnail(
    reference: Pick<DesktopLibrary.Reference, "preview">
  ) {
    const url = reference.preview?.url;
    return url && LibraryStorage.isPublicAssetUrl(url) ? url : undefined;
  }

  export function type(mime?: string) {
    if (mime?.startsWith("image/")) return "Image";
    if (mime?.startsWith("video/")) return "Video";
    if (mime?.startsWith("audio/")) return "Audio";
    if (mime === "application/pdf" || mime?.startsWith("text/"))
      return "Document";
    return "File";
  }
}
