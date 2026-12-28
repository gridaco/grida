/** Extension hints for media viewers and file attachments. The browser
 * determines whether the codec is supported when it loads the file. */
export namespace PlaybackFile {
  export const audio = {
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/ogg",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".aac": "audio/aac",
    ".aif": "audio/aiff",
    ".aiff": "audio/aiff",
  };
  export const video = {
    ".mp4": "video/mp4",
    ".m4v": "video/x-m4v",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".ogv": "video/ogg",
    ".mpg": "video/mpeg",
    ".mpeg": "video/mpeg",
    ".avi": "video/x-msvideo",
    ".mkv": "video/x-matroska",
    ".3gp": "video/3gpp",
    ".3g2": "video/3gpp2",
  };

  const types: Record<string, string> = { ...audio, ...video };

  export function mimeType(name: string): string | undefined {
    const extension = /\.[a-z0-9]+$/i.exec(name)?.[0].toLowerCase();
    return extension ? types[extension] : undefined;
  }

  export function kind(
    name: string,
    mime?: string
  ): "audio" | "video" | undefined {
    const type = mimeType(name);
    if (type === "video/webm" && mime === "audio/webm") return "audio";
    if (type?.startsWith("audio/")) return "audio";
    if (type?.startsWith("video/")) return "video";
  }
}
