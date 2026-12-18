import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { watch } from "node:fs";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const setup = require("./setup-docs.js");
const docs = fileURLToPath(new URL("../../../docs", import.meta.url));

setup({ sources_optional: true });
let timer;
const watcher = watch(docs, { recursive: true }, () => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    try {
      setup({ sources_optional: true });
    } catch (error) {
      console.error(error);
    }
  }, 150);
});
const child = spawn(
  process.execPath,
  [
    require.resolve("next/dist/bin/next"),
    "dev",
    "--port",
    "3001",
    ...process.argv.slice(2),
  ],
  { stdio: "inherit" }
);
function stop(signal) {
  clearTimeout(timer);
  watcher.close();
  child.kill(signal);
}
process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));
child.once("exit", (code) => {
  clearTimeout(timer);
  watcher.close();
  process.exitCode = code ?? 0;
});
