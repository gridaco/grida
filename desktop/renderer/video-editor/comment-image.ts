import { FilmChatContext } from "../../../editor/lib/desktop/film-chat-context";
import { imageData } from "@nothing-sdk/editor/preview";

type Picture = Parameters<typeof imageData>[0];
type PictureSize = readonly [number, number];
type Region = readonly [number, number, number, number];

function rasterRegion(
  picture: Picture,
  size: PictureSize,
  [x, y, width, height]: Region
) {
  const scaleX = picture.width / size[0];
  const scaleY = picture.height / size[1];
  const left = Math.floor(x * scaleX);
  const top = Math.floor(y * scaleY);
  const right = Math.ceil((x + width) * scaleX);
  const bottom = Math.ceil((y + height) * scaleY);
  return [left, top, right - left, bottom - top];
}

/**
 * Encode a frame or a region in authored coordinates. The portion outside the
 * stage uses the preview background and an outline of the stage edge.
 */
export async function captureCommentImage(
  picture: Picture,
  {
    pictureSize = [picture.width, picture.height],
    region,
    background = "#808080",
    outline = "#e0e0e0",
  }: {
    pictureSize?: PictureSize;
    region?: Region;
    background?: string;
    outline?: string;
  } = {}
) {
  let padded = false;
  if (region) {
    const [x, y, width, height] = region;
    if (
      !(
        Math.max(0, x) < Math.min(pictureSize[0], x + width) &&
        Math.max(0, y) < Math.min(pictureSize[1], y + height)
      )
    )
      return;
    padded =
      x < 0 ||
      y < 0 ||
      x + width > pictureSize[0] ||
      y + height > pictureSize[1];
  }

  const [x, y, rasterWidth, rasterHeight] = region
    ? rasterRegion(picture, pictureSize, region)
    : [0, 0, picture.width, picture.height];
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const sourceWidth = Math.min(picture.width, x + rasterWidth) - left;
  const sourceHeight = Math.min(picture.height, y + rasterHeight) - top;
  if (!(sourceWidth > 0 && sourceHeight > 0)) return;
  const width = padded ? rasterWidth : sourceWidth;
  const height = padded ? rasterHeight : sourceHeight;

  const scale = Math.min(1, 640 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const graphics = canvas.getContext("2d");
  if (!graphics) return;

  const scaleX = canvas.width / width;
  const scaleY = canvas.height / height;
  const destWidth = sourceWidth * scaleX;
  const destHeight = sourceHeight * scaleY;
  const bitmap = await createImageBitmap(
    imageData(picture),
    left,
    top,
    sourceWidth,
    sourceHeight,
    {
      resizeWidth: Math.max(1, Math.round(destWidth)),
      resizeHeight: Math.max(1, Math.round(destHeight)),
    }
  );
  try {
    if (padded) {
      graphics.fillStyle = background;
      graphics.fillRect(0, 0, canvas.width, canvas.height);
      graphics.drawImage(
        bitmap,
        (left - x) * scaleX,
        (top - y) * scaleY,
        destWidth,
        destHeight
      );
      graphics.strokeStyle = outline;
      graphics.strokeRect(
        -x * scaleX,
        -y * scaleY,
        picture.width * scaleX,
        picture.height * scaleY
      );
    } else {
      graphics.drawImage(bitmap, 0, 0);
    }
  } finally {
    bitmap.close();
  }
  const image = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", 0.8)
  );
  if (
    image?.type === "image/jpeg" &&
    image.size > 0 &&
    image.size <= FilmChatContext.maxFrameBytes
  )
    return new File([image], "Video frame.jpg", { type: image.type });
}
