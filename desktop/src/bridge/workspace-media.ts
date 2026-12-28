// GRIDA-SEC-004 — read only by the isolated player preload.
export const AUDIO_PREVIEW_CHANNEL = "grida:workspace:audio-preview";

/** GRIDA-SEC-004 — Build a display URL only. Main checks the workspace grant and path on
 * every read. Both identifiers belong in the path to preserve their case. */
export function workspaceMediaUrl(workspaceId: string, relativePath: string) {
  return `grida-workspace://workspace/${encodeURIComponent(workspaceId)}/${relativePath
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}
