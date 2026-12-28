// GitHub Actions shares a single release choice across jobs before install.
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
if (args[0] === "--install") {
  if (process.env.GITHUB_ACTIONS === "true") process.exit(0);
  args.shift();
}
const python = process.platform === "win32" ? "python" : "python3";
const result = spawnSync(
  python,
  ["scripts/ai-catalogue/setup.py", "--validate-sdk", ...args],
  { stdio: "inherit" }
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
