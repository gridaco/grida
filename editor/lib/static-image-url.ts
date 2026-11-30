// Web image imports include image metadata. The Desktop bundle emits a URL.
export function staticImageUrl(image: string | { src: string }): string {
  return typeof image === "string" ? image : image.src;
}
