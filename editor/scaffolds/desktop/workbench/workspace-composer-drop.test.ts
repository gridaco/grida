import { expect, test, vi } from "vitest";
import type { ComposerTransfer } from "@/kits/composer/composer-transfer";
import type { ComposerReferenceReceiver } from "@/kits/composer/composer-reference-drop";
import type { WorkspaceArtifact } from "@/lib/desktop/workspace-artifact";
import { WorkspaceComposerDrop } from "./workspace-composer-drop";

type Attach = Parameters<typeof WorkspaceComposerDrop.deliver>[1]["attach"];

const project = "/projects/film";
const paper = { kind: "file", file: new File([], "shot %.mp4") } as const;
const folder = { kind: "directory", file: new File([], "parts") } as const;
const outside = { kind: "file", file: new File([], "external.txt") } as const;

test("inlines confirmed project entries and preserves external attachments in a mixed drop", async () => {
  const readDirectory = vi.fn<WorkspaceArtifact.Readdir>(async () => [
    {
      kind: "file",
      name: paper.file.name,
      rel_path: `assets/${paper.file.name}`,
    },
    {
      kind: "directory",
      name: folder.file.name,
      rel_path: "assets/parts",
    },
  ]);
  const result = await WorkspaceComposerDrop.resolve(
    { source: "drop", resources: [paper, outside, folder] },
    {
      root: project,
      pathForFile: (file) =>
        file === outside.file
          ? `${project}-other/${file.name}`
          : `${project}/assets/${file.name}`,
      readDirectory,
    }
  );
  expect(result).toEqual({
    references: [
      { kind: "file", path: "assets/shot %.mp4" },
      { kind: "folder", path: "assets/parts" },
    ],
    attachments: [outside],
  });
  expect(result.attachments[0]?.file).toBe(outside.file);
  expect(readDirectory).toHaveBeenCalledExactlyOnceWith("assets");
});

test("keeps clipboard input on the attachment path", async () => {
  const pathForFile = vi.fn<(file: File) => string>(
    () => `${project}/${paper.file.name}`
  );
  const readDirectory = vi.fn<WorkspaceArtifact.Readdir>(async () => []);
  expect(
    await WorkspaceComposerDrop.resolve(
      { source: "paste", resources: [paper] },
      { root: project, pathForFile, readDirectory }
    )
  ).toEqual({ references: [], attachments: [paper] });
  expect(pathForFile).not.toHaveBeenCalled();
  expect(readDirectory).not.toHaveBeenCalled();
});

test("keeps unverified, pathless, and symlink entries on the attachment path", async () => {
  const paths = [
    "",
    project,
    `${project}/../unrelated`,
    `${project}/linked`,
    `${project}/broken/media`,
    `${project}/missing`,
  ];
  const resources: ComposerTransfer.Resource[] = paths.map((_, i) => ({
    kind: "file",
    file: new File([], String(i)),
  }));
  const readDirectory = vi.fn<WorkspaceArtifact.Readdir>(async (parent) => {
    if (parent === "broken") throw new Error("workspace read refused");
    return [{ kind: "symlink", name: "linked", rel_path: "linked" }];
  });
  expect(
    await WorkspaceComposerDrop.resolve(
      { source: "drop", resources },
      {
        root: project,
        pathForFile: (file) => paths[Number(file.name)],
        readDirectory,
      }
    )
  ).toEqual({ references: [], attachments: resources });
  expect(readDirectory.mock.calls).toEqual([[""], ["broken"]]);
});

test("a pending lookup cannot deliver to a replacement draft", async () => {
  const listed =
    Promise.withResolvers<{ kind: "file"; name: string; rel_path: string }[]>();
  const appendReferences = vi.fn<ComposerReferenceReceiver["receive"]>(
    () => true
  );
  const attach = vi.fn<Attach>(async () => {});
  let active = true;
  const delivery = WorkspaceComposerDrop.deliver(
    { source: "drop", resources: [paper, outside] },
    {
      workspace: {
        root: project,
        pathForFile: (file) =>
          file === paper.file
            ? `${project}/${file.name}`
            : `/other/${file.name}`,
        readDirectory: () => listed.promise,
      },
      isCurrent: () => active,
      appendReferences,
      attach,
    }
  );
  active = false;
  listed.resolve([
    { kind: "file", name: paper.file.name, rel_path: paper.file.name },
  ]);
  await delivery;
  expect(appendReferences).not.toHaveBeenCalled();
  expect(attach).not.toHaveBeenCalled();
});

test.each([true, false])(
  "preserves original attachment handles when inline insertion succeeds: %s",
  async (accepted) => {
    const appendReferences = vi.fn<ComposerReferenceReceiver["receive"]>(
      () => accepted
    );
    const attach = vi.fn<Attach>(async () => {});
    const resources = [paper, outside];
    await WorkspaceComposerDrop.deliver(
      { source: "drop", resources },
      {
        workspace: {
          root: project,
          pathForFile: (file) =>
            file === paper.file
              ? `${project}/${file.name}`
              : `/other/${file.name}`,
          readDirectory: async () => [
            { kind: "file", name: paper.file.name, rel_path: paper.file.name },
          ],
        },
        isCurrent: () => true,
        appendReferences,
        attach,
      }
    );
    expect(appendReferences).toHaveBeenCalledExactlyOnceWith([
      { kind: "file", path: paper.file.name },
    ]);
    expect(attach).toHaveBeenCalledExactlyOnceWith(
      accepted ? [outside] : resources
    );
  }
);
