import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { prepareDesktopAgents } from "./dev-acp.mjs";
import { startDev } from "./start-dev.mjs";

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn<typeof execFileSync>(),
}));
vi.mock("./dev-acp.mjs", () => ({
  prepareDesktopAgents: vi.fn<typeof prepareDesktopAgents>(),
}));

const require = createRequire(import.meta.url);
const manifest = require.resolve("@electron-forge/cli/package.json");
const forge = path.resolve(
  path.dirname(manifest),
  require(manifest).bin["electron-forge"]
);

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  { hot: "0", args: [] },
  { hot: "1", args: [] },
  { hot: "0", args: ["--", "--insiders"] },
])(
  "prepares local agents before launching Forge through Node ($hot, $args)",
  async ({ hot, args }) => {
    vi.stubEnv("GRIDA_DESKTOP_RENDERER_HOT", hot);
    vi.stubEnv("GRIDA_DESKTOP_LOCAL_AGENTS", undefined);
    await startDev({ platform: "darwin", arch: "arm64" }, args);
    expect(prepareDesktopAgents).toHaveBeenCalledBefore(
      vi.mocked(execFileSync)
    );
    expect(execFileSync).toHaveBeenCalledWith(
      process.execPath,
      [forge, "start", ...args],
      {
        stdio: "inherit",
        env: expect.objectContaining({
          GRIDA_DESKTOP_LOCAL_AGENTS: "1",
          GRIDA_DESKTOP_RENDERER_HOT: hot,
        }),
      }
    );
    expect(process.env.GRIDA_DESKTOP_LOCAL_AGENTS).toBeUndefined();
  }
);

it.each([
  { platform: "darwin", arch: "x64" },
  { platform: "linux", arch: "arm64" },
  { platform: "win32", arch: "x64" },
  { platform: "darwin", arch: "arm64", args: ["--", "--native-chat"] },
  { platform: "darwin", arch: "arm64", args: ["--", "--disable-agent"] },
  {
    platform: "darwin",
    arch: "arm64",
    args: ["--", "--insiders", "--native-chat-provider=chatgpt"],
  },
])(
  "skips the local agent preload when Main has no handlers ($platform $arch $args)",
  async ({ platform, arch, args = [] }) => {
    vi.stubEnv("GRIDA_DESKTOP_LOCAL_AGENTS", "1");
    await startDev({ platform, arch }, args);
    expect(prepareDesktopAgents).not.toHaveBeenCalled();
    expect(execFileSync).toHaveBeenCalledWith(
      process.execPath,
      [forge, "start", ...args],
      expect.objectContaining({
        env: expect.objectContaining({ GRIDA_DESKTOP_LOCAL_AGENTS: "0" }),
      })
    );
  }
);

it("does not launch with stale adapters when staging fails", async () => {
  vi.mocked(prepareDesktopAgents).mockRejectedValueOnce(
    new Error("staging failed")
  );
  await expect(
    startDev({ platform: "darwin", arch: "arm64" }, [])
  ).rejects.toThrow("staging failed");
  expect(execFileSync).not.toHaveBeenCalled();
});
