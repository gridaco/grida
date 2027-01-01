// GRIDA-SEC-004 — history remembers locations and workspace admission grants access.
import type { Workspace } from "@grida/daemon";
import type {
  ProtectedRoots,
  WorkspaceDirectoryIdentity,
} from "@grida/daemon/server";
import type { BrowserWindow, WebFrameMain } from "electron";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { LocalOpenOutcome } from "../bridge/local-open";
import type { VideoExample } from "../bridge/video-comment";
import type { DesktopRegistry } from "./desktop-registry";
import type { ProjectHistory } from "./project-history";
import { RecentTarget } from "./recent-target";
import type { VideoEditorHost } from "./video-editor-host";

export class DesktopProjects {
  private selecting = false;
  private readonly examples = new WeakMap<
    WebFrameMain,
    Awaited<ReturnType<DesktopRegistry["list"]>>
  >();
  private readonly listing = new WeakMap<WebFrameMain, AbortSignal>();

  constructor(
    private readonly history: ProjectHistory,
    private readonly workspaces: {
      openSelected(
        root: string,
        identity: WorkspaceDirectoryIdentity
      ): Promise<Workspace>;
      reopen(root: string): Promise<Workspace>;
    },
    private readonly protectedRoots: Pick<ProtectedRoots, "overlaps">,
    private readonly pick: (
      window: BrowserWindow,
      action: "open" | "create" | { example: string }
    ) => Promise<string | undefined>,
    private readonly historyChanged: () => void,
    private readonly film?: Pick<
      VideoEditorHost,
      "supports" | "prepare" | "create" | "open"
    >,
    private readonly registry?: Pick<DesktopRegistry, "list" | "install">
  ) {}

  list() {
    return this.history.list();
  }

  async listExamples(
    window: BrowserWindow,
    signal: AbortSignal,
    check: () => void
  ): Promise<readonly VideoExample[]> {
    const frame = window.webContents.mainFrame;
    // A new visit can reuse the frame before the cancelled helper exits.
    const active = this.listing.get(frame);
    if (
      !this.film ||
      !this.registry ||
      signal.aborted ||
      (active && !active.aborted)
    )
      throw new Error("Video examples are unavailable.");
    this.listing.set(frame, signal);
    try {
      const rows = await this.registry.list(signal);
      signal.throwIfAborted();
      check();
      // Only Main keeps the pin for the release shown to this frame.
      this.examples.set(frame, rows);
      return rows.map(({ sha256: _pin, ...example }) => example);
    } catch {
      throw new Error("Video examples are unavailable.");
    } finally {
      if (this.listing.get(frame) === signal) this.listing.delete(frame);
    }
  }

  async removeRecent(id: string, check: () => void) {
    const result = await this.history.remove(id, check);
    if (result.removed) this.historyChanged();
    return result;
  }

  /** A trusted workspace picker or creation can add history without navigating. */
  async rememberWorkspace(workspace: Workspace): Promise<void> {
    const selection = await RecentTarget.read(workspace.root);
    if (
      selection.kind !== "available" ||
      !selection.target.directory ||
      this.protectedRoots.overlaps(selection.target.path)
    )
      return;
    const kind = await this.detect(selection.target);
    if (kind) await this.record(selection.target, kind);
  }

  async select(
    window: BrowserWindow,
    action: "open" | "create" | { example: string; signal: AbortSignal },
    check: () => void,
    kind: "film"
  ): Promise<LocalOpenOutcome<DesktopProjects.Destination>> {
    if (this.selecting) return { kind: "cancelled" };
    this.selecting = true;
    try {
      if (typeof action === "object")
        return await this.createFromExample(
          window,
          action.example,
          action.signal,
          check
        );
      const selected = await this.pick(window, action);
      check();
      return selected
        ? await this.openSelection(
            window,
            { path: selected },
            check,
            kind,
            action
          )
        : { kind: "cancelled" };
    } finally {
      this.selecting = false;
    }
  }

  private async createFromExample(
    window: BrowserWindow,
    id: string,
    signal: AbortSignal,
    check: () => void
  ): Promise<LocalOpenOutcome<DesktopProjects.Destination>> {
    const example = this.examples
      .get(window.webContents.mainFrame)
      ?.find((row) => row.id === id);
    const failed = {
      kind: "unavailable",
      reason: "example-unavailable",
    } as const;
    if (!this.registry || !example) return failed;
    try {
      const selected = await this.pick(window, { example: example.id });
      check();
      if (!selected) return { kind: "cancelled" };
      const leaf = path.basename(selected);
      if (!path.isAbsolute(selected) || !leaf || leaf === "." || leaf === "..")
        return failed;
      const parent = await RecentTarget.select(path.dirname(selected));
      if (parent.kind !== "available" || !parent.target.directory)
        return failed;
      const destination = path.join(parent.target.path, leaf);
      if (this.protectedRoots.overlaps(destination)) return failed;
      check();
      const result = await this.registry.install(
        example,
        destination,
        parent.target.identity,
        signal
      );
      check();
      if (result.kind === "cancelled") return { kind: "cancelled" };
      if (result.kind === "destination-exists")
        return { kind: "invalid", reason: "destination-exists" };
      if (!(await RecentTarget.verify(parent.target)))
        return { kind: "replaced" };

      // Let the existing Film host prepare the declared file or the installed
      // folder. Never search for a different project in a multi-project ZIP.
      const entry = result.entrypoint;
      if (
        entry !== null &&
        (entry.includes("\\") ||
          entry.includes(":") ||
          entry
            .split("/")
            .some((part) => !part || part === "." || part === ".."))
      )
        return failed;
      const filename =
        entry === null ? destination : path.join(destination, entry);
      check();
      return await this.openSelection(
        window,
        { path: filename },
        check,
        "film",
        "installed"
      );
    } catch {
      return signal.aborted ? { kind: "cancelled" } : failed;
    }
  }

  open(
    window: BrowserWindow,
    source: DesktopProjects.Source,
    check: () => void,
    kind?: "film"
  ): Promise<LocalOpenOutcome<DesktopProjects.Destination>> {
    return this.openSelection(window, source, check, kind, "open");
  }

  private async openSelection(
    window: BrowserWindow,
    source: DesktopProjects.Source,
    check: () => void,
    requestedKind: "film" | undefined,
    action: "open" | "create" | "installed"
  ): Promise<LocalOpenOutcome<DesktopProjects.Destination>> {
    const recent =
      "recentId" in source
        ? await this.history.find(source.recentId)
        : undefined;
    const filename = "path" in source ? source.path : recent?.path;
    check();
    if (!filename) return { kind: "missing" };

    const selected = await (recent || action === "installed"
      ? RecentTarget.read(filename)
      : RecentTarget.select(filename));
    check();
    if (selected.kind !== "available") return selected;
    const selection = selected.target;
    const name = RecentTarget.name(selection.path);
    if (this.protectedRoots.overlaps(selection.path))
      return { kind: "unavailable", name };

    if (action === "create") {
      if (!this.film) return { kind: "unavailable", name };
      const failure = await this.film.create(selection);
      check();
      if (failure) return failure;
    }

    const kind = requestedKind ?? (await this.detect(selection));
    if (!kind) return { kind: "invalid", name };
    const film = kind === "film" ? this.film : undefined;
    if (kind === "film" && !film) return { kind: "unavailable", name };
    const prepared = film ? await film.prepare(selection) : selected;
    const current = await RecentTarget.recheck(selection);
    check();
    if (current.kind !== "available") return current;
    if (prepared.kind !== "available") return prepared;
    const target = prepared.target;
    if (this.protectedRoots.overlaps(target.path))
      return { kind: "unavailable", name };

    // A chosen timeline can resolve to its project folder for the viewer.
    // An example installation grants the new folder. Picking just a file
    // still doesn't grant its parent.
    const root = target.directory ? target.path : path.dirname(target.path);
    let workspace: Workspace | undefined;
    try {
      workspace =
        !recent &&
        (selection.directory || (action === "installed" && target.directory))
          ? await this.workspaces.openSelected(root, target.identity)
          : await this.workspaces.reopen(root);
    } catch (error) {
      if (!film)
        console.warn("[grida] Couldn’t open the project workspace.", error);
    }

    const selectedNow = await RecentTarget.recheck(selection);
    const targetNow =
      target === selection ? selectedNow : await RecentTarget.recheck(target);
    check();
    if (selectedNow.kind !== "available") return selectedNow;
    if (targetNow.kind !== "available") return targetNow;
    if (film) {
      const scope = workspace
        ? { workspace }
        : { error: "Chat couldn’t open this project’s workspace." };
      const href = film.open(window, target, scope, () =>
        this.record(target, kind, recent)
      );
      return { kind: "opened", destination: { kind: "film", href } };
    }
    if (!workspace || kind === "film") return { kind: "unavailable", name };
    await this.record(target, kind, recent).catch((error) =>
      console.warn("[grida] Couldn’t record the project.", error)
    );
    const presenting = await RecentTarget.recheck(target);
    check();
    if (presenting.kind !== "available") return presenting;
    return { kind: "opened", destination: { kind, workspace } };
  }

  private async record(
    target: RecentTarget.Target,
    kind: ProjectHistory.Kind,
    recent?: ProjectHistory.Entry
  ) {
    if (!(await RecentTarget.verify(target))) return;
    await this.history.record(target.path, kind, recent);
    this.historyChanged();
  }

  private async detect(
    selection: RecentTarget.Target
  ): Promise<ProjectHistory.Kind | undefined> {
    if (selection.directory) {
      if (selection.path.toLowerCase().endsWith(".canvas")) return "canvas";
      const manifest = await lstat(
        path.join(selection.path, ".canvas.json")
      ).catch(() => undefined);
      if (manifest?.isFile()) return "canvas";
    }
    if (await this.film?.supports(selection)) return "film";
    return selection.directory ? "workspace" : undefined;
  }

  static href(destination: DesktopProjects.Destination): string {
    if (destination.kind === "film") return destination.href;
    const page = destination.kind === "canvas" ? "file" : "workspace";
    return `/desktop/${page}?id=${encodeURIComponent(destination.workspace.id)}`;
  }
}

export namespace DesktopProjects {
  export type Source = { path: string } | { recentId: string };
  export type Destination =
    | { kind: "workspace" | "canvas"; workspace: Workspace }
    | { kind: "film"; href: string };
}
