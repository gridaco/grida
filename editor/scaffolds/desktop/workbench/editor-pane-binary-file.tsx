"use client";

import { FolderOpenIcon } from "lucide-react";
import { Button } from "@app/ui/components/button";
import { workspaces, type Workspace } from "@/lib/desktop/bridge";
import { AudioPlayer } from "@/kits/audio-player";
import { useWorkspaceFileRevision } from "./workspace-changes";
import { WorkspaceFileRevision } from "./workspace-file-revision";
import { WorkspaceFileIcon } from "./workspace-file-icon";
import { WorkspaceFileKind } from "./workspace-file-kind";
import { revealInFinder } from "./workbench-file-actions";

/** Stream playable audio in place. All binary files keep the reveal action. */
export function EditorPaneBinaryFile({
  workspace,
  relPath,
  active,
}: {
  workspace: Workspace;
  relPath: string;
  active: boolean;
}) {
  const source =
    WorkspaceFileKind.binaryFamily(relPath) === "audio"
      ? workspaces.mediaUrl(workspace.id, relPath)
      : undefined;
  return (
    <div
      data-testid="viewer-workspace-binary"
      className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center"
    >
      {source ? (
        <WorkspaceAudio source={source} relPath={relPath} active={active} />
      ) : (
        <>
          <div className="flex size-12 items-center justify-center rounded-xl bg-muted text-muted-foreground">
            <WorkspaceFileIcon relPath={relPath} className="size-6" />
          </div>
          <div className="min-w-0 space-y-1">
            <p className="break-all text-sm font-medium">
              {WorkspaceFileKind.filename(relPath)}
            </p>
            <p className="text-xs text-muted-foreground">
              {WorkspaceFileKind.label(relPath)}
            </p>
          </div>
        </>
      )}
      <Button
        size="sm"
        variant="outline"
        onClick={() => void revealInFinder(workspace, relPath)}
      >
        <FolderOpenIcon aria-hidden />
        Reveal in Finder
      </Button>
    </div>
  );
}

function WorkspaceAudio({
  source,
  relPath,
  active,
}: {
  source: string;
  relPath: string;
  active: boolean;
}) {
  const revision = useWorkspaceFileRevision(
    WorkspaceFileRevision.exact(relPath)
  );
  const url = WorkspaceFileRevision.url(source, revision);
  return (
    <AudioPlayer
      visualization="compact"
      source={url}
      titleHref={url}
      active={active}
      className="max-w-xl text-left"
      title={WorkspaceFileKind.filename(relPath)}
    />
  );
}
