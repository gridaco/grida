"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { DesktopPageShell } from "@/scaffolds/desktop/chrome/page-shell";
import { DesktopMediaTools } from "./desktop-media-tools";
import { DesktopMediaTool } from "./media-tool-registry";

export default function DesktopToolsPage() {
  const [generationBusy, setGenerationBusy] = useState(false);
  const searchParams = useSearchParams();
  const selection = DesktopMediaTool.resolveSelection(
    searchParams.get("tool"),
    searchParams.get("model")
  );
  return (
    <DesktopPageShell navigationDisabled={generationBusy}>
      <DesktopMediaTools
        selection={selection}
        initialMediaId={searchParams.get("item")}
        onGenerationBusyChange={setGenerationBusy}
      />
    </DesktopPageShell>
  );
}
