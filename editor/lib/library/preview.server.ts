import "server-only";

import { DesktopLibrary } from "@grida/desktop-bridge";
import { detectContentType, getSharp } from "next/dist/server/image-optimizer";
import { isSupportedImageType } from "@/lib/agent-chat/image-attachment";

const MAX_SOURCE_PIXELS = 64 * 1024 * 1024;

/** Derive one still using Next's installed raster codec. A thumbnail is never a catalog original. */
export async function createLibraryPreview(
  mime: string,
  source: ArrayBuffer
): Promise<ArrayBuffer | null> {
  if (
    !isSupportedImageType(mime) ||
    source.byteLength === 0 ||
    source.byteLength > DesktopLibrary.maxOpenImageBytes
  )
    return null;
  const input = Buffer.from(source);
  if ((await detectContentType(input, true)) !== mime) return null;

  const png = await getSharp(1)(input, {
    limitInputPixels: MAX_SOURCE_PIXELS,
    sequentialRead: true,
  })
    .timeout({ seconds: 3 })
    .rotate()
    .resize({
      width: DesktopLibrary.previewSide,
      height: DesktopLibrary.previewSide,
      fit: "inside",
      withoutEnlargement: true,
    })
    .png()
    .toBuffer();
  return png.byteLength <= DesktopLibrary.maxPreviewBytes
    ? Uint8Array.from(png).buffer
    : null;
}
