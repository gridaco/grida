/**
 * GRIDA-SEC-004 / GRIDA-SEC-005 — navigation allowlist predicate.
 *
 * `isAllowedNavigation` is the single predicate behind all three window
 * guards (`will-navigate`, `did-navigate-in-page`, and the GRIDA-SEC-005
 * `will-redirect` hook): same-origin AND `/desktop` or `/desktop/*` only.
 */
import { describe, it, expect, vi } from "vitest";
import type { App, BrowserWindowConstructorOptions } from "electron";
const desktopLaunch = vi.hoisted(() => ({
  nativeChat: "disabled" as "disabled" | "ordinary",
}));
const { fromPartition, bundledSession } = vi.hoisted(() => {
  const bundledSession = {};
  return {
    bundledSession,
    fromPartition: vi.fn<(partition: string) => object>(() => bundledSession),
  };
});

const { browserWindowInstances, loadURL, showErrorBox } = vi.hoisted(() => ({
  browserWindowInstances: [] as Array<{
    options: BrowserWindowConstructorOptions;
    webContents: {
      handlers: Map<string, (...args: unknown[]) => void>;
      on: ReturnType<typeof vi.fn>;
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
    };
    loadURL: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
  }>,
  loadURL: vi.fn<(url: string) => Promise<void>>(async () => undefined),
  showErrorBox: vi.fn<(title: string, message: string) => void>(),
}));
const { buildMenu, popupMenu } = vi.hoisted(() => {
  const popupMenu = vi.fn<(options: Electron.PopupOptions) => void>();
  const buildMenu = vi.fn<
    (items: Electron.MenuItemConstructorOptions[]) => {
      popup: typeof popupMenu;
    }
  >(() => ({ popup: popupMenu }));
  return { buildMenu, popupMenu };
});

vi.mock("electron", () => ({
  BrowserWindow: class {
    webContents = {
      mainFrame: {},
      ipc: { on: vi.fn<() => void>(), handle: vi.fn<() => void>() },
      handlers: new Map<string, (...args: unknown[]) => void>(),
      on: vi.fn<(event: string, handler: (...args: unknown[]) => void) => void>(
        (event, handler) => {
          this.webContents.handlers.set(event, handler);
        }
      ),
      setWindowOpenHandler: vi.fn<(handler: unknown) => void>(),
      isLoadingMainFrame: () => false,
    };
    loadURL = vi.fn<(url: string) => Promise<void>>((url) => loadURL(url));
    center = vi.fn<() => void>();
    close = vi.fn<() => void>();
    show = vi.fn<() => void>();
    isDestroyed = () => false;
    isVisible = () => false;
    once =
      vi.fn<(event: string, handler: (...args: unknown[]) => void) => void>();

    constructor(readonly options: BrowserWindowConstructorOptions) {
      browserWindowInstances.push(this);
    }
  },
  screen: {
    getDisplayMatching: vi.fn<
      (_bounds: unknown) => {
        workArea: { x: number; y: number; width: number; height: number };
      }
    >(() => ({
      workArea: { x: 0, y: 0, width: 1728, height: 1117 },
    })),
  },
  Menu: { buildFromTemplate: buildMenu },
  session: { fromPartition },
  dialog: { showErrorBox },
  shell: { openExternal: vi.fn<(url: string) => Promise<void>>() },
}));
vi.mock("./main/ipc-handlers", () => ({
  attachNavigationEvents: vi.fn<() => void>(),
}));
vi.mock("./main/services-sidecar-client", () => ({
  servicesSidecarClient: {},
}));
vi.mock("./branding", () => ({
  RUNTIME_APP_ICON: { png: "icon.png", ico: "icon.ico" },
}));
vi.mock("./env", () => ({ IS_DEV: false, DESKTOP_LAUNCH: desktopLaunch }));

import {
  create_desktop_window,
  isAllowedNavigation,
  isSafeExternalUrl,
  open_canvas_window,
  open_document_window,
  open_settings_window,
  open_workspace_window,
  set_desktop_window_presentation,
  workspaceWindowPath,
} from "./window";

const BASE = "https://grida.co";

it("gives repeated pop-outs of the same chat distinct launch URLs", () => {
  const target = {
    workspace_id: "workspace",
    session_id: "chat",
    profile_id: "profile",
    chat_window: true,
  };
  const first = new URL(workspaceWindowPath(target), BASE);
  const second = new URL(workspaceWindowPath(target), BASE);
  expect(first.searchParams.get("launch")).toBeTruthy();
  expect(second.searchParams.get("launch")).toBeTruthy();
  expect(first.searchParams.get("launch")).not.toBe(
    second.searchParams.get("launch")
  );
  for (const url of [first, second]) {
    expect(url.searchParams.get("session")).toBe("chat");
    expect(url.hash).toBe("#chat-profile=profile");
  }
});

it("gives the chat pop-out the minimum width of the docked chat pane", () => {
  const app = { getVersion: () => "1.0.0" } as App;
  open_workspace_window({
    app,
    base_url: BASE,
    workspace_id: "workspace",
    chat_window: true,
    defer_navigation: true,
  });
  expect(browserWindowInstances.at(-1)?.options).toMatchObject({
    width: 720,
    height: 720,
    minWidth: 320,
    minHeight: 600,
  });
});

it("selects the dedicated partition for the bundled renderer", () => {
  const baseUrl = "grida-app://desktop";
  const window = create_desktop_window({ base_url: baseUrl });
  expect(window.loadURL).toHaveBeenCalledExactlyOnceWith(
    `${baseUrl}/desktop/welcome`
  );
  expect(fromPartition).toHaveBeenCalledWith("persist:grida-desktop-renderer");
  expect(browserWindowInstances.at(-1)?.options.webPreferences?.session).toBe(
    bundledSession
  );
  expect(isAllowedNavigation(baseUrl, `${baseUrl}/desktop/file`)).toBe(true);
  expect(isAllowedNavigation(baseUrl, `${baseUrl}/assets/index.js`)).toBe(
    false
  );
  expect(isAllowedNavigation(baseUrl, `${BASE}/desktop/welcome`)).toBe(false);
});

it("loads the LLM Providers hash when opening a new Settings window", () => {
  const app = { getVersion: () => "1.0.0" } as App;
  const window = open_settings_window({
    app,
    base_url: BASE,
    section: "models",
  });
  expect(window.loadURL).toHaveBeenCalledExactlyOnceWith(
    `${BASE}/desktop/settings#models`
  );
});

it("keeps a new hosted window hidden until the renderer paints", () => {
  const window = create_desktop_window({
    base_url: BASE,
    urlPath: "/desktop/settings",
  });
  const native = browserWindowInstances.at(-1);
  expect(native?.options.show).toBe(false);
  expect(window.show).not.toHaveBeenCalled();
  expect(native?.once).toHaveBeenCalledWith(
    "ready-to-show",
    expect.any(Function)
  );
  const ready = native?.once.mock.calls[0]?.[1];
  ready?.();
  expect(window.show).toHaveBeenCalledOnce();
});

it("reports an initial load failure instead of leaving a hidden window open", async () => {
  loadURL.mockRejectedValueOnce(new Error("network unavailable"));
  const window = create_desktop_window({ base_url: BASE });
  await vi.waitFor(() => expect(showErrorBox).toHaveBeenCalledOnce());
  expect(window.close).toHaveBeenCalledOnce();
  expect(window.show).not.toHaveBeenCalled();
});

it("offers a separate preload capability for native document chat", () => {
  const app = { getVersion: () => "1.0.0" } as App;
  const common = { app, base_url: BASE, doc_id: "selected", native: true };
  open_document_window(common);
  const fileOnly = browserWindowInstances.at(-1)?.options.webPreferences;
  expect(fileOnly?.additionalArguments).toEqual([
    "--grida-version=1.0.0",
    "--grida-native-document=selected",
  ]);
  open_document_window({ ...common, native_chat: true });
  expect(
    browserWindowInstances.at(-1)?.options.webPreferences?.additionalArguments
  ).toEqual([
    "--grida-version=1.0.0",
    "--grida-native-document=selected",
    "--grida-native-document-chat=selected",
  ]);
});

it("passes the ordinary workspace-only chat scope to a deck window", () => {
  desktopLaunch.nativeChat = "ordinary";
  const app = { getVersion: () => "1.0.0" } as App;
  try {
    open_canvas_window({ app, base_url: BASE, workspace_id: "workspace" });
    expect(
      browserWindowInstances.at(-1)?.options.webPreferences?.additionalArguments
    ).toEqual(["--grida-version=1.0.0", "--grida-native-workspace-chat=1"]);
  } finally {
    desktopLaunch.nativeChat = "disabled";
  }
});

describe("isAllowedNavigation", () => {
  it.each([
    ["/desktop", true],
    ["/desktop/", true],
    ["/desktop/onboarding", true],
    ["/desktop/welcome", true],
    ["/desktop/auth/sign-in?auth_error=x", true],
    ["/desktop/auth/callback?code=abc", true],
    ["/desktopX", false], // prefix must be a path segment
    ["/", false],
    ["/sign-out", false], // would sign the user out of the OS browser
    ["/auth/callback?code=abc", false], // web callback — not the desktop one
    ["/blog/foo", false],
  ])("%s → %s", (path, allowed) => {
    expect(isAllowedNavigation(BASE, `${BASE}${path}`)).toBe(allowed);
  });

  it("rejects cross-origin /desktop paths", () => {
    expect(isAllowedNavigation(BASE, "https://evil.com/desktop/welcome")).toBe(
      false
    );
  });

  it("rejects malformed targets and base URLs", () => {
    expect(isAllowedNavigation(BASE, "not a url")).toBe(false);
    expect(isAllowedNavigation("not a url", `${BASE}/desktop`)).toBe(false);
  });
});

describe("create_desktop_window navigation recovery", () => {
  it("delegates blocked entry-window in-page navigation to its role owner", () => {
    const recover = vi.fn<() => void>();
    const window = create_desktop_window({
      base_url: BASE,
      urlPath: null,
      on_disallowed_in_page_navigation: recover,
    });
    const instance = browserWindowInstances.at(-1);
    const handler = instance?.webContents.handlers.get("did-navigate-in-page");

    handler?.({}, `${BASE}/blog`);

    expect(recover).toHaveBeenCalledOnce();
    expect(window.loadURL).not.toHaveBeenCalled();
  });
});

it("opens the native menu for copyable read-only text in the app frame", () => {
  const window = create_desktop_window({ base_url: BASE, urlPath: null });
  const handler = browserWindowInstances
    .at(-1)!
    .webContents.handlers.get("context-menu")!;
  const params = {
    frame: window.webContents.mainFrame,
    isEditable: false,
    mediaType: "none",
    menuSourceType: "mouse",
    selectionText: "Selected text",
    editFlags: { canCopy: true },
  };

  handler({}, { ...params, selectionText: "" });
  handler({}, { ...params, isEditable: true });
  handler({}, { ...params, mediaType: "image" });
  handler({}, { ...params, frame: {} });
  handler({}, { ...params, editFlags: { canCopy: false } });
  expect(popupMenu).not.toHaveBeenCalled();

  handler({}, params);
  expect(buildMenu).toHaveBeenCalledWith(
    expect.arrayContaining([{ role: "copy" }])
  );
  expect(popupMenu).toHaveBeenCalledExactlyOnceWith({
    window,
    frame: params.frame,
    sourceType: "mouse",
  });
});

describe("set_desktop_window_presentation", () => {
  it("applies entry-role and main geometry only when explicitly requested", () => {
    const window = {
      isDestroyed: vi.fn<() => boolean>(() => false),
      isFullScreen: vi.fn<() => boolean>(() => false),
      isMaximized: vi.fn<() => boolean>(() => false),
      setFullScreen: vi.fn<(value: boolean) => void>(),
      unmaximize: vi.fn<() => void>(),
      getBounds: vi.fn<
        () => { x: number; y: number; width: number; height: number }
      >(() => ({ x: 0, y: 0, width: 1440, height: 960 })),
      setMinimumSize: vi.fn<(width: number, height: number) => void>(),
      setResizable: vi.fn<(resizable: boolean) => void>(),
      setMaximizable: vi.fn<(maximizable: boolean) => void>(),
      setFullScreenable: vi.fn<(fullscreenable: boolean) => void>(),
      setBounds:
        vi.fn<
          (
            bounds: { x: number; y: number; width: number; height: number },
            animate?: boolean
          ) => void
        >(),
    };

    set_desktop_window_presentation(window as never, "compact");
    expect(window.setMinimumSize).toHaveBeenLastCalledWith(560, 600);
    expect(window.setMaximizable).toHaveBeenLastCalledWith(false);
    expect(window.setBounds).toHaveBeenLastCalledWith(
      { x: 504, y: 199, width: 720, height: 720 },
      true
    );

    set_desktop_window_presentation(window as never, "onboarding");
    expect(window.setMinimumSize).toHaveBeenLastCalledWith(560, 600);
    expect(window.setMaximizable).toHaveBeenLastCalledWith(false);
    expect(window.setBounds).toHaveBeenLastCalledWith(
      { x: 504, y: 109, width: 720, height: 900 },
      true
    );

    set_desktop_window_presentation(window as never, "main");
    expect(window.setMinimumSize).toHaveBeenLastCalledWith(900, 384);
    expect(window.setMaximizable).toHaveBeenLastCalledWith(true);
    expect(window.setBounds).toHaveBeenLastCalledWith(
      { x: 144, y: 79, width: 1440, height: 960 },
      true
    );
  });

  it("unmaximizes before compacting", () => {
    const window = {
      isDestroyed: () => false,
      isFullScreen: () => true,
      isMaximized: () => true,
      setFullScreen: vi.fn<(fullscreen: boolean) => void>(),
      unmaximize: vi.fn<() => void>(),
      getBounds: () => ({ x: 0, y: 0, width: 1440, height: 960 }),
      setMinimumSize: vi.fn<(width: number, height: number) => void>(),
      setResizable: vi.fn<(resizable: boolean) => void>(),
      setMaximizable: vi.fn<(maximizable: boolean) => void>(),
      setFullScreenable: vi.fn<(fullscreenable: boolean) => void>(),
      setBounds:
        vi.fn<
          (
            bounds: { x: number; y: number; width: number; height: number },
            animate?: boolean
          ) => void
        >(),
    };

    set_desktop_window_presentation(window as never, "compact");

    expect(window.setFullScreen).toHaveBeenCalledWith(false);
    expect(window.unmaximize).toHaveBeenCalled();
  });
});

describe("isSafeExternalUrl", () => {
  it.each([
    ["https://accounts.google.com/o/oauth2/auth", true],
    ["http://localhost:3000/x", true],
    ["javascript:alert(1)", false],
    ["file:///etc/passwd", false],
    ["grida://auth/callback", false],
    ["//evil.com", false],
  ])("%s → %s", (url, safe) => {
    expect(isSafeExternalUrl(url)).toBe(safe);
  });
});
