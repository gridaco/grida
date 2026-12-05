// GRIDA-SEC-014 — explicit provider-root forwarding and host isolation.
// GRIDA-SEC-004 / GRIDA-SEC-006 / GRIDA-SEC-008 — host authority forwarding.
// GRIDA-GG: desktop — scoped custody receives the same host origin and transport.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonServer } from "@grida/daemon/server";
import type { createMediaDaemon } from "@grida/ai-host/media-server";
import { DesktopDaemon } from "./daemon";

const mocks = vi.hoisted(() => ({
  media: vi.fn<typeof createMediaDaemon>(),
}));
vi.mock("@grida/ai-host/media-server", () => ({
  createMediaDaemon: mocks.media,
}));

const transport = {
  request: vi.fn<typeof fetch>(),
  download: vi.fn<typeof fetch>(),
};
const common = {
  password: "synthetic-daemon-password",
  user_data_path: "/synthetic/state",
  provider_home: "/synthetic/shared-home",
  media_root: "/synthetic/media",
  projects_root: "/synthetic/projects",
  editor_base_url: "https://editor.invalid",
  provider_http: transport,
};

describe("Desktop daemon composition", () => {
  beforeEach(() => {
    mocks.media.mockClear();
  });

  it("selects media before importing chat and leaves recent files to Main", async () => {
    const server = {} as DaemonServer;
    mocks.media.mockReturnValueOnce(server);
    expect(await DesktopDaemon.create({ ...common, agent: false })).toBe(
      server
    );
    expect(mocks.media).toHaveBeenCalledWith({
      password: common.password,
      user_data_path: common.user_data_path,
      provider_home: common.provider_home,
      media_root: common.media_root,
      projects_root: common.projects_root,
      gg_base_url: common.editor_base_url,
      provider_http: transport,
      capabilities: { recent: false },
      http_access: {
        allowed_origins: [common.editor_base_url],
        allowed_referer_paths: ["/desktop"],
      },
    });
  });

  it("preserves host-owned root exclusions when chat is disabled", async () => {
    const protected_file_roots = [
      "/retained-service",
      "/synthetic/native-chat",
    ];
    await DesktopDaemon.create({
      ...common,
      agent: false,
      protected_file_roots,
    });
    expect(mocks.media).toHaveBeenCalledWith(
      expect.objectContaining({ protected_file_roots })
    );
  });

  it("refuses startup without both host provider operations", async () => {
    for (const provider_http of [undefined, { request: transport.request }]) {
      await expect(
        DesktopDaemon.create({
          ...common,
          agent: false,
          provider_http: provider_http as typeof transport,
        })
      ).rejects.toThrow("desktop_provider_transport_required");
    }
    expect(mocks.media).not.toHaveBeenCalled();
  });

  it("leaves recent files to Main while enabling native endpoint settings", async () => {
    await DesktopDaemon.create({ ...common, agent: "native-chat" });
    expect(mocks.media).toHaveBeenCalledWith(
      expect.objectContaining({
        capabilities: { recent: false },
        endpoint_settings: true,
      })
    );
  });

  it("leaves workspace routes to Main when a native catalog is present", async () => {
    const workspace_catalog = "/synthetic/new-catalog";
    await DesktopDaemon.create({
      ...common,
      agent: "native-chat",
      workspace_catalog,
    });
    expect(mocks.media).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace_catalog,
        capabilities: { recent: false, workspaces: false },
        endpoint_settings: true,
      })
    );
  });

  it("preserves ordinary service owners when native chat uses a separate store", async () => {
    const protected_file_roots = [
      "/synthetic/browser/chats",
      "/synthetic/workspace-catalog",
    ];
    await DesktopDaemon.create({
      ...common,
      agent: "native-chat",
      ordinary_native_chat_services: true,
      protected_file_roots,
    });
    expect(mocks.media).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        user_data_path: common.user_data_path,
        provider_home: common.provider_home,
        media_root: common.media_root,
        projects_root: common.projects_root,
        capabilities: { recent: false },
        endpoint_settings: true,
        protected_file_roots,
      })
    );
    await expect(
      DesktopDaemon.create({
        ...common,
        agent: "native-chat",
        ordinary_native_chat_services: true,
        workspace_catalog: "/synthetic/new-catalog",
      })
    ).rejects.toThrow("ordinary_native_chat_services_invalid");
  });
});
