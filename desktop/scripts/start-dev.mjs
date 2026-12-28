import { runForge } from "./forge-cli.mjs";
import {
  nativeChatLaunch,
  supportsLocalAgents,
} from "../src/main/native-chat-launch.mjs";

// GRIDA-SEC-004 — Both regular and hot launches enter here. Keep the switch local to Forge
// so preparing the adapters cannot enable them in a packaging process.
export async function startDev({ platform, arch }, args) {
  const { nativeChat } = nativeChatLaunch({ platform, argv: args }, true);
  const localAgents =
    supportsLocalAgents(platform, arch) && nativeChat === "ordinary";
  if (localAgents) {
    const { prepareDesktopAgents } = await import("./dev-acp.mjs");
    await prepareDesktopAgents();
  }
  runForge(["start", ...args], {
    GRIDA_DESKTOP_LOCAL_AGENTS: localAgents ? "1" : "0",
  });
}

if (import.meta.main) await startDev(process, process.argv.slice(2));
