// GRIDA-SEC-004 / GRIDA-SEC-005 — fixed Settings action admission.
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from "electron";
import { EventEmitter } from "node:events";
import type {
  ChatGptSubscriptionChange,
  DesktopChatImageGenerationPreference,
  DesktopChatImageGenerationSettings,
} from "@grida/desktop-bridge";
import type { DesktopPersonalization } from "./desktop-personalization";
import type { DesktopUpdates } from "./desktop-updates";
import type { NativeAgentHooks } from "./native-agent-hooks";
import { beforeEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS, type DesktopSettingsSection } from "../bridge/contract";
import { VIDEO_PROJECTS_PATH } from "../bridge/video-comment";
import type { DesktopIpcRole } from "./ipc-admission";
import { VideoProjectCovers } from "./video-project-covers";

const fixture = vi.hoisted(() => ({
  handlers: new Map<
    string,
    (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  >(),
  window: {},
  windows: [] as unknown[],
  confirm:
    vi.fn<
      (window: unknown, options: unknown) => Promise<{ response: number }>
    >(),
  openPath: vi.fn<(file: string) => Promise<string>>(),
  findWorkspace:
    vi.fn<
      typeof import("./services-sidecar-client").servicesSidecarClient.findWorkspace
    >(),
  endpoints: {
    set: vi.fn<(input: unknown, check: () => void) => Promise<void>>(),
    remove: vi.fn<(id: string, check: () => void) => Promise<void>>(),
    probe: vi.fn<(url: string, check: () => void) => Promise<unknown>>(),
    authorization: vi.fn<(id: string, url: string) => Promise<boolean>>(),
    updateModels: vi.fn<(input: unknown, check: () => void) => Promise<void>>(),
  },
}));

vi.mock("electron", () => ({
  BrowserWindow: {
    fromWebContents: (sender: WebContents) =>
      fixture.windows.find(
        (window) => (window as BrowserWindow).webContents === sender
      ) ?? fixture.window,
    getAllWindows: () => fixture.windows,
  },
  dialog: { showMessageBox: fixture.confirm },
  shell: { openPath: fixture.openPath },
  ipcMain: {
    on: vi.fn<() => void>(),
    handle: (
      channel: string,
      handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
    ) => fixture.handlers.set(channel, handler),
  },
}));
vi.mock("../window", () => ({ isSafeExternalUrl: vi.fn<() => boolean>() }));
vi.mock("./services-sidecar-client", () => ({
  servicesSidecarClient: { findWorkspace: fixture.findWorkspace },
}));
vi.mock("./services-sidecar-supervisor", () => ({
  nativeAgentGatewayApiKeySettings:
    vi.fn<
      typeof import("./services-sidecar-supervisor").nativeAgentGatewayApiKeySettings
    >(),
  agentProviderEndpointSettings: () => fixture.endpoints,
}));
vi.mock("./agent-provider-endpoint-mutation", () => ({
  AgentProviderEndpointMutation: { Coordinator: class {} },
}));
vi.mock("./host-apps", () => ({}));
vi.mock("./terminal-host", () => ({}));
vi.mock("./workspace-watcher-host", () => ({}));
vi.mock("./workspace-files", () => ({}));
vi.mock("./chatgpt-oauth", () => ({ unavailableChatGptOAuth: {} }));
vi.mock("./media-host", () => ({ DesktopMediaHost: class {} }));
vi.mock("./native-chat-ipc", () => ({ NativeChatIpc: class {} }));
vi.mock("./native-external-run-ipc", () => ({
  NativeExternalRunIpc: class {},
}));
vi.mock("./agent-notifications", () => ({}));

import { attachNavigationEvents, registerIpcHandlers } from "./ipc-handlers";

beforeEach(() => {
  fixture.handlers.clear();
  fixture.windows = [];
  fixture.confirm.mockReset().mockResolvedValue({ response: 0 });
  fixture.openPath.mockReset().mockResolvedValue("");
  fixture.findWorkspace.mockReset().mockResolvedValue(null);
  fixture.endpoints.set.mockReset().mockResolvedValue();
  fixture.endpoints.remove.mockReset().mockResolvedValue();
  fixture.endpoints.probe
    .mockReset()
    .mockResolvedValue({ source: "ollama", models: [] });
  fixture.endpoints.authorization.mockReset().mockResolvedValue(true);
  fixture.endpoints.updateModels.mockReset().mockResolvedValue();
});

function endpointsFixture() {
  const f = setup();
  f.mainFrame.url = "grida-app://desktop/desktop/settings";
  const navigation = new EventEmitter();
  Object.assign(f.event.sender, {
    on: navigation.on.bind(navigation),
    once: navigation.once.bind(navigation),
    off: navigation.off.bind(navigation),
  });
  return { ...f, navigation };
}

it("routes explicit endpoint Save and non-minting discovery operations through Main without a native dialog", async () => {
  const f = endpointsFixture();
  const config = {
    id: "ollama",
    base_url: "http://localhost:11434/v1",
    models: [],
  };
  await f.hook(IPC_CHANNELS.PROVIDER_ENDPOINT_SET, config);
  expect(fixture.endpoints.set).toHaveBeenCalledExactlyOnceWith(
    config,
    expect.any(Function)
  );
  expect(
    await f.hook(
      IPC_CHANNELS.PROVIDER_ENDPOINT_AUTHORIZATION,
      config.id,
      config.base_url
    )
  ).toBe(true);
  await f.hook(IPC_CHANNELS.PROVIDER_ENDPOINT_PROBE, config.base_url);
  await f.hook(IPC_CHANNELS.PROVIDER_ENDPOINT_UPDATE_MODELS, config);
  await f.hook(IPC_CHANNELS.PROVIDER_ENDPOINT_DELETE, config.id);
  expect(fixture.endpoints.authorization).toHaveBeenCalledExactlyOnceWith(
    config.id,
    config.base_url
  );
  expect(fixture.endpoints.probe).toHaveBeenCalledExactlyOnceWith(
    config.base_url,
    expect.any(Function)
  );
  expect(fixture.endpoints.updateModels).toHaveBeenCalledExactlyOnceWith(
    config,
    expect.any(Function)
  );
  expect(fixture.endpoints.remove).toHaveBeenCalledExactlyOnceWith(
    config.id,
    expect.any(Function)
  );
  expect(fixture.confirm).not.toHaveBeenCalled();
});

it("denies endpoint authority outside the exact Settings main frame", async () => {
  const f = endpointsFixture();
  const config = {
    id: "ollama",
    base_url: "http://localhost:11434/v1",
    models: [],
  };
  f.mainFrame.url = "grida-app://desktop/desktop/workspace?id=work";
  expect(() => f.hook(IPC_CHANNELS.PROVIDER_ENDPOINT_SET, config)).toThrow(
    "denied"
  );
  f.mainFrame.url = "grida-app://desktop/desktop/settings";
  f.event.senderFrame = { url: f.mainFrame.url };
  expect(() => f.hook(IPC_CHANNELS.PROVIDER_ENDPOINT_SET, config)).toThrow(
    "denied"
  );
  f.event.senderFrame = f.mainFrame;
  f.role(null);
  expect(() => f.hook(IPC_CHANNELS.PROVIDER_ENDPOINT_SET, config)).toThrow(
    "denied"
  );
  expect(fixture.endpoints.set).not.toHaveBeenCalled();
});

it("revokes an endpoint Save request after navigation or role loss during native work", async () => {
  for (const navigate of [true, false]) {
    const f = endpointsFixture();
    fixture.endpoints.set.mockImplementationOnce(async (_input, check) => {
      if (navigate)
        f.navigation.emit("did-start-navigation", { isMainFrame: true });
      else f.role(null);
      check();
    });
    await expect(
      f.hook(IPC_CHANNELS.PROVIDER_ENDPOINT_SET, {
        id: "ollama",
        base_url: "http://localhost:11434/v1",
        models: [],
      })
    ).rejects.toThrow("denied");
  }
  expect(fixture.confirm).not.toHaveBeenCalled();
});

it("reads only the workspace named by the admitted route", async () => {
  const f = setup();
  const channel = IPC_CHANNELS.WORKSPACE_CURRENT;
  const workspace = {
    id: "0123456789abcdef",
    name: "Project",
    root: "/fixture/project",
    opened_at: 0,
    pinned: false,
  };
  const route = "grida-app://desktop/desktop/workspace";
  f.mainFrame.url = `${route}?id=${workspace.id}&chat-window=1&launch=1#draft=x`;
  fixture.findWorkspace.mockResolvedValueOnce(workspace);
  await expect(f.hook(channel, "fedcba9876543210")).resolves.toBe(workspace);
  expect(fixture.findWorkspace).toHaveBeenCalledExactlyOnceWith(workspace.id);
  fixture.findWorkspace.mockClear();

  for (const suffix of [
    "",
    "?id=invalid",
    `?id=${workspace.id}&id=${workspace.id}`,
    `?id=${workspace.id}&video=1`,
  ]) {
    f.mainFrame.url = route + suffix;
    expect(f.hook(channel)).toBeNull();
  }
  f.mainFrame.url = `${route}?id=${workspace.id}`;
  f.event.senderFrame = { url: f.mainFrame.url };
  expect(() => f.hook(channel)).toThrow("denied");
  f.event.senderFrame = f.mainFrame;
  f.role("sign-in");
  expect(() => f.hook(channel)).toThrow("denied");
  expect(fixture.findWorkspace).not.toHaveBeenCalled();
});

it("revokes an in-flight workspace lookup on navigation", async () => {
  const f = setup();
  const id = "0123456789abcdef";
  f.mainFrame.url = `grida-app://desktop/desktop/workspace?id=${id}`;
  fixture.findWorkspace.mockImplementationOnce(async () => {
    f.event.sender.emit("did-start-navigation", { isMainFrame: true });
    return {
      id,
      name: "Project",
      root: "/fixture/project",
      opened_at: 0,
      pinned: false,
    };
  });
  await expect(f.hook(IPC_CHANNELS.WORKSPACE_CURRENT)).rejects.toThrow(
    "workspace_lookup_unavailable"
  );
});

function setup(
  hooks?: NativeAgentHooks,
  preferences?: DesktopPersonalization,
  voice?: Parameters<typeof registerIpcHandlers>[0]["voice"],
  videoProjects?: Parameters<typeof registerIpcHandlers>[0]["video_projects"],
  projects?: NonNullable<Parameters<typeof registerIpcHandlers>[0]["projects"]>,
  chatImageGeneration?: Parameters<
    typeof registerIpcHandlers
  >[0]["chat_image_generation"],
  chatgptOAuth?: Parameters<
    typeof registerIpcHandlers
  >[0]["native_chatgpt_oauth"]
) {
  let role: DesktopIpcRole | null = "main";
  const open = vi.fn<(section?: DesktopSettingsSection) => void>();
  const openTools = vi.fn<() => void>();
  const updates = {
    status: { kind: "downloading" } as const,
    onChange: vi.fn<DesktopUpdates["onChange"]>(),
    openFromHome: vi.fn<DesktopUpdates["openFromHome"]>(),
  };
  registerIpcHandlers({
    chat_navigation: null,
    updates,
    profile: {
      mediaRoot: "/fixture/media",
      nativeChat: "ordinary",
      resourcesPath: "/fixture/resources",
    },
    resolve_ipc_role: (window) =>
      role === "voice-composer" && window !== fixture.window
        ? "voice-settings"
        : role,
    open_settings: open,
    open_tools: openTools,
    global_hooks: hooks,
    personalization: preferences,
    chat_image_generation: chatImageGeneration,
    native_chatgpt_oauth: chatgptOAuth,
    voice,
    video_projects: videoProjects,
    projects,
  });
  const mainFrame = {
    url: "grida-app://desktop/desktop/workspace?id=project",
  };
  const event = {
    sender: Object.assign(new EventEmitter(), {
      mainFrame,
      isDestroyed: (): boolean => false,
    }),
    senderFrame: mainFrame as typeof mainFrame | null,
  };
  Object.assign(fixture.window, { webContents: event.sender });
  const invoke = (...args: unknown[]) =>
    fixture.handlers.get(IPC_CHANNELS.WINDOW_OPEN_SETTINGS)!(
      event as unknown as IpcMainInvokeEvent,
      ...args
    );
  return {
    event,
    mainFrame,
    hook: (channel: string, ...args: unknown[]) =>
      fixture.handlers.get(channel)!(
        event as unknown as IpcMainInvokeEvent,
        ...args
      ),
    open,
    openTools,
    updates,
    invoke,
    role: (value: DesktopIpcRole | null) => {
      role = value;
    },
  };
}

it("lists cover availability and loads a cover from the Videos route", async () => {
  const recentId = "a".repeat(64);
  const covers = new VideoProjectCovers(
    "/fixture/nothing-host",
    async () => "/fixture/recent-video"
  );
  const hasCover = vi.spyOn(covers, "hasCover").mockResolvedValue(true);
  const load = vi.spyOn(covers, "load").mockResolvedValue(null);
  const f = setup(
    undefined,
    undefined,
    undefined,
    { admits: () => true, covers },
    {
      list: async () => [
        {
          id: recentId,
          name: "Film",
          path: "/fixture/recent-video",
          kind: "film",
          pinned: false,
          opened_at: 0,
        },
        {
          id: "b".repeat(64),
          name: "Workspace",
          path: "/fixture/workspace",
          kind: "workspace",
          pinned: false,
          opened_at: 0,
        },
      ],
      open: async () => ({ kind: "cancelled" }),
      listExamples: async () => [],
      select: async () => ({ kind: "cancelled" }),
      removeRecent: async () => ({ removed: false }),
      rememberWorkspace: async () => {},
    }
  );
  f.mainFrame.url = `grida-app://desktop${VIDEO_PROJECTS_PATH}`;

  await expect(f.hook(IPC_CHANNELS.VIDEO_PROJECTS, "list")).resolves.toEqual([
    {
      id: recentId,
      name: "Film",
      path: "/fixture/recent-video",
      hasCover: true,
    },
  ]);
  expect(hasCover).toHaveBeenCalledExactlyOnceWith(recentId);

  await expect(
    f.hook(IPC_CHANNELS.VIDEO_PROJECTS, "load-cover", recentId)
  ).resolves.toBeNull();
  expect(load).toHaveBeenCalledExactlyOnceWith(
    f.event.sender,
    recentId,
    expect.any(AbortSignal),
    expect.any(Function)
  );
});

it("only accepts a Videos example ID and revokes its install on navigation", async () => {
  type Projects = NonNullable<
    Parameters<typeof registerIpcHandlers>[0]["projects"]
  >;
  const listExamples = vi
    .fn<Projects["listExamples"]>()
    .mockResolvedValue([{ id: "some-example", name: "Sample" }]);
  const select = vi.fn<Projects["select"]>().mockResolvedValue({
    kind: "opened",
    destination: {
      kind: "film",
      href: "/desktop/workspace?video=1&project=example",
    },
  });
  const f = setup(
    undefined,
    undefined,
    undefined,
    {
      admits: (window) => window === fixture.window,
      covers: new VideoProjectCovers(
        "/fixture/nothing-host",
        async () => undefined
      ),
    },
    {
      listExamples,
      select,
      list: async () => [],
      open: async () => ({ kind: "cancelled" }),
      removeRecent: async () => ({ removed: false }),
      rememberWorkspace: async () => {},
    }
  );
  const request = (...args: unknown[]) =>
    f.hook(IPC_CHANNELS.VIDEO_PROJECTS, ...args);
  expect(() => request("list-examples")).toThrow("denied");
  expect(() => request("create-example", "some-example")).toThrow("denied");
  f.mainFrame.url = "grida-app://desktop/desktop/welcome";
  await expect(request("list-examples")).rejects.toThrow(
    "outside the Videos tab"
  );
  f.mainFrame.url = `grida-app://desktop${VIDEO_PROJECTS_PATH}`;
  for (const args of [
    ["list-examples", "https://untrusted.example"],
    ["create-example", "../some-example"],
    ["create-example", "some-example", "/arbitrary"],
    ["create-example", { id: "some-example" }],
  ])
    await expect(request(...args)).rejects.toThrow(
      "Invalid video project request"
    );
  expect(listExamples).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  await expect(request("list-examples")).resolves.toEqual([
    { id: "some-example", name: "Sample" },
  ]);
  await expect(request("create-example", "some-example")).resolves.toEqual({
    kind: "opened",
    destination: "/desktop/workspace?video=1&project=example",
  });
  expect(select).toHaveBeenCalledWith(
    fixture.window,
    { example: "some-example", signal: expect.any(AbortSignal) },
    expect.any(Function),
    "film"
  );
  select.mockImplementationOnce(async (_window, action) => {
    f.event.sender.emit("did-start-navigation", { isMainFrame: true });
    expect(typeof action === "object" && action.signal.aborted).toBe(true);
    return {
      kind: "opened",
      destination: { kind: "film", href: "/unreachable" },
    };
  });
  await expect(request("create-example", "some-example")).resolves.toEqual({
    kind: "cancelled",
  });
});

it("returns local open outcomes and drops a late Video open after navigation", async () => {
  const recentId = "a".repeat(64);
  const open =
    vi.fn<
      NonNullable<Parameters<typeof registerIpcHandlers>[0]["projects"]>["open"]
    >();
  const removeRecent = vi.fn<(id: string) => Promise<{ removed: boolean }>>(
    async () => ({ removed: true })
  );
  const covers = new VideoProjectCovers(
    "/fixture/nothing-host",
    async () => undefined
  );
  const f = setup(
    undefined,
    undefined,
    undefined,
    { admits: (window) => window === fixture.window, covers },
    {
      list: async () => [
        {
          id: recentId,
          name: "Film",
          path: "/fixture/recent-video",
          kind: "film",
          pinned: false,
          opened_at: 0,
        },
      ],
      open,
      listExamples: async () => [],
      select: async () => ({ kind: "cancelled" }),
      removeRecent,
      rememberWorkspace: async () => {},
    }
  );
  f.mainFrame.url = `grida-app://desktop${VIDEO_PROJECTS_PATH}`;
  open.mockResolvedValueOnce({
    kind: "missing",
    name: "Film",
  });
  await expect(
    f.hook(IPC_CHANNELS.VIDEO_PROJECTS, "open-recent", recentId)
  ).resolves.toEqual({ kind: "missing", name: "Film" });
  expect(open).toHaveBeenCalledWith(
    fixture.window,
    { recentId },
    expect.any(Function),
    "film"
  );
  await expect(
    f.hook(IPC_CHANNELS.VIDEO_PROJECTS, "remove-recent", recentId)
  ).resolves.toEqual({ removed: true });
  expect(removeRecent).toHaveBeenCalledWith(recentId, expect.any(Function));

  open.mockImplementationOnce(async () => {
    f.event.sender.emit("did-start-navigation", { isMainFrame: true });
    return {
      kind: "opened",
      destination: { kind: "film", href: "/unreachable" },
    };
  });
  await expect(
    f.hook(IPC_CHANNELS.VIDEO_PROJECTS, "open-recent", recentId)
  ).resolves.toEqual({ kind: "cancelled" });
});

it("opens a Home recent by id and preserves the editor presentation mode", async () => {
  const recentId = "a".repeat(64);
  const open = vi
    .fn<
      NonNullable<Parameters<typeof registerIpcHandlers>[0]["projects"]>["open"]
    >()
    .mockResolvedValue({
      kind: "opened",
      destination: {
        kind: "film",
        href: "/desktop/workspace?video=1&project=fixture",
      },
    });
  const f = setup(undefined, undefined, undefined, undefined, {
    list: async () => [],
    listExamples: async () => [],
    open,
    select: async () => ({ kind: "cancelled" }),
    removeRecent: async () => ({ removed: false }),
    rememberWorkspace: async () => {},
  });
  f.mainFrame.url = "grida-app://desktop/desktop/welcome";
  expect(() =>
    f.hook(IPC_CHANNELS.PROJECTS, "open-recent", "/arbitrary")
  ).toThrow("Invalid project request");
  expect(open).not.toHaveBeenCalled();
  await expect(
    f.hook(IPC_CHANNELS.PROJECTS, "open-recent", recentId)
  ).resolves.toEqual({
    kind: "opened",
    href: "/desktop/workspace?video=1&project=fixture",
    requiresFullLoad: true,
  });
  expect(open).toHaveBeenCalledExactlyOnceWith(
    fixture.window,
    { recentId },
    expect.any(Function)
  );
});

it("limits detached composer settings requests to Voice", () => {
  const f = setup();
  f.role("voice-composer");
  expect(() => f.invoke()).toThrow("denied");
  expect(() => f.invoke("models")).toThrow("denied");
  expect(f.open).not.toHaveBeenCalled();
});

it.each(["main", "voice-composer"] as const)(
  "keeps Voice writes in Settings and aborts the %s upload when paused",
  checkVoice
);

async function checkVoice(role: "main" | "voice-composer") {
  const state = {
    provider: "openrouter" as const,
    useApiKey: true,
    microphoneId: "default",
    language: "auto",
    dictionary: [],
  };
  const paused = { ...state, useApiKey: false };
  const owner: NonNullable<Parameters<typeof registerIpcHandlers>[0]["voice"]> =
    {
      getSettings: () => state,
      updateSettings: async (patch, check) => {
        check?.();
        expect(patch).toEqual({ useApiKey: false });
        return paused;
      },
      saveKey: vi.fn<
        (
          provider: unknown,
          key: unknown,
          check?: () => void
        ) => Promise<typeof state>
      >(async (_provider, _key, check) => {
        check?.();
        return state;
      }),
      removeKey: async (check) => {
        check?.();
        return { ...state, provider: null };
      },
      transcribe: async (_request, signal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
        return { ok: false, error: "cancelled" } as const;
      },
    };
  const f = setup(undefined, undefined, owner);
  f.role(role);
  const navigation = new EventEmitter();
  Object.assign(f.event.sender, {
    on: navigation.on.bind(navigation),
    once: navigation.once.bind(navigation),
    off: navigation.off.bind(navigation),
  });
  const request = {
    id: "voice-1",
    audio: new ArrayBuffer(8),
    mimeType: "audio/webm",
  };
  expect(() =>
    f.hook(IPC_CHANNELS.VOICE_SETTINGS_UPDATE, { useApiKey: false })
  ).toThrow("denied");
  expect(() =>
    f.hook(IPC_CHANNELS.VOICE_KEY_SAVE, "openrouter", "sample")
  ).toThrow("denied");
  expect(() => f.hook(IPC_CHANNELS.VOICE_KEY_REMOVE)).toThrow("denied");
  expect(f.invoke("voice")).toBeUndefined();
  expect(f.open).toHaveBeenCalledWith("voice");
  expect(f.hook(IPC_CHANNELS.VOICE_SETTINGS_GET)).toEqual(state);

  const upload = f.hook(IPC_CHANNELS.VOICE_TRANSCRIBE, request);
  await expect(f.hook(IPC_CHANNELS.VOICE_TRANSCRIBE, request)).resolves.toEqual(
    {
      ok: false,
      error: "unavailable",
    }
  );
  f.hook(IPC_CHANNELS.VOICE_CANCEL, "different-id");
  f.hook(IPC_CHANNELS.VOICE_CANCEL, request.id);
  await expect(upload).resolves.toEqual({ ok: false, error: "cancelled" });

  const pendingUpload = f.hook(IPC_CHANNELS.VOICE_TRANSCRIBE, request);
  const settingsFrame = {
    url: "grida-app://desktop/desktop/settings#voice",
  };
  const settingsSender = Object.assign(new EventEmitter(), {
    mainFrame: settingsFrame,
    isDestroyed: () => false,
  });
  const send = vi.fn<(channel: string, state: unknown) => void>();
  Object.assign(f.event.sender, { send });
  fixture.windows = [
    Object.assign(fixture.window, { isDestroyed: () => false }),
    { webContents: settingsSender, isDestroyed: () => false },
  ];
  await expect(
    fixture.handlers.get(IPC_CHANNELS.VOICE_SETTINGS_UPDATE)!(
      {
        sender: settingsSender,
        senderFrame: settingsFrame,
      } as unknown as IpcMainInvokeEvent,
      { useApiKey: false }
    )
  ).resolves.toEqual(paused);
  await expect(pendingUpload).resolves.toEqual({
    ok: false,
    error: "cancelled",
  });
  expect(send).toHaveBeenCalledExactlyOnceWith(
    IPC_CHANNELS.VOICE_SETTINGS_CHANGED,
    paused
  );

  if (role === "voice-composer") f.role("voice-settings");
  f.mainFrame.url = "grida-app://desktop/desktop/settings#voice";
  expect(() => f.hook(IPC_CHANNELS.VOICE_TRANSCRIBE, request)).toThrow(
    "denied"
  );
  await expect(
    f.hook(IPC_CHANNELS.VOICE_KEY_SAVE, "openrouter", "sample")
  ).resolves.toEqual(state);
  expect(owner.saveKey).toHaveBeenCalledExactlyOnceWith(
    "openrouter",
    "sample",
    expect.any(Function)
  );
  await expect(f.hook(IPC_CHANNELS.VOICE_KEY_REMOVE)).resolves.toEqual({
    ...state,
    provider: null,
  });
  f.role("onboarding");
  expect(() => f.hook(IPC_CHANNELS.VOICE_SETTINGS_GET)).toThrow("denied");
}

it("restricts prediction writes to the live Settings frame and broadcasts only to admitted chat surfaces", async () => {
  const state = { enabled: false, revision: 0 };
  let broadcast!: (next: typeof state) => void;
  const owner = {
    onPersonalizationChange:
      vi.fn<DesktopPersonalization["onPersonalizationChange"]>(),
    get: vi.fn<DesktopPersonalization["get"]>(async () => state),
    set: vi.fn<(enabled: boolean, check: () => void) => Promise<typeof state>>(
      async (_enabled, check) => {
        check();
        return state;
      }
    ),
    onChange: vi.fn<DesktopPersonalization["onChange"]>((listener) => {
      broadcast = listener;
      return () => {};
    }),
  };
  const f = setup(undefined, owner as unknown as DesktopPersonalization);
  const navigation = new EventEmitter();
  Object.assign(f.event.sender, {
    on: navigation.on.bind(navigation),
    once: navigation.once.bind(navigation),
    off: navigation.off.bind(navigation),
  });
  for (const page of ["workspace", "file"]) {
    f.mainFrame.url = "grida-app://desktop/desktop/" + page;
    expect(await f.hook(IPC_CHANNELS.COMPOSER_PREDICTIONS_GET)).toEqual(state);
    expect(() => f.hook(IPC_CHANNELS.COMPOSER_PREDICTIONS_SET, true)).toThrow(
      "denied"
    );
  }
  f.mainFrame.url = "grida-app://desktop/desktop/settings";
  expect(await f.hook(IPC_CHANNELS.COMPOSER_PREDICTIONS_GET)).toEqual(state);
  expect(await f.hook(IPC_CHANNELS.COMPOSER_PREDICTIONS_SET, true)).toEqual(
    state
  );
  expect(() => f.hook(IPC_CHANNELS.COMPOSER_PREDICTIONS_SET, "true")).toThrow(
    "composer_predictions_preference_invalid"
  );
  owner.set.mockImplementationOnce(async (_enabled, check) => {
    navigation.emit("did-start-navigation", { isMainFrame: true });
    check();
    return state;
  });
  await expect(
    f.hook(IPC_CHANNELS.COMPOSER_PREDICTIONS_SET, true)
  ).rejects.toThrow("denied");
  f.event.senderFrame = null;
  expect(() => f.hook(IPC_CHANNELS.COMPOSER_PREDICTIONS_SET, true)).toThrow(
    "denied"
  );

  const windows = [
    "grida-app://desktop/desktop/workspace",
    "grida-app://desktop/desktop/file",
    "grida-app://desktop/desktop/settings",
    "grida-app://desktop/desktop/tools",
    "https://other.invalid/desktop/settings",
  ].map((url) => ({
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      mainFrame: { url },
      send: vi.fn<() => void>(),
    },
  }));
  fixture.windows = windows;
  windows[0].webContents.send.mockImplementationOnce(() => {
    throw new Error("Object has been destroyed");
  });
  broadcast(state);
  expect(windows.map((w) => w.webContents.send.mock.calls.length)).toEqual([
    1, 1, 1, 0, 0,
  ]);
  f.role(null);
  broadcast(state);
  expect(windows.map((w) => w.webContents.send.mock.calls.length)).toEqual([
    1, 1, 1, 0, 0,
  ]);
});

it("sends ChatGPT phase changes only to admitted Desktop frames and forwards only the phase and revision", () => {
  type OAuth = NonNullable<
    Parameters<typeof registerIpcHandlers>[0]["native_chatgpt_oauth"]
  >;
  let notify!: (state: ChatGptSubscriptionChange) => void;
  const state = { phase: "checking", revision: 4 } as const;
  const untrustedExtra = { ...state, ignored: true };
  const f = setup(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      connect: vi.fn<OAuth["connect"]>(),
      cancel: vi.fn<OAuth["cancel"]>(),
      status: vi.fn<OAuth["status"]>(),
      signOut: vi.fn<OAuth["signOut"]>(),
      onChange: (listener) => {
        notify = listener;
        return () => {};
      },
      connectionState: () => untrustedExtra,
    }
  );
  expect(f.hook(IPC_CHANNELS.CHATGPT_CONNECTION_STATE)).toEqual(state);
  expect(() => f.hook(IPC_CHANNELS.CHATGPT_CONNECTION_STATE, {})).toThrow(
    "Invalid ChatGPT connection state request."
  );
  f.event.senderFrame = null;
  expect(() => f.hook(IPC_CHANNELS.CHATGPT_CONNECTION_STATE)).toThrow("denied");

  const windows = [
    "grida-app://desktop/desktop/welcome",
    "grida-app://desktop/desktop/workspace",
    "grida-app://desktop/desktop/file",
    "grida-app://desktop/desktop/settings",
    "grida-app://desktop/desktop/tools",
    "grida-app://desktop/desktop/auth/sign-in",
    "https://other.invalid/desktop/settings",
  ].map((url) => ({
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      mainFrame: { url },
      send: vi.fn<
        (channel: string, state: ChatGptSubscriptionChange) => void
      >(),
    },
  }));
  fixture.windows = windows;
  notify(untrustedExtra);
  for (const window of windows.slice(0, 4))
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(
      IPC_CHANNELS.CHATGPT_CONNECTION_CHANGED,
      state
    );
  for (const window of windows.slice(4))
    expect(window.webContents.send).not.toHaveBeenCalled();
  f.role(null);
  notify(untrustedExtra);
  for (const window of windows.slice(0, 4))
    expect(window.webContents.send).toHaveBeenCalledOnce();
});

it("allows Personalization edits only from the live Settings frame", async () => {
  const state = {
    revision: 0,
    webSearch: "disabled",
    suggestedPrompts: false,
  } as const;
  const owner = {
    onChange: vi.fn<DesktopPersonalization["onChange"]>(),
    onPersonalizationChange:
      vi.fn<DesktopPersonalization["onPersonalizationChange"]>(),
    getPersonalization: vi.fn<DesktopPersonalization["getPersonalization"]>(
      async () => state
    ),
    setPersonalization: vi.fn<DesktopPersonalization["setPersonalization"]>(
      async (_change, check) => {
        check?.();
        return state;
      }
    ),
  };
  const f = setup(undefined, owner as unknown as DesktopPersonalization);
  const navigation = new EventEmitter();
  Object.assign(f.event.sender, {
    on: navigation.on.bind(navigation),
    once: navigation.once.bind(navigation),
    off: navigation.off.bind(navigation),
  });
  expect(await f.hook(IPC_CHANNELS.PERSONALIZATION_GET)).toEqual(state);
  expect(() =>
    f.hook(IPC_CHANNELS.PERSONALIZATION_SET, { webSearch: "live" })
  ).toThrow("denied");
  f.mainFrame.url = "grida-app://desktop/desktop/settings";
  expect(
    await f.hook(IPC_CHANNELS.PERSONALIZATION_SET, { webSearch: "live" })
  ).toEqual(state);
  expect(owner.setPersonalization).toHaveBeenCalledWith(
    { webSearch: "live" },
    expect.any(Function),
    expect.any(AbortSignal)
  );
  for (const invalid of [
    { fastMode: false },
    { followUpBehavior: "auto" },
    { followUpBehavior: "steer", webSearch: "live" },
    { webSearch: "cached" },
    { webSearch: "indexed" },
    { webSearch: "online" },
    { suggestedPrompts: true, webSearch: "live" },
    null,
  ]) {
    expect(() => f.hook(IPC_CHANNELS.PERSONALIZATION_SET, invalid)).toThrow(
      "personalization_preference_invalid"
    );
  }
  f.role("follow-up-settings");
  f.mainFrame.url = "grida-app://desktop/desktop/settings#personalization";
  const change = { followUpBehavior: "steer" };
  expect(await f.hook(IPC_CHANNELS.PERSONALIZATION_SET, change)).toEqual(state);
  expect(owner.setPersonalization).toHaveBeenLastCalledWith(
    change,
    expect.any(Function),
    expect.any(AbortSignal)
  );
  owner.setPersonalization.mockClear();
  for (const other of [{ suggestedPrompts: true }, { webSearch: "disabled" }]) {
    await expect(
      f.hook(IPC_CHANNELS.PERSONALIZATION_SET, other)
    ).rejects.toThrow("denied");
  }
  expect(owner.setPersonalization).not.toHaveBeenCalled();
  owner.setPersonalization.mockImplementationOnce(async (_change, check) => {
    f.role("voice-settings");
    check?.();
    return state;
  });
  await expect(
    f.hook(IPC_CHANNELS.PERSONALIZATION_SET, change)
  ).rejects.toThrow("denied");
  expect(() => f.hook(IPC_CHANNELS.PERSONALIZATION_SET, change)).toThrow(
    "denied"
  );

  f.role("main");
  f.mainFrame.url = "grida-app://desktop/desktop/settings";
  owner.setPersonalization.mockImplementationOnce(async (_change, check) => {
    navigation.emit("did-start-navigation", { isMainFrame: true });
    check?.();
    return state;
  });
  await expect(
    f.hook(IPC_CHANNELS.PERSONALIZATION_SET, { suggestedPrompts: true })
  ).rejects.toThrow("denied");
  owner.setPersonalization.mockImplementationOnce(async (_change, check) => {
    check?.();
    navigation.emit("did-start-navigation", { isMainFrame: true });
    return state;
  });
  await expect(
    f.hook(IPC_CHANNELS.PERSONALIZATION_SET, { suggestedPrompts: true })
  ).rejects.toThrow("denied");
});

it("accepts only an eligible chat image provider from the current Settings frame", async () => {
  let selected: "auto" | "openrouter" | "vercel" | null = "auto";
  const availableProviders = vi.fn<
    () => Promise<readonly ("openrouter" | "vercel")[]>
  >(async () => ["openrouter"]);
  const setImageGenerationProvider = vi.fn<
    (provider: typeof selected, check?: () => void) => Promise<void>
  >(async (provider, check) => {
    check?.();
    selected = provider;
  });
  const f = setup(undefined, undefined, undefined, undefined, undefined, {
    preferences: {
      getImageGenerationProvider: () => selected,
      setImageGenerationProvider,
    },
    availableProviders,
  });
  const get = IPC_CHANNELS.CHAT_IMAGE_GENERATION_GET;
  const set = IPC_CHANNELS.CHAT_IMAGE_GENERATION_SET;
  expect(() => f.hook(get)).toThrow("denied");
  expect(() => f.hook(set, "openrouter")).toThrow("denied");
  f.mainFrame.url = "grida-app://desktop/desktop/settings";
  expect(await f.hook(get)).toEqual({
    provider: "auto",
    availableProviders: ["openrouter"],
  });
  expect(() => f.hook(set, "fal")).toThrow(
    "chat_image_generation_provider_invalid"
  );
  await expect(f.hook(set, "vercel")).rejects.toThrow(
    "chat_image_generation_provider_unavailable"
  );
  expect(setImageGenerationProvider).not.toHaveBeenCalled();
  await expect(f.hook(set, "openrouter")).resolves.toEqual({
    provider: "openrouter",
    availableProviders: ["openrouter"],
  });
  availableProviders.mockResolvedValueOnce([]);
  expect(await f.hook(get)).toEqual({
    provider: "openrouter",
    availableProviders: [],
  });
  availableProviders.mockRejectedValueOnce(new Error("unavailable"));
  await expect(f.hook(set, null)).resolves.toEqual({
    provider: null,
    availableProviders: [],
  });
  expect(selected).toBeNull();
  await expect(f.hook(set, "auto")).resolves.toEqual({
    provider: "auto",
    availableProviders: ["openrouter"],
  });
  availableProviders.mockImplementationOnce(async () => {
    f.event.sender.emit("did-start-navigation", { isMainFrame: true });
    return ["openrouter"];
  });
  await expect(f.hook(set, "openrouter")).rejects.toThrow(
    "chat_image_generation_settings_denied"
  );
  expect(selected).toBe("auto");
});

it("offers subscription images only on the enabled host and never in Automatic", async () => {
  let selected: DesktopChatImageGenerationPreference = "auto";
  const chatgptSubscription = vi.fn<
    () => Promise<DesktopChatImageGenerationSettings["chatgptSubscription"]>
  >(async () => undefined);
  const f = setup(undefined, undefined, undefined, undefined, undefined, {
    preferences: {
      getImageGenerationProvider: () => selected,
      setImageGenerationProvider: async (provider, check) => {
        check?.();
        selected = provider;
      },
    },
    availableProviders: async () => ["openrouter"],
    chatgptSubscription,
  });
  const get = IPC_CHANNELS.CHAT_IMAGE_GENERATION_GET;
  const set = IPC_CHANNELS.CHAT_IMAGE_GENERATION_SET;
  const subscription = "chatgpt-subscription";
  f.mainFrame.url = "grida-app://desktop/desktop/settings";

  await expect(f.hook(set, subscription)).rejects.toThrow(
    "chat_image_generation_provider_unavailable"
  );
  chatgptSubscription.mockResolvedValue({ ready: false });
  await expect(f.hook(set, subscription)).rejects.toThrow(
    "chat_image_generation_provider_unavailable"
  );

  chatgptSubscription.mockResolvedValue({ ready: true });
  await expect(f.hook(get)).resolves.toEqual({
    provider: "auto",
    availableProviders: ["openrouter"],
    chatgptSubscription: { ready: true },
  });
  await expect(f.hook(set, subscription)).resolves.toEqual({
    provider: subscription,
    availableProviders: ["openrouter"],
    chatgptSubscription: { ready: true },
  });

  chatgptSubscription.mockResolvedValue({ ready: false });
  await expect(f.hook(get)).resolves.toMatchObject({
    provider: subscription,
    chatgptSubscription: { ready: false },
  });
  chatgptSubscription.mockResolvedValue(undefined);
  await expect(f.hook(get)).resolves.toEqual({
    provider: null,
    availableProviders: ["openrouter"],
  });
  expect(selected).toBe(subscription);
});

it("reports that the preference is unavailable when Main has no native chat owner", () => {
  const f = setup();
  f.mainFrame.url = "grida-app://desktop/desktop/settings";
  expect(() => f.hook(IPC_CHANNELS.COMPOSER_PREDICTIONS_GET)).toThrow(
    "composer_predictions_unavailable"
  );
  expect(() => f.hook(IPC_CHANNELS.COMPOSER_PREDICTIONS_SET, false)).toThrow(
    "composer_predictions_unavailable"
  );
});

it("opens native Settings from an admitted main frame without navigating its caller", () => {
  const { invoke, mainFrame, open } = setup();
  const url = mainFrame.url;
  expect(invoke()).toBeUndefined();
  expect(open).toHaveBeenCalledExactlyOnceWith();
  expect(mainFrame.url).toBe(url);
});

it("only lets Home inspect the update and open its native window", () => {
  const { event, hook, mainFrame, updates, role } = setup();
  const send = vi.fn<WebContents["send"]>();
  Object.assign(event.sender, { send });
  fixture.windows = [{ webContents: event.sender, isDestroyed: () => false }];
  const publish = updates.onChange.mock.calls[0][0];
  publish(updates.status);
  expect(send).not.toHaveBeenCalled();
  expect(() => hook(IPC_CHANNELS.UPDATES_OPEN)).toThrow("denied");
  mainFrame.url = "grida-app://desktop/desktop/welcome?preset=image";
  expect(hook(IPC_CHANNELS.UPDATES_STATUS)).toEqual(updates.status);
  expect(() => hook(IPC_CHANNELS.UPDATES_OPEN, "restart")).toThrow("Invalid");
  expect(updates.openFromHome).not.toHaveBeenCalled();
  hook(IPC_CHANNELS.UPDATES_OPEN);
  expect(updates.openFromHome).toHaveBeenCalledExactlyOnceWith();
  publish(updates.status);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    IPC_CHANNELS.UPDATES_CHANGED,
    updates.status
  );
  role(null);
  publish({ kind: "ready", version: "0.7.1" });
  expect(send).toHaveBeenCalledOnce();
  expect(() => hook(IPC_CHANNELS.UPDATES_STATUS)).toThrow("denied");
});

it("opens Tools only from the admitted Welcome main frame with no arguments", () => {
  const { event, hook, mainFrame, openTools, role } = setup();
  const invoke = (...args: unknown[]) =>
    hook(IPC_CHANNELS.WINDOW_OPEN_TOOLS, ...args);
  expect(invoke).toThrow("denied");
  mainFrame.url = "grida-app://desktop/desktop/welcome";
  expect(() => invoke("/desktop/settings")).toThrow("denied");
  event.senderFrame = { url: mainFrame.url };
  expect(invoke).toThrow("denied");
  event.senderFrame = mainFrame;
  role(null);
  expect(invoke).toThrow("denied");
  expect(openTools).not.toHaveBeenCalled();

  role("main");
  invoke();
  expect(openTools).toHaveBeenCalledExactlyOnceWith();
});

it("passes the fixed LLM Providers target to the native Settings window", () => {
  const { invoke, open } = setup();
  invoke("models");
  expect(open).toHaveBeenCalledExactlyOnceWith("models");
});

it("rejects subframes, destroyed senders, and unsupported Settings arguments", () => {
  const { event, mainFrame, invoke, open } = setup();
  event.senderFrame = { url: mainFrame.url };
  expect(invoke).toThrow("denied");
  event.senderFrame = null;
  expect(invoke).toThrow("denied");
  event.senderFrame = mainFrame;
  expect(() => invoke("/desktop/settings")).toThrow(
    "settings window request denied"
  );
  expect(() => invoke("models", "extra")).toThrow(
    "settings window request denied"
  );
  expect(() => invoke("account")).toThrow("settings window request denied");
  vi.spyOn(event.sender, "isDestroyed").mockReturnValue(true);
  expect(invoke).toThrow("settings window request denied");
  expect(open).not.toHaveBeenCalled();
});

it("rejects foreign origins, non-Desktop paths, and unadmitted window roles", () => {
  const { mainFrame, invoke, open, role } = setup();
  for (const url of [
    "https://other.invalid/desktop/workspace",
    "grida-app://desktop/blog",
    "grida-app://desktop/desktop/auth/sign-in",
    "grida-app://desktop/desktop/onboarding",
  ]) {
    mainFrame.url = url;
    expect(invoke).toThrow("denied");
  }
  for (const [value, pathname] of [
    ["sign-in", "/desktop/auth/sign-in"],
    ["onboarding", "/desktop/onboarding"],
    [null, "/desktop/workspace"],
  ] as const) {
    role(value);
    mainFrame.url = `grida-app://desktop${pathname}`;
    expect(invoke).toThrow("denied");
  }
  expect(open).not.toHaveBeenCalled();
});

function hooksFixture() {
  const inspection = {
    configPath: "/fixture/config.toml",
    exists: true,
    hooks: [],
    diagnostics: [],
    activation: "new_connections" as const,
  };
  const definition = {
    id: "check",
    revision: "a".repeat(64),
    event: "before_completion" as const,
    executable: "/usr/bin/printf",
    arguments: [],
    source: "/fixture/config.toml",
    mode: "required" as const,
    enabled: true,
    timeoutMs: 2000,
  };
  const owner = {
    configuration: vi
      .fn<() => Promise<typeof inspection>>()
      .mockResolvedValue(inspection),
    ensureConfig: vi
      .fn<NativeAgentHooks["ensureConfig"]>()
      .mockResolvedValue(inspection.configPath),
    reviewConfigured: vi
      .fn<
        (
          id: string,
          revision: string
        ) => Promise<{ definition: typeof definition; workspace: string }>
      >()
      .mockResolvedValue({ definition, workspace: "All workspaces" }),
    trust: vi.fn<(review: unknown) => Promise<void>>().mockResolvedValue(),
  };
  const state = setup(owner as unknown as NativeAgentHooks);
  state.mainFrame.url = "grida-app://desktop/desktop/settings";
  return { ...state, owner, inspection, definition };
}

it("inspects/reloads global hooks and opens only the canonical config from Settings", async () => {
  const f = hooksFixture();
  expect(await f.hook(IPC_CHANNELS.GLOBAL_HOOKS_INSPECT)).toEqual(f.inspection);
  expect(await f.hook(IPC_CHANNELS.GLOBAL_HOOKS_RELOAD)).toEqual(f.inspection);
  await f.hook(IPC_CHANNELS.GLOBAL_HOOKS_OPEN_CONFIG);
  expect(fixture.openPath).toHaveBeenCalledExactlyOnceWith(
    f.inspection.configPath
  );
  expect(f.owner.trust).not.toHaveBeenCalled();
});

it.each([IPC_CHANNELS.GLOBAL_HOOKS_INSPECT, IPC_CHANNELS.GLOBAL_HOOKS_RELOAD])(
  "withholds %s results if Settings navigates during inspection",
  async (channel) => {
    const f = hooksFixture();
    f.owner.configuration.mockImplementationOnce(async () => {
      f.event.sender.emit("did-navigate");
      return f.inspection;
    });
    await expect(f.hook(channel)).rejects.toThrow("global config read denied");
  }
);

it("requires native explicit review of the exact global hook revision", async () => {
  const f = hooksFixture();
  expect(
    await f.hook(
      IPC_CHANNELS.GLOBAL_HOOKS_REVIEW,
      "check",
      f.definition.revision
    )
  ).toBeNull();
  expect(f.owner.trust).not.toHaveBeenCalled();
  fixture.confirm.mockResolvedValueOnce({ response: 1 });
  expect(
    await f.hook(
      IPC_CHANNELS.GLOBAL_HOOKS_REVIEW,
      "check",
      f.definition.revision
    )
  ).toEqual(f.inspection);
  expect(f.owner.reviewConfigured).toHaveBeenLastCalledWith(
    "check",
    f.definition.revision
  );
  expect(f.owner.trust).toHaveBeenCalledOnce();
});

it("denies global hook operations from chat routes, subframes and injected arguments", async () => {
  const f = hooksFixture();
  f.mainFrame.url = "grida-app://desktop/desktop/workspace?id=work";
  expect(() => f.hook(IPC_CHANNELS.GLOBAL_HOOKS_INSPECT)).toThrow("denied");
  f.mainFrame.url = "grida-app://desktop/desktop/settings";
  f.event.senderFrame = { url: f.mainFrame.url };
  expect(() => f.hook(IPC_CHANNELS.GLOBAL_HOOKS_INSPECT)).toThrow("denied");
  f.event.senderFrame = f.mainFrame;
  expect(() =>
    f.hook(IPC_CHANNELS.GLOBAL_HOOKS_INSPECT, "/arbitrary/path")
  ).toThrow("denied");
  await expect(
    f.hook(IPC_CHANNELS.GLOBAL_HOOKS_OPEN_CONFIG, "/arbitrary/path")
  ).rejects.toThrow("denied");
  await expect(
    f.hook(IPC_CHANNELS.GLOBAL_HOOKS_REVIEW, "check", "invalid")
  ).rejects.toThrow("invalid");
  expect(f.owner.configuration).not.toHaveBeenCalled();
  expect(fixture.openPath).not.toHaveBeenCalled();
});

it("revokes config creation before confirmation when Settings navigates", async () => {
  const f = hooksFixture();
  f.owner.ensureConfig.mockImplementationOnce(async (check, signal) => {
    f.event.sender.emit("did-navigate");
    expect(signal?.aborted).toBe(true);
    check?.();
    return f.inspection.configPath;
  });
  await expect(f.hook(IPC_CHANNELS.GLOBAL_HOOKS_OPEN_CONFIG)).rejects.toThrow(
    "global config open denied"
  );
  expect(fixture.openPath).not.toHaveBeenCalled();
});

it("revalidates Settings admission after the native trust dialog", async () => {
  const f = hooksFixture();
  fixture.confirm.mockImplementationOnce(async () => {
    f.role(null);
    return { response: 1 };
  });
  await expect(
    f.hook(IPC_CHANNELS.GLOBAL_HOOKS_REVIEW, "check", f.definition.revision)
  ).rejects.toThrow("denied");
  expect(f.owner.trust).not.toHaveBeenCalled();
});

it("publishes completed route changes even when navigation-history flags remain identical", () => {
  let url = "grida-app://desktop/desktop/workspace?id=eac20941e6a410aa";
  let previousUrl = "grida-app://desktop/desktop/workspace?id=previous";
  const contents = Object.assign(new EventEmitter(), {
    getURL: () => url,
    isDestroyed: () => false,
    navigationHistory: {
      canGoToOffset: (offset: number) => offset === -1,
      getActiveIndex: () => 1,
      getEntryAtIndex: () => ({ url: previousUrl }),
    },
    send: vi.fn<(channel: string, state: unknown) => void>(),
  });
  attachNavigationEvents(
    { webContents: contents as unknown as WebContents } as BrowserWindow,
    "grida-app://desktop"
  );
  contents.emit("did-navigate", {}, url);
  url = "grida-app://desktop/desktop/settings";
  contents.emit("did-navigate-in-page", {}, url, true);
  contents.emit("did-navigate-in-page", {}, url, true);
  url = "grida-app://desktop/desktop/workspace?id=eac20941e6a410aa";
  contents.emit("did-navigate-in-page", {}, url, true);
  previousUrl = "grida-app://desktop/desktop/welcome";
  contents.emit("did-navigate-in-page", {}, url, true);
  contents.emit("did-navigate-in-page", {}, url, true);
  expect(contents.send.mock.calls).toEqual([
    [
      IPC_CHANNELS.WINDOW_NAVIGATION_CHANGED,
      { can_go_back: true, can_go_forward: false },
    ],
    [
      IPC_CHANNELS.WINDOW_NAVIGATION_CHANGED,
      { can_go_back: true, can_go_forward: false },
    ],
    [
      IPC_CHANNELS.WINDOW_NAVIGATION_CHANGED,
      { can_go_back: true, can_go_forward: false },
    ],
    [
      IPC_CHANNELS.WINDOW_NAVIGATION_CHANGED,
      { can_go_back: true, can_go_forward: false, back_destination: "home" },
    ],
  ]);
});

it("describes and traverses the same adjacent Desktop history entries", () => {
  const f = setup();
  const home = "grida-app://desktop/desktop/welcome";
  const entries = [
    "grida-app://desktop/desktop/settings",
    home,
    f.mainFrame.url,
    home,
    "grida-app://desktop/desktop/tools",
  ];
  let active = 2;
  const goToOffset = vi.fn<(offset: number) => void>((offset) => {
    active += offset;
  });
  Object.assign(f.event.sender, {
    navigationHistory: {
      canGoToOffset: (offset: number) => entries[active + offset] !== undefined,
      getActiveIndex: () => active,
      getEntryAtIndex: (index: number) => ({ url: entries[index] }),
      goToOffset,
    },
  });

  expect(f.hook(IPC_CHANNELS.WINDOW_NAVIGATION_STATE)).toEqual({
    can_go_back: true,
    can_go_forward: true,
    back_destination: "home",
    forward_destination: "home",
  });
  f.hook(IPC_CHANNELS.WINDOW_NAVIGATION_BACK);
  expect(entries[active]).toBe(home);
  f.hook(IPC_CHANNELS.WINDOW_NAVIGATION_FORWARD);
  f.hook(IPC_CHANNELS.WINDOW_NAVIGATION_FORWARD);
  expect(entries[active]).toBe(home);
  expect(goToOffset.mock.calls).toEqual([[-1], [1], [1]]);

  active = 2;
  entries[1] = `${home}?startup=restore-last-workspace`;
  entries[3] = `${home}#section`;
  expect(f.hook(IPC_CHANNELS.WINDOW_NAVIGATION_STATE)).toEqual({
    can_go_back: true,
    can_go_forward: true,
  });

  entries[1] = "https://different.invalid/desktop/welcome";
  entries[3] = "grida-app://desktop/account";
  expect(f.hook(IPC_CHANNELS.WINDOW_NAVIGATION_STATE)).toEqual({
    can_go_back: false,
    can_go_forward: false,
  });
  f.hook(IPC_CHANNELS.WINDOW_NAVIGATION_BACK);
  f.hook(IPC_CHANNELS.WINDOW_NAVIGATION_FORWARD);
  expect(goToOffset).toHaveBeenCalledTimes(3);
});
