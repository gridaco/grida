import { afterEach, expect, it, vi } from "vitest";
import type { DesktopBridge } from "@grida/desktop-bridge";
import { IPC_CHANNELS, VIDEO_EDITOR_ARGUMENT } from "./bridge/contract";
import {
  AUDIO_PREVIEW_CHANNEL,
  workspaceMediaUrl,
} from "./bridge/workspace-media";
import type { AudioWaveform } from "../../editor/kits/audio-player/waveform";
import {
  VIDEO_HOST_REQUEST,
  VIDEO_PROJECTS_PATH,
  type VideoHostBridge,
  type VideoProjectsBridge,
} from "./bridge/video-comment";

const ipc = vi.hoisted(() => ({
  expose: vi.fn<(name: string, bridge: DesktopBridge) => void>(),
  exposeViewer:
    vi.fn<typeof import("@nothing-sdk/editor/electron-preload").exposeViewer>(),
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));
vi.mock("electron", () => ({
  webUtils: { getPathForFile: () => "" },
  contextBridge: { exposeInMainWorld: ipc.expose },
  ipcRenderer: {
    on: vi.fn<() => void>(),
    removeListener: vi.fn<() => void>(),
    invoke: ipc.invoke,
  },
}));
vi.mock("@nothing-sdk/editor/electron-preload", () => ({
  exposeViewer: ipc.exposeViewer,
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  ipc.expose.mockClear();
  ipc.exposeViewer.mockClear();
  ipc.invoke.mockReset();
});

it.each(["chat_selection_revision_changed", "session_queue_full"])(
  "normalizes a PNG follow-up once and preserves the native refusal %s",
  async (code) => {
    const location = new URL(
      "grida-app://desktop/desktop/workspace?id=0123456789abcdef"
    );
    vi.stubGlobal("location", location);
    vi.stubGlobal("window", {
      location,
      history: { pushState() {}, replaceState() {} },
      addEventListener() {},
    });
    await import("./preload");
    const chat = ipc.expose.mock.calls[0][1].nativeChat!;
    const channel = IPC_CHANNELS.NATIVE_CHAT_STEER_FOLLOW_UP;
    const bytes = Uint8Array.of(1, 2).buffer;
    const input = { expectedTurnId: "turn", inputId: "input", text: "" };
    ipc.invoke.mockRejectedValueOnce(
      new Error(`Error invoking remote method '${channel}': Error: ${code}`)
    );
    await expect(
      chat.steerFollowUp!("attachment", {
        ...input,
        attachments: [{ kind: "png", name: "draft.png", bytes }],
      })
    ).rejects.toThrow(new RegExp(`^${code}$`));
    expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith(channel, "attachment", {
      ...input,
      attachments: [
        expect.objectContaining({
          kind: "image",
          name: "draft.png",
          bytes,
          sha256: expect.any(Array),
        }),
      ],
    });
  }
);

it("limits Film recents and example requests to the Videos route", async () => {
  vi.resetModules();
  ipc.expose.mockClear();
  ipc.invoke.mockClear();
  const location = new URL(`grida-app://desktop${VIDEO_PROJECTS_PATH}`);
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", {
    location,
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
  });
  const originalArgv = process.argv;
  process.argv = [...originalArgv, `--${VIDEO_EDITOR_ARGUMENT}=1`];
  try {
    await import("./preload");
    const projects = ipc.expose.mock.calls.find(
      ([name]) => name === "gridaVideoProjects"
    )?.[1] as unknown as VideoProjectsBridge;
    const id = "a".repeat(64);
    const missing = { kind: "missing", name: "Film" };
    ipc.invoke
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce({ removed: true });
    await expect(projects.openRecentProject(id)).resolves.toEqual(missing);
    await expect(projects.removeRecentProject(id)).resolves.toEqual({
      removed: true,
    });
    expect(ipc.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.VIDEO_PROJECTS,
      "remove-recent",
      id
    );
    const example = { id: "film-tom-tom", name: "Tom Tom" };
    ipc.invoke.mockResolvedValueOnce([example]).mockResolvedValueOnce({
      kind: "cancelled",
    });
    await expect(projects.listExamples()).resolves.toEqual([example]);
    expect(ipc.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.VIDEO_PROJECTS,
      "list-examples"
    );
    await expect(projects.createFromExample(example.id)).resolves.toEqual({
      kind: "cancelled",
    });
    expect(ipc.invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.VIDEO_PROJECTS,
      "create-example",
      example.id
    );
    location.search = "";
    await expect(projects.listExamples()).rejects.toThrow("Videos tab");
    await expect(projects.createFromExample(example.id)).rejects.toThrow(
      "Videos tab"
    );
    await expect(projects.removeRecentProject(id)).rejects.toThrow(
      "Videos tab"
    );
    expect(ipc.invoke).toHaveBeenCalledTimes(4);
  } finally {
    process.argv = originalArgv;
  }
});

it("exposes the Nothing viewer once, after Main admits the active film", async () => {
  const location = new URL(
    "grida-app://desktop/desktop/workspace?video=1&project=film"
  );
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", {
    location,
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
  });
  vi.stubGlobal("document", { addEventListener() {} });
  const originalArgv = process.argv;
  process.argv = [...originalArgv, `--${VIDEO_EDITOR_ARGUMENT}=1`];
  try {
    await import("./preload");
    const host = ipc.expose.mock.calls.find(
      ([name]) => name === "gridaVideoHost"
    )?.[1] as unknown as VideoHostBridge;
    ipc.invoke.mockRejectedValueOnce(new Error("Video host request denied."));
    await expect(host.read()).rejects.toThrow("request denied");
    expect(ipc.exposeViewer).not.toHaveBeenCalled();

    const state = { projectId: "film", chatOpen: false };
    ipc.invoke.mockResolvedValue(state);
    await expect(host.read()).resolves.toEqual(state);
    await host.read();
    expect(ipc.invoke).toHaveBeenLastCalledWith(VIDEO_HOST_REQUEST);
    expect(ipc.exposeViewer).toHaveBeenCalledExactlyOnceWith("nothingViewer");
  } finally {
    process.argv = originalArgv;
  }
});

it("loads waveforms after Home navigation and drops results from a previous workspace", async () => {
  const location = new URL("grida-app://desktop/desktop/welcome");
  const id = "0123456789abcdef";
  const source = workspaceMediaUrl(id, "clip.wav");
  vi.stubGlobal("location", location);
  vi.stubGlobal(
    "process",
    Object.assign(Object.create(process), { isMainFrame: true })
  );
  vi.stubGlobal("document", {
    querySelectorAll: () => [
      { currentSrc: source, duration: 5, isConnected: true },
    ],
  });
  const { exposeWorkspaceAudioPreview } =
    await import("./bridge/workspace-audio-preview");
  const { AudioWaveform: waveform } =
    await import("../../editor/kits/audio-player/waveform");
  const decode = vi.spyOn(waveform, "previewPeaks").mockResolvedValue([0.5]);
  exposeWorkspaceAudioPreview();
  const load = ipc.expose.mock.calls.find(
    ([name]) => name === "gridaAudioWaveform"
  )?.[1] as unknown as AudioWaveform.Loader;
  await expect(load(source)).resolves.toEqual([]);
  expect(ipc.invoke).not.toHaveBeenCalled();
  location.href = new URL("/desktop/workspace?id=" + id, location).href;
  ipc.invoke.mockResolvedValue(new ArrayBuffer(10));
  await expect(load(source)).resolves.toEqual([0.5]);
  expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith(
    AUDIO_PREVIEW_CHANNEL,
    source
  );
  const pending = load(source);
  location.search = "?id=fedcba9876543210";
  await expect(pending).resolves.toEqual([]);
  expect(decode).toHaveBeenCalledOnce();
  decode.mockRestore();
});

it("scopes catalog actions and workspace cleanup to the current route", async () => {
  const location = new URL("grida-app://desktop/desktop/welcome");
  const history = {
    pushState(_data: unknown, _unused: string, path: string) {
      location.href = new URL(path, location).href;
    },
    replaceState: vi.fn<() => void>(),
  };
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", {
    location,
    history,
    addEventListener: vi.fn<() => void>(),
  });
  ipc.invoke.mockResolvedValue(true);
  await import("./preload");
  const bridge = ipc.expose.mock.calls[0][1];
  const chat = bridge.nativeChat!;
  const browser = bridge.browser!;
  const automation = bridge.workspaces.automation!;
  const canRead = chat.canSetReadState!;
  const observe = chat.observeCatalog!;
  const setRead = chat.setReadState!;
  expect(canRead()).toBe(false);
  expect(await observe(vi.fn<() => void>())).toBeNull();

  const id = "0123456789abcdef";
  history.pushState(null, "", `/desktop/workspace?id=${id}`);
  expect(canRead()).toBe(true);
  const stop = await observe(vi.fn<() => void>());
  expect(ipc.invoke).toHaveBeenCalledWith(
    IPC_CHANNELS.CHAT_CATALOG_OBSERVE,
    expect.any(String),
    { workspaceId: id }
  );
  await setRead("chat", { kind: "markUnread" });
  expect(ipc.invoke).toHaveBeenCalledWith(
    IPC_CHANNELS.CHAT_CATALOG_READ,
    "chat",
    { kind: "markUnread" }
  );
  stop!();

  const page = { attachmentId: "attachment", pageId: "page" };
  const inactive = { ...page, active: false };
  await browser.setActive(inactive);
  await browser.utilities!.stopFind(page);
  expect(await automation.retire!(1)).toBe(true);
  expect(ipc.invoke).toHaveBeenCalledWith(
    IPC_CHANNELS.BROWSER_SET_ACTIVE,
    inactive
  );
  expect(ipc.invoke).toHaveBeenCalledWith(IPC_CHANNELS.BROWSER_STOP_FIND, page);
  expect(ipc.invoke).toHaveBeenCalledWith(
    IPC_CHANNELS.WORKSPACE_RETIRE_VIEW,
    1
  );

  history.pushState(null, "", "/desktop/welcome");
  ipc.invoke.mockClear();
  await browser.setActive(inactive);
  await browser.utilities!.stopFind(page);
  expect(await automation.retire!(1)).toBe(false);
  expect(ipc.invoke).not.toHaveBeenCalled();

  history.pushState(null, "", `/desktop/file?id=${id}`);
  expect(canRead()).toBe(false);
  expect(await observe(vi.fn<() => void>())).toBeNull();
  ipc.invoke.mockClear();
  await expect(setRead("chat", { kind: "markUnread" })).rejects.toThrow(
    "chat_catalog_unavailable"
  );
  expect(ipc.invoke).not.toHaveBeenCalled();
});

it("forwards speed-independent turn options in their original IPC slots, including a one-message search", async () => {
  vi.resetModules();
  ipc.expose.mockClear();
  ipc.invoke.mockClear();
  const location = new URL(
    "grida-app://desktop/desktop/workspace?id=0123456789abcdef"
  );
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", {
    location,
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
  });
  ipc.invoke.mockResolvedValue({});
  await import("./preload");
  const chat = ipc.expose.mock.calls[0][1].nativeChat!;
  const send = chat.submitInRegime!;
  await send("submit", "chat", "input", "Hi", "act");
  expect(ipc.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT,
    "chat",
    "input",
    "Hi",
    "act"
  );
  await send(
    "enqueue",
    "chat",
    "queued",
    "Search",
    "act",
    "high",
    undefined,
    2,
    undefined,
    undefined,
    true
  );
  expect(ipc.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.NATIVE_CHAT_ENQUEUE,
    "chat",
    "queued",
    "Search",
    "act",
    "high",
    undefined,
    2,
    undefined,
    undefined,
    true
  );
  await send(
    "submit",
    "chat",
    "input",
    "Hi",
    "act",
    undefined,
    "svg",
    3,
    "observation",
    "tools",
    undefined
  );
  expect(ipc.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT,
    "chat",
    "input",
    "Hi",
    "act",
    undefined,
    "svg",
    3,
    "observation",
    "tools"
  );
  const library = chat.submitWithLibrarySelection!;
  await library("chat", "input", "Choose", "act", "high", 4);
  expect(ipc.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT_LIBRARY_SELECTION,
    "chat",
    "input",
    "Choose",
    "act",
    "high",
    4
  );
  await library(
    "chat",
    "input",
    "Search",
    "act",
    undefined,
    4,
    undefined,
    true
  );
  expect(ipc.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.NATIVE_CHAT_SUBMIT_LIBRARY_SELECTION,
    "chat",
    "input",
    "Search",
    "act",
    undefined,
    4,
    undefined,
    true
  );
});
