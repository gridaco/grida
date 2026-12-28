import { runForge } from "./forge-cli.mjs";

// GRIDA-SEC-004 — Both regular and hot launches enter here. Keep the switch local to Forge
// so preparing the adapters cannot enable them in a packaging process.
export async function startDev({ platform, arch }, args) {
  const localAgents = platform === "darwin" && arch === "arm64";
  if (localAgents) {
    const { prepareDesktopAgents } = await import("./dev-acp.mjs");
    await prepareDesktopAgents();
  }
  runForge(["start", ...args], {
    GRIDA_DESKTOP_LOCAL_AGENTS: localAgents ? "1" : "0",
  });
}

if (import.meta.main) await startDev(process, process.argv.slice(2));
