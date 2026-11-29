"use client";

import { useSearchParams } from "next/navigation";
import { DesktopFileShell } from "./file-shell";
import { WindowContentMarker } from "@/scaffolds/desktop/shared/window-content-marker";

/**
 * The dedicated Desktop window for a single file or a `.canvas` deck.
 *
 * Param-discriminated:
 *   - `?docId=<id>` → single-file SVG editor (the services sidecar's opaque
 *     registry; the renderer never sees the absolute path, per GRIDA-SEC-004).
 *   - `?id=<workspaceId>` (+ optional `?path=<basePath>`) → `.canvas` slides
 *     deck, read/written through the workspace bridge fs.
 */
export default function DesktopFilePage() {
  const params = useSearchParams();
  const docId = params.get("docId") ?? undefined;
  const workspaceId = params.get("id") ?? undefined;
  // The `.canvas` bundle's dir within the workspace; "" when the workspace root
  // IS the bundle (a `.canvas` opened directly).
  const basePath = params.get("path") ?? "";
  // Key by the active target so navigating between files/decks remounts the
  // shell cleanly (fresh editor + surface host).
  return (
    <div className="h-dvh">
      {workspaceId && !docId && (
        <WindowContentMarker
          workspaceId={workspaceId}
          surface="canvas"
          basePath={basePath}
        />
      )}
      <DesktopFileShell
        key={docId ?? `${workspaceId}:${basePath}`}
        docId={docId}
        workspaceId={workspaceId}
        basePath={basePath}
      />
    </div>
  );
}
