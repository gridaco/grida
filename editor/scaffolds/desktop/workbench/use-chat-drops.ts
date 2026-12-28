import { useLayoutEffect, useRef, type RefObject } from "react";
import type { ComposerTransfer } from "@/kits/composer/composer-transfer";
import type { ComposerReferenceReceiver } from "@/kits/composer/composer-reference-drop";
import { getDesktopBridge, workspaces } from "@/lib/desktop/bridge";
import type { WorkspaceArtifact } from "@/lib/desktop/workspace-artifact";
import type { AgentComposerDraft } from "../shared/agent-composer-input";
import { WorkspaceComposerDrop } from "./workspace-composer-drop";

/** The editor consumes its own drops first. The rest of the chat uses the
 * same intake. Only the fallback for raw attachments depends on the agent. */
export function useChatDrops({
  draft,
  controller,
  scope,
  queuedInput,
  queueCheckout,
  available,
  workspaceId,
  workingDirectory,
  readWorkspaceDirectory,
  isCurrent,
  attach,
}: {
  draft: RefObject<AgentComposerDraft | null>;
  controller: object;
  scope: string | number;
  queuedInput?: string;
  queueCheckout?: string;
  available: boolean;
  workspaceId?: string;
  workingDirectory?: string;
  readWorkspaceDirectory?: WorkspaceArtifact.Readdir;
  isCurrent(): boolean;
  attach(resources: readonly ComposerTransfer.Resource[]): void | Promise<void>;
}) {
  // A directory lookup can outlive its draft, even across A → B → A.
  const owner = useRef<object | null>(null);
  useLayoutEffect(() => {
    owner.current = available ? {} : null;
    return () => {
      owner.current = null;
    };
  }, [
    controller,
    scope,
    queuedInput,
    queueCheckout,
    available,
    workspaceId,
    workingDirectory,
    readWorkspaceDirectory,
  ]);

  const onReferenceDrop: ComposerReferenceReceiver = {
    accepts: () =>
      !!owner.current &&
      isCurrent() &&
      !!draft.current?.appendWorkspaceMentions,
    receive: (references) =>
      draft.current?.appendWorkspaceMentions?.(references) ?? false,
  };
  function onTransfer(event: ComposerTransfer.Event) {
    const target = owner.current;
    if (!target) return;
    const pathForFile = getDesktopBridge()?.shell?.get_path_for_file;
    const readDirectory =
      readWorkspaceDirectory ??
      (workspaceId &&
        ((path: string) => workspaces.readdir(workspaceId, path)));
    void WorkspaceComposerDrop.deliver(event, {
      workspace:
        workingDirectory && pathForFile && readDirectory
          ? { root: workingDirectory, pathForFile, readDirectory }
          : undefined,
      isCurrent: () => owner.current === target && isCurrent(),
      appendReferences: draft.current?.appendWorkspaceMentions,
      attach,
    });
  }
  return { onTransfer, onReferenceDrop };
}
