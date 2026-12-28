// GRIDA-SEC-004 — Forge must select a preload before Electron Main starts.
// Both entry points use the same launch decision for chat IPC.
export function supportsLocalAgents(platform, arch) {
  return platform === "darwin" && arch === "arm64";
}

/**
 * @param {{ platform: NodeJS.Platform, argv: readonly string[] }} input
 * @param {boolean} allowPreview
 * @returns {{ nativeChat: "ordinary" | "preview" | "disabled", agentDisabled: boolean }}
 */
export function nativeChatLaunch({ platform, argv }, allowPreview) {
  const agentDisabled = argv.includes("--disable-agent");
  if (agentDisabled) return { nativeChat: "disabled", agentDisabled };
  if (argv.includes("--native-chat"))
    return { nativeChat: allowPreview ? "preview" : "disabled", agentDisabled };
  const ordinary =
    (platform === "darwin" || platform === "linux") &&
    !argv.some((arg) => arg.startsWith("--native-chat-"));
  return { nativeChat: ordinary ? "ordinary" : "disabled", agentDisabled };
}
