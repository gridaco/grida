import type { MediaItem } from "@nothing-sdk/n4-editor/types";
import type { WorkspaceMention } from "@/kits/composer/workspace-mention";
import { MediaSelection, type SelectionModifiers } from "./media-selection";

export type MediaFolder = {
  kind: "folder";
  source: string;
  name: string;
  count: number;
};
type Entry = MediaItem | MediaFolder;

export type MediaTarget = {
  item: { kind: Entry["kind"]; source: string; name: string };
  sourceFrame?: number;
};
type Skim = { source: string; frame: number };

export type MediaAsset = { item: MediaItem; label: string; browsable: boolean };
type MediaDirectory = {
  path: string;
  name: string;
  folders: readonly MediaFolder[];
  groups: readonly { label: string; assets: readonly MediaAsset[] }[];
};

const groups: readonly { label: string; kind: MediaItem["kind"] }[] = [
  { label: "Compositions", kind: "composition" },
  { label: "Artwork", kind: "artwork" },
  { label: "Movies", kind: "movie" },
  { label: "Images", kind: "image" },
  { label: "Sounds", kind: "sound" },
];

function parent(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

function name(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

function label(item: MediaItem) {
  if (item.kind === "composition") return item.name;
  const filename = name(item.source);
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return item.name;
  const extension = filename.slice(dot);
  return item.name.length > extension.length &&
    item.name.toLowerCase().endsWith(extension.toLowerCase())
    ? item.name.slice(0, -extension.length)
    : item.name;
}

/**
 * Projects the SDK's media inventory into folders and asset cards. Owns the
 * current directory, visible selection, and the targets captured for actions.
 * The renderer supplies pointer hits and the frame currently shown while skimming.
 */
export class MediaBrowser {
  readonly selection = new MediaSelection();
  private inventory: readonly MediaItem[] = [];
  private signature?: string;
  private directory: MediaDirectory = {
    path: "",
    name: "",
    folders: [],
    groups: [],
  };
  private entries = new Map<string, Entry>();
  private order: string[] = [];
  private directories = new Set<string>();

  get view(): MediaDirectory {
    return this.directory;
  }

  update(items: readonly MediaItem[], invalidate = false): boolean {
    const signature = JSON.stringify(items);
    if (signature === this.signature && !invalidate) return false;
    this.signature = signature;
    this.inventory = items;
    let path = this.directory.path;
    let view = this.readDirectory(path);
    while (path && !view.folders.length && !view.groups.length) {
      path = parent(path);
      view = this.readDirectory(path);
    }
    this.present(view);
    this.selection.retain(this.order);
    return true;
  }

  enter(path: string): boolean {
    if (!this.directories.has(path)) return false;
    this.present(this.readDirectory(path));
    this.selection.clear();
    return true;
  }

  up(): string | undefined {
    const path = this.directory.path;
    if (!path) return;
    this.present(this.readDirectory(parent(path)));
    this.selection.replace(this.entries.has(path) ? [path] : []);
    return path;
  }

  select(path: string, modifiers?: SelectionModifiers) {
    if (this.entries.has(path))
      this.selection.select(path, this.order, modifiers);
  }

  context(path: string | undefined, skim?: Skim) {
    if (path === undefined) {
      const target: MediaTarget = {
        item: {
          kind: "folder",
          source: this.directory.path,
          name: this.directory.name || "Project folder",
        },
      };
      return { selectionChanged: false, targets: [target] };
    }
    const action = this.action(path);
    if (!action) return;
    return {
      selectionChanged: action.selectionChanged,
      targets: action.entries.map(
        (item): MediaTarget => ({
          item,
          sourceFrame: skim?.source === item.source ? skim.frame : undefined,
        })
      ),
    };
  }

  drag(path: string) {
    const action = this.action(path);
    if (!action) return;
    return {
      selectionChanged: action.selectionChanged,
      label:
        action.item.kind === "folder" ? action.item.name : label(action.item),
      placement: action.item.kind === "folder" ? undefined : action.item,
      references: action.entries.map(
        (item): WorkspaceMention.Reference => ({
          kind:
            item.kind === "folder" || item.kind === "composition"
              ? "folder"
              : "file",
          path: item.source,
        })
      ),
    };
  }

  private action(path: string) {
    const item = this.entries.get(path);
    if (!item) return;
    const selectionChanged = this.selection.selectForContext(path);
    const entries = [...this.entries.values()].filter(({ source }) =>
      this.selection.paths.has(source)
    );
    return { item, selectionChanged, entries };
  }

  private readDirectory(path: string): MediaDirectory {
    const prefix = path ? `${path}/` : "";
    const folders = new Map<string, number>();
    const items: MediaItem[] = [];
    for (const item of this.inventory) {
      if (!item.source.startsWith(prefix)) continue;
      const slash = item.source.indexOf("/", prefix.length);
      if (slash === -1) items.push(item);
      else {
        const folder = item.source.slice(0, slash);
        folders.set(folder, (folders.get(folder) ?? 0) + 1);
      }
    }

    const assets = items.map(
      (item): MediaAsset => ({
        item,
        label: label(item),
        browsable: item.kind === "composition" && folders.delete(item.source),
      })
    );
    return {
      path,
      name: name(path),
      folders: Array.from(folders, ([source, count]) => ({
        kind: "folder",
        source,
        name: name(source),
        count,
      })),
      groups: groups.flatMap(({ label, kind }) => {
        const matching = assets.filter(({ item }) => item.kind === kind);
        return matching.length ? [{ label, assets: matching }] : [];
      }),
    };
  }

  private present(view: MediaDirectory) {
    this.directory = view;
    this.entries = new Map();
    this.directories = new Set();
    for (const folder of view.folders) {
      this.entries.set(folder.source, folder);
      this.directories.add(folder.source);
    }
    for (const group of view.groups) {
      for (const { item, browsable } of group.assets) {
        this.entries.set(item.source, item);
        if (browsable) this.directories.add(item.source);
      }
    }
    this.order = [...this.entries.keys()];
  }
}
