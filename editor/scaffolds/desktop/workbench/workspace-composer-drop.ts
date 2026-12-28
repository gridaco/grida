import type { ComposerTransfer } from "@/kits/composer/composer-transfer";
import { WorkspaceMention } from "@/kits/composer/workspace-mention";
import { WorkspaceArtifact } from "@/lib/desktop/workspace-artifact";

/** Classifies an OS drop against the workspace before editing the draft. */
export namespace WorkspaceComposerDrop {
  type Workspace = {
    root: string;
    pathForFile(file: File): string;
    readDirectory: WorkspaceArtifact.Readdir;
  };

  export async function resolve(
    event: ComposerTransfer.Event,
    workspace: Workspace
  ) {
    const references: WorkspaceMention.Reference[] = [];
    const attachments: ComposerTransfer.Resource[] = [];
    if (event.source !== "drop")
      return { references, attachments: event.resources };

    const windows = /^[a-z]:[\\/]|^\\\\/i.test(workspace.root);
    const normalize = (path: string) =>
      windows ? path.replaceAll("\\", "/") : path;
    const prefix = normalize(workspace.root).replace(/\/+$/, "") + "/";
    const directories = new Map<
      string,
      ReturnType<WorkspaceArtifact.Readdir>
    >();
    const readDirectory: WorkspaceArtifact.Readdir = (parent) => {
      let entries = directories.get(parent);
      if (!entries) {
        entries = workspace.readDirectory(parent).catch(() => []);
        directories.set(parent, entries);
      }
      return entries;
    };
    const checked = await Promise.all(
      event.resources.map(async (resource) => {
        const absolute = normalize(workspace.pathForFile(resource.file));
        if (!absolute.startsWith(prefix)) return;
        const path = absolute.slice(prefix.length);
        if (!WorkspaceMention.isPath(path)) return;

        const entry = await WorkspaceArtifact.find(readDirectory, path);
        if (entry?.kind !== resource.kind) return;
        return {
          kind: resource.kind === "directory" ? "folder" : "file",
          path,
        } satisfies WorkspaceMention.Reference;
      })
    );

    for (const [index, resource] of event.resources.entries()) {
      const reference = checked[index];
      if (reference) references.push(reference);
      else attachments.push(resource);
    }
    return { references, attachments };
  }

  /** Apply a drop only if its original pane still owns the receiving draft. */
  export async function deliver(
    event: ComposerTransfer.Event,
    target: {
      workspace?: Workspace;
      isCurrent(): boolean;
      appendReferences?: (
        references: readonly WorkspaceMention.Reference[]
      ) => boolean;
      attach(
        resources: readonly ComposerTransfer.Resource[]
      ): void | Promise<void>;
    }
  ): Promise<void> {
    if (!target.isCurrent()) return;
    let attachments = event.resources;
    if (
      event.source === "drop" &&
      target.workspace &&
      target.appendReferences
    ) {
      const drop = await resolve(event, target.workspace);
      if (!target.isCurrent()) return;
      if (drop.references.length && target.appendReferences(drop.references))
        attachments = drop.attachments;
    }
    if (attachments.length) await target.attach(attachments);
  }
}
