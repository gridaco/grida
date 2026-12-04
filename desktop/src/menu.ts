import {
  App,
  Shell,
  BrowserWindow,
  MenuItemConstructorOptions,
  Menu,
  dialog,
  type BaseWindow,
} from "electron";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  open_welcome_window,
  open_settings_window,
  open_workspace_window,
  open_canvas_window,
} from "./window";
import { ipc_sender } from "./main/ipc-sender";
import { BUNDLED_RENDERER_BASE_URL } from "./main/bundled-renderer-origin";
import { bundledRendererSession } from "./main/bundled-renderer";
import { getServicesSidecarInfo } from "./main/services-sidecar-supervisor";
import { servicesSidecarClient } from "./main/services-sidecar-client";
import type { WorkspaceLifecycle } from "./main/workspace-lifecycle";
import { focusWindowByUrl } from "./main/window-focus";
import { openAboutWindow } from "./main/about-window";
import { IPC_CHANNELS, type DesktopSettingsSection } from "./bridge/contract";
import { isVideoWorkspaceUrl } from "./bridge/video-comment";
import { isNativeChatWindowUrl } from "./bridge/native-chat-window";
import { localOpenFailureMessage } from "./bridge/local-open";
import { open_handoff } from "./main/open-handoff";
import { RecentTarget } from "./main/recent-target";

export type DesktopWindowAdmission = {
  can_open: () => boolean;
  native_file_available?: (filePath?: string) => boolean;
  native_workspaces?: () =>
    | Pick<WorkspaceLifecycle, "list" | "openSelected" | "reopen">
    | undefined;
  register: (window: BrowserWindow) => boolean;
  focus_entry: () => void;
};

/**
 * "Preferences…" menu click handler. Macros and a separate window
 * mirror native conventions (macOS Cmd+, opens app prefs in a window
 * distinct from any open doc). Dedup: if a `/desktop/settings` window
 * already exists, focus it instead of spawning a second one.
 */
export function open_or_focus_settings(
  app: App,
  admission?: DesktopWindowAdmission,
  section?: DesktopSettingsSection
) {
  if (admission && !admission.can_open()) {
    admission.focus_entry();
    return;
  }
  const settings = new URL("/desktop/settings", BUNDLED_RENDERER_BASE_URL);
  const existing = BrowserWindow.getAllWindows().find((window) => {
    if (window.isDestroyed()) return false;
    const active = window.webContents.getURL();
    return (
      ipc_sender.isSameOrigin(active, settings.href) &&
      ipc_sender.pathname(active) === settings.pathname
    );
  });
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    if (section) {
      settings.hash = section;
      if (existing.webContents.getURL() !== settings.href)
        return existing.loadURL(settings.href);
    }
    return;
  }
  if (!getServicesSidecarInfo()) return; // pre-ready / between restarts
  const window = open_settings_window({
    app,
    base_url: BUNDLED_RENDERER_BASE_URL,
    ...(section && { section }),
  });
  admission?.register(window);
}

/**
 * "Open…" menu handler. Drives the native open panel from main. The
 * picker accepts **both** a folder (opened as a workspace, or as a
 * `.canvas` deck when it contains `.canvas.json`) and a single supported
 * file (`.svg` / `.grida`, opened in its own document window). The
 * file branch is delegated to `onOpenFile` — the same handler the OS
 * file-open path uses — so document dedup + the dirty-close prompt are
 * shared, not re-implemented here.
 *
 * Each workspace gets at most one Electron BrowserWindow — opening
 * an already-open workspace refocuses the existing window rather
 * than spawning a duplicate. Dedup is by the URL's `?id=` query
 * since the renderer side encodes it there.
 */
/** What the open panel selects. macOS can offer both in one dialog; Windows
 *  and Linux can't — Electron degrades a combined `openFile` + `openDirectory`
 *  panel to a directory selector — so there the File menu splits this into
 *  separate "Open File…" / "Open Folder…" items, each requesting one `kind`. */
type OpenKind = "any" | "file" | "directory";

async function open_picker_and_register(
  app: App,
  kind: OpenKind,
  onOpenFile?: (filePath: string) => void,
  admission?: DesktopWindowAdmission
): Promise<void> {
  if (admission && !admission.can_open()) {
    admission.focus_entry();
    return;
  }
  if (
    !getServicesSidecarInfo() &&
    !(kind !== "directory" && admission?.native_file_available?.()) &&
    !(kind !== "file" && admission?.native_workspaces?.())
  )
    return;
  const focused = BrowserWindow.getFocusedWindow() ?? undefined;
  // The file filter gates selectable files to the types Grida can open (folders
  // stay selectable regardless) so the user can't pick an unopenable file and
  // have it silently dropped. `.canvas` lists here so a packaged build (where
  // it's a macOS package, i.e. a "file") can pick it as a file; unpackaged — and
  // always on Windows/Linux — it's a plain folder, selected in directory mode.
  // `createDirectory` surfaces the macOS "New Folder" button. Electron can't
  // combine file + directory selection on Windows/Linux, so each menu item
  // requests one concrete `kind` there ("any" is only ever used on macOS).
  const properties: NonNullable<Electron.OpenDialogOptions["properties"]> =
    kind === "file"
      ? ["openFile"]
      : kind === "directory"
        ? ["openDirectory", "createDirectory"]
        : ["openFile", "openDirectory", "createDirectory"];
  const options: Electron.OpenDialogOptions = {
    properties,
    filters: [{ name: "Grida", extensions: ["grida", "svg", "canvas"] }],
  };
  const result = focused
    ? await dialog.showOpenDialog(focused, options)
    : await dialog.showOpenDialog(options);
  if (result.canceled || result.filePaths.length === 0) return;
  if (admission && !admission.can_open()) return;
  const picked = result.filePaths[0];

  // A single supported file → the document-window path (handled by the OS
  // file-open handler, so dedup + dirty-close are shared). A `.canvas`
  // package is a directory on disk even when the panel treats it as a file,
  // so `statSync` keeps it on the workspace/deck branch below.
  let isDirectory: boolean;
  try {
    isDirectory = statSync(picked).isDirectory();
  } catch (err) {
    // The selection may disappear between the picker and this classification.
    // Let the document owner resolve and reconcile a remembered file.
    if (
      onOpenFile &&
      (open_handoff.isSupportedFile(picked) ||
        open_handoff.isCanvasBundle(picked))
    ) {
      onOpenFile(picked);
      return;
    }
    console.error("[grida] open: stat failed:", err);
    dialog.showErrorBox(
      "Couldn't open",
      localOpenFailureMessage(
        { kind: "unavailable", name: RecentTarget.name(picked) },
        "folder"
      )
    );
    return;
  }
  if (!isDirectory) {
    if (admission?.native_file_available?.(picked) || getServicesSidecarInfo())
      onOpenFile?.(picked);
    return;
  }

  const owner = admission?.native_workspaces?.();
  if (!owner && !getServicesSidecarInfo()) return;
  let workspace: { id: string; root: string };
  try {
    workspace = owner
      ? await owner.openSelected(picked)
      : await servicesSidecarClient.openWorkspace(picked);
  } catch (err) {
    console.error("[grida] open workspace failed:", err);
    dialog.showErrorBox(
      "Couldn't open folder",
      localOpenFailureMessage(
        { kind: "unavailable", name: RecentTarget.name(picked) },
        "folder"
      )
    );
    return;
  }
  if (admission && !admission.can_open()) {
    admission.focus_entry();
    return;
  }
  route_workspace_window(app, workspace, admission);
  // Record the folder in Recents, matching the OS-open paths (`main.ts` adds
  // both files and directories). The file branch above already does this via
  // `onOpenFile`, so only the directory branch needs it here.
  app.addRecentDocument(picked);
}

/**
 * Focus a workspace window for `workspaceId` if one exists, else
 * spawn a new one. Used by both the menu and the IPC bridge so
 * "open folder" UX is uniform regardless of entry point.
 *
 * Match is by `?id=<workspaceId>` in the window URL — the workspace
 * page encodes it that way and never rewrites it client-side.
 */
function focus_or_open_workspace_window({
  app,
  workspace_id: workspaceId,
  admission,
}: {
  app: App;
  workspace_id: string;
  admission?: DesktopWindowAdmission;
}) {
  if (admission && !admission.can_open()) {
    admission.focus_entry();
    return;
  }
  const needle = `/desktop/workspace?id=${encodeURIComponent(workspaceId)}`;
  if (focusWindowByUrl(needle)) return;
  const window = open_workspace_window({
    app,
    base_url: BUNDLED_RENDERER_BASE_URL,
    workspace_id: workspaceId,
  });
  admission?.register(window);
}

/**
 * Focus a `.canvas` slides window for `workspaceId` if one exists, else spawn
 * one. Mirrors {@link focus_or_open_workspace_window}; match is by the
 * `/desktop/file?id=` URL the shared file window encodes for bundle mode.
 */
function focus_or_open_canvas_window({
  app,
  workspace_id: workspaceId,
  admission,
}: {
  app: App;
  workspace_id: string;
  admission?: DesktopWindowAdmission;
}) {
  if (admission && !admission.can_open()) {
    admission.focus_entry();
    return;
  }
  const needle = `/desktop/file?id=${encodeURIComponent(workspaceId)}`;
  if (focusWindowByUrl(needle)) return;
  const window = open_canvas_window({
    app,
    base_url: BUNDLED_RENDERER_BASE_URL,
    workspace_id: workspaceId,
  });
  admission?.register(window);
}

export { focus_or_open_workspace_window, focus_or_open_canvas_window };

/** How many recent projects to list under File ▸ Open Recent — enough to be
 *  useful without turning the menu into the full ⌃R palette (which stays the
 *  complete, searchable list). */
const MAX_RECENT_MENU_ITEMS = 12;

/**
 * Route a registered workspace to its window: a root containing the bundle
 * marker (`.canvas.json`) opens the `.canvas` board window, anything else the
 * file workbench — with the shared focus-or-open dedup. The ONE main-process
 * copy of this rule, used by the Open… flow and File ▸ Open Recent. Sniffs the
 * RESOLVED root (the agent server may expand the picked path). This process has
 * no `dotcanvas` import by design — keep the marker name in sync with
 * `dotcanvas.MANIFEST_FILENAME`.
 */
function route_workspace_window(
  app: App,
  workspace: { id: string; root: string },
  admission?: DesktopWindowAdmission
) {
  if (admission && !admission.can_open()) {
    admission.focus_entry();
    return;
  }
  if (!admission?.native_workspaces?.() && !getServicesSidecarInfo()) return;
  const isCanvas = existsSync(join(workspace.root, ".canvas.json"));
  if (isCanvas) {
    focus_or_open_canvas_window({
      app,
      workspace_id: workspace.id,
      admission,
    });
  } else {
    focus_or_open_workspace_window({
      app,
      workspace_id: workspace.id,
      admission,
    });
  }
}

async function reopen_recent_workspace(
  app: App,
  workspace: { root: string },
  admission?: DesktopWindowAdmission
) {
  if (admission && !admission.can_open()) {
    admission.focus_entry();
    return;
  }
  const owner = admission?.native_workspaces?.();
  if (!owner && !getServicesSidecarInfo()) return;
  try {
    const reopened = owner
      ? await owner.reopen(workspace.root)
      : await servicesSidecarClient.reopenWorkspace(workspace.root);
    route_workspace_window(app, reopened, admission);
  } catch {
    if (admission && !admission.can_open()) return;
    dialog.showErrorBox(
      "Couldn't reopen project",
      "The registered folder may have moved or changed. Select it again through Open Folder."
    );
  }
}

/**
 * The recent workspaces for File ▸ Open Recent — the SAME source the renderer's
 * ⌃R "Recent projects" palette uses (`workspaces.list()`), so the two stay in
 * lock-step. Empty when the sidecar isn't ready yet or nothing's been opened.
 */
async function list_recent_workspaces(admission?: DesktopWindowAdmission) {
  try {
    const owner = admission?.native_workspaces?.();
    const workspaces = owner
      ? await owner.list()
      : await servicesSidecarClient.listWorkspaces();
    return workspaces.slice(0, MAX_RECENT_MENU_ITEMS);
  } catch {
    // Sidecar not ready / transient — an empty Open Recent (disabled placeholder).
    return [];
  }
}

// Last-built Open Recent signature (ordered workspace ids). `rebuild_application_menu`
// skips re-setting the native menu when the recents are unchanged, so frequent
// triggers (window focus) don't thrash it.
let last_recent_signature: string | null = null;
type DesktopMenuOptions = {
  onOpenFile?: (filePath: string) => void;
  windowAdmission?: DesktopWindowAdmission;
  onCheckForUpdates?: () => void;
};
type MenuRebuildRequest = {
  app: App;
  shell: Shell;
  opts?: DesktopMenuOptions;
};
// Coalesce overlapping triggers without dropping the latest role. A sign-out
// arriving during a slow recents fetch always gets a trailing gated rebuild.
let pending_rebuild: MenuRebuildRequest | null = null;
let rebuild_task: Promise<void> | null = null;

/**
 * Re-fetch recents and rebuild the whole application menu so File ▸ Open Recent
 * reflects the current workspace list. Cheap and idempotent — it no-ops when the
 * recents are unchanged (signature match), so it's safe to call on every window
 * focus. Call once the sidecar is ready and whenever recents may have shifted.
 */
export async function rebuild_application_menu(
  app: App,
  shell: Shell,
  opts?: DesktopMenuOptions
): Promise<void> {
  pending_rebuild = { app, shell, opts };
  rebuild_task ??= drain_menu_rebuilds();
  await rebuild_task;
}

async function drain_menu_rebuilds(): Promise<void> {
  try {
    while (pending_rebuild) {
      const request = pending_rebuild;
      pending_rebuild = null;
      await rebuild_application_menu_locked(
        request.app,
        request.shell,
        request.opts
      );
    }
  } finally {
    rebuild_task = null;
  }
}

async function rebuild_application_menu_locked(
  app: App,
  shell: Shell,
  opts?: DesktopMenuOptions
): Promise<void> {
  const readyAtStart = opts?.windowAdmission?.can_open() ?? true;
  let recents = readyAtStart
    ? await list_recent_workspaces(opts?.windowAdmission)
    : [];
  // Authentication may change during the fetch. Never install prior-account
  // workspace names or enabled commands after admission has closed.
  const ready = opts?.windowAdmission?.can_open() ?? true;
  if (!ready) recents = [];
  const signature = [
    ready ? "ready" : "gated",
    ...recents.map((w) => w.id),
  ].join("\u0000");
  if (signature === last_recent_signature && Menu.getApplicationMenu()) return;
  last_recent_signature = signature;
  const recent: MenuItemConstructorOptions[] = recents.map((w) => ({
    label: w.name || w.root,
    enabled: opts?.windowAdmission?.can_open() ?? true,
    click: () => void reopen_recent_workspace(app, w, opts?.windowAdmission),
  }));
  Menu.setApplicationMenu(create_menu(app, shell, { ...opts, recent }));
}

function is_workspace_window(window: BrowserWindow): boolean {
  try {
    const url = new URL(window.webContents.getURL());
    // GRIDA-SEC-016 — managed website windows never become workbench chrome
    // by browsing an editor-shaped pathname in the isolated browser Session.
    return (
      window.webContents.session === bundledRendererSession() &&
      ipc_sender.isSameOrigin(url.href, BUNDLED_RENDERER_BASE_URL) &&
      url.pathname === "/desktop/workspace" &&
      !isNativeChatWindowUrl(url) &&
      !isVideoWorkspaceUrl(url)
    );
  } catch {
    return false;
  }
}

function close_tab_or_window(baseWindow?: BaseWindow): void {
  const focusedWindow =
    baseWindow instanceof BrowserWindow
      ? baseWindow
      : BrowserWindow.getFocusedWindow();
  if (!focusedWindow || focusedWindow.isDestroyed()) return;
  if (is_workspace_window(focusedWindow)) {
    focusedWindow.webContents.send(
      IPC_CHANNELS.WORKSPACE_COMMAND,
      "workspace.tabs.close-active"
    );
    return;
  }
  focusedWindow.close();
}

function open_start_tab(baseWindow?: BaseWindow): void {
  const window =
    baseWindow instanceof BrowserWindow
      ? baseWindow
      : BrowserWindow.getFocusedWindow();
  if (!window || !is_workspace_window(window)) return;
  window.webContents.focus();
  window.webContents.send(IPC_CHANNELS.WORKSPACE_COMMAND, "workspace.tabs.new");
}

function toggle_workspace_terminal(baseWindow?: BaseWindow): void {
  const focusedWindow =
    baseWindow instanceof BrowserWindow
      ? baseWindow
      : BrowserWindow.getFocusedWindow();
  if (!focusedWindow || !is_workspace_window(focusedWindow)) return;
  focusedWindow.webContents.send(
    IPC_CHANNELS.WORKSPACE_COMMAND,
    "workspace.terminal.toggle"
  );
}

/**
 * Recursively merge `extras` into `base`. Items are matched by `label`;
 * properties on `extras` override `base`. If both sides of a match carry
 * a `submenu` array, the submenus are merged recursively. Items in
 * `extras` with no label match are appended.
 */
export function merge_templates(
  base: MenuItemConstructorOptions[],
  extras: MenuItemConstructorOptions[]
): MenuItemConstructorOptions[] {
  const merged = [...base];
  for (const item of extras) {
    const idx = merged.findIndex((m) => m.label === item.label);
    if (idx === -1) {
      merged.push(item);
      continue;
    }
    const base_item = merged[idx];
    const next: MenuItemConstructorOptions = { ...base_item, ...item };
    if (Array.isArray(base_item.submenu) && Array.isArray(item.submenu)) {
      next.submenu = merge_templates(
        base_item.submenu as MenuItemConstructorOptions[],
        item.submenu as MenuItemConstructorOptions[]
      );
    }
    merged[idx] = next;
  }
  return merged;
}

export function create_default_menu(
  app: App,
  shell: Shell,
  admission?: DesktopWindowAdmission,
  onCheckForUpdates?: () => void
): MenuItemConstructorOptions[] {
  const checkForUpdates: MenuItemConstructorOptions[] = onCheckForUpdates
    ? [{ label: "Check for Updates…", click: onCheckForUpdates }]
    : [];
  const template: MenuItemConstructorOptions[] = [
    {
      label: "File",
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo", accelerator: "CmdOrCtrl+Z" },
        { role: "redo", accelerator: "Shift+CmdOrCtrl+Z" },
        { type: "separator" },
        { role: "cut", accelerator: "CmdOrCtrl+X" },
        { role: "copy", accelerator: "CmdOrCtrl+C" },
        { role: "paste", accelerator: "CmdOrCtrl+V" },
        { role: "pasteAndMatchStyle", accelerator: "Shift+CmdOrCtrl+V" },
        ...(process.platform === "darwin"
          ? [
              {
                role: "pasteAndMatchStyle" as const,
                accelerator: "Command+Option+Shift+V",
                visible: false,
                acceleratorWorksWhenHidden: true,
              },
            ]
          : []),
        { role: "selectAll", accelerator: "CmdOrCtrl+A" },
      ],
    },
    {
      label: "View",
      submenu: [
        {
          label: "Toggle Terminal",
          accelerator: "Ctrl+`",
          click: (_menuItem, baseWindow) =>
            toggle_workspace_terminal(baseWindow),
        },
        { type: "separator" },
        {
          label: "Reload",
          accelerator: "CmdOrCtrl+Shift+Alt+R",
          click: (menuItem, baseWindow) => {
            const focusedWindow =
              baseWindow instanceof BrowserWindow ? baseWindow : undefined;
            if (focusedWindow) focusedWindow.reload();
          },
        },
        {
          label: "Toggle Full Screen",
          accelerator: process.platform === "darwin" ? "Ctrl+Command+F" : "F11",
          click: (menuItem, baseWindow) => {
            const focusedWindow =
              baseWindow instanceof BrowserWindow ? baseWindow : undefined;
            if (focusedWindow)
              focusedWindow.setFullScreen(!focusedWindow.isFullScreen());
          },
        },
      ],
    },
    {
      label: "Window",
      role: "window",
      submenu: [
        { role: "minimize", accelerator: "CmdOrCtrl+M" },
        {
          label: "Close",
          accelerator: "CmdOrCtrl+W",
          click: (_menuItem, baseWindow) => close_tab_or_window(baseWindow),
        },
        { type: "separator" },
        { accelerator: "CmdOrCtrl+Alt+I", role: "toggleDevTools" },
      ],
    },
    {
      label: "Help",
      role: "help",
      submenu: [
        ...(process.platform === "darwin" ? [] : checkForUpdates),
        {
          label: "Slack Community",
          click: () => shell.openExternal("https://grida.co/join-slack"),
        },
        {
          label: "Open an Issue",
          click: () =>
            shell.openExternal("http://github.com/gridaco/grida/issues"),
        },
        {
          label: "Discussions",
          click: () =>
            shell.openExternal("https://github.com/orgs/gridaco/discussions"),
        },
      ],
    },
  ];

  // macOS specific adjustments
  if (process.platform === "darwin") {
    const appName: string = app.name || "Application";
    template.unshift({
      label: appName,
      submenu: [
        { label: "About " + appName, click: () => void openAboutWindow(app) },
        ...checkForUpdates,
        { type: "separator" },
        {
          label: "Settings…",
          accelerator: "Command+,",
          enabled: admission?.can_open() ?? true,
          click: () => open_or_focus_settings(app, admission),
        },
        { type: "separator" },
        { role: "services", label: "Services", submenu: [] },
        { type: "separator" },
        {
          role: "hide",
          label: "Hide " + appName,
          accelerator: "Command+H",
        },
        {
          role: "unhide",
          label: "Show All",
        },
        { type: "separator" },
        {
          role: "quit",
          label: "Quit " + appName,
          accelerator: "Command+Q",
          click: () => app.quit(),
        },
      ],
    });

    // Add "Bring All to Front" to the Window menu
    const windowMenu = template.find((m) => m.role === "window") as
      | MenuItemConstructorOptions
      | undefined;
    if (windowMenu && Array.isArray(windowMenu.submenu)) {
      (windowMenu.submenu as MenuItemConstructorOptions[]).push(
        { type: "separator" },
        { role: "front", label: "Bring All to Front" }
      );
    }
  }

  return template;
}

export default function create_menu(
  app: App,
  shell: Shell,
  opts?: DesktopMenuOptions & {
    /** Pre-fetched File ▸ Open Recent items (built by {@link rebuild_application_menu}).
     *  Omitted on the initial synchronous build (sidecar not up yet) → the menu
     *  shows a disabled "No Recent Projects" placeholder until the first rebuild. */
    recent?: MenuItemConstructorOptions[];
  }
) {
  const default_menu = create_default_menu(
    app,
    shell,
    opts?.windowAdmission,
    opts?.onCheckForUpdates
  );
  // Minimal File menu. An extension-keyed registry (one entry per
  // openable file type) is the next iteration when modules other than
  // `.svg` / `.grida` land.
  const desktop_menus: MenuItemConstructorOptions[] = [
    {
      label: "File",
      submenu: [
        {
          label: "New Tab",
          accelerator: "CmdOrCtrl+T",
          enabled: opts?.windowAdmission?.can_open() ?? true,
          click: (_item, window) => open_start_tab(window),
        },
        {
          label: "New Window",
          accelerator: "CmdOrCtrl+Shift+N",
          enabled: opts?.windowAdmission?.can_open() ?? true,
          click: () => {
            if (opts?.windowAdmission && !opts.windowAdmission.can_open()) {
              opts.windowAdmission.focus_entry();
              return;
            }
            const servicesSidecar = getServicesSidecarInfo();
            // Pre-ready or between supervisor restarts → no-op rather
            // than open a window that can't reach the services sidecar.
            if (!servicesSidecar) return;
            const window = open_welcome_window({
              app,
              base_url: BUNDLED_RENDERER_BASE_URL,
            });
            opts?.windowAdmission?.register(window);
          },
        },
        // macOS offers files + folders in one panel; Windows/Linux can't, so
        // they get two items (a combined panel would silently become folder-only
        // there, making `.svg`/`.grida` files unopenable from the menu).
        ...(process.platform === "darwin"
          ? [
              {
                label: "Open…",
                accelerator: "CmdOrCtrl+O",
                enabled: opts?.windowAdmission?.can_open() ?? true,
                click: () => {
                  void open_picker_and_register(
                    app,
                    "any",
                    opts?.onOpenFile,
                    opts?.windowAdmission
                  );
                },
              },
            ]
          : [
              {
                label: "Open File…",
                accelerator: "CmdOrCtrl+O",
                enabled: opts?.windowAdmission?.can_open() ?? true,
                click: () => {
                  void open_picker_and_register(
                    app,
                    "file",
                    opts?.onOpenFile,
                    opts?.windowAdmission
                  );
                },
              },
              {
                label: "Open Folder…",
                accelerator: "CmdOrCtrl+Shift+O",
                enabled: opts?.windowAdmission?.can_open() ?? true,
                click: () => {
                  void open_picker_and_register(
                    app,
                    "directory",
                    opts?.onOpenFile,
                    opts?.windowAdmission
                  );
                },
              },
            ]),
        // Recent projects — the same list the renderer's ⌃R palette shows,
        // kept fresh by `rebuild_application_menu`. Disabled placeholder until
        // the sidecar is up and the first rebuild runs.
        {
          label: "Open Recent",
          submenu:
            opts?.recent && opts.recent.length > 0
              ? opts.recent
              : [{ label: "No Recent Projects", enabled: false }],
        },
        // Cross-platform shortcut to Settings. macOS gets the same
        // entry under the app menu (above) per platform convention,
        // but Cmd/Ctrl+, is the universal expectation — keep it here
        // too so Win/Linux users discover it without leaving File.
        ...(process.platform === "darwin"
          ? []
          : [
              { type: "separator" as const },
              {
                label: "Settings…",
                accelerator: "Ctrl+,",
                enabled: opts?.windowAdmission?.can_open() ?? true,
                click: () => open_or_focus_settings(app, opts?.windowAdmission),
              },
            ]),
      ],
    },
  ];

  return Menu.buildFromTemplate(merge_templates(default_menu, desktop_menus));
}
