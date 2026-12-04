import { Buffer } from "node:buffer";
import { default as fs } from "node:fs/promises";
import { default as os } from "node:os";
import * as path from "node:path";
import { DaemonServer } from "./server";

/**
 * Native-build smoke probe for the bare daemon. It is intentionally outside
 * the package exports: `pnpm build:native` compiles this entry with scriptc
 * and `--one-shot` verifies the real loopback protocol surface.
 */

const password = "probe-password";
const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "grida-native-"));
const project = path.join(baseDir, "project");
await fs.mkdir(project);
await fs.writeFile(
  path.join(project, "drawing.svg"),
  '<svg xmlns="http://www.w3.org/2000/svg"/>\n'
);

const daemon = new DaemonServer({
  password,
  user_data_path: path.join(baseDir, "data"),
  http_access: {
    allowed_origins: ["https://client.example"],
    allowed_referer_paths: ["/client"],
  },
});
await daemon.start();
console.log(`DAEMON_READY port=${daemon.port}`);

const headers = {
  authorization: `Basic ${Buffer.from(`agent:${password}`).toString("base64")}`,
  referer: "https://client.example/client/doc",
  origin: "https://client.example",
  "content-type": "application/json",
};

async function post(
  route: string,
  value: unknown
): Promise<{ status: number; text: string }> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}${route}`, {
    method: "POST",
    headers,
    body: JSON.stringify(value),
  });
  return { status: response.status, text: await response.text() };
}

function expect_status(
  route: string,
  result: { status: number; text: string }
): void {
  if (result.status !== 200) {
    throw new Error(`${route} returned ${result.status}: ${result.text}`);
  }
  console.log(`${route} ${result.status} ${result.text}`);
}

if (process.argv.includes("--one-shot")) {
  const handshake = await post("/handshake", {});
  expect_status("/handshake", handshake);
  const opened = await post("/workspaces/open", { path: project });
  expect_status("/workspaces/open", opened);
  const workspace = JSON.parse(opened.text) as { id: string };
  const listed = await post("/workspaces/list", {});
  expect_status("/workspaces/list", listed);
  const entries = await post("/workspaces/readdir", {
    workspace_id: workspace.id,
    rel_path: "",
  });
  expect_status("/workspaces/readdir", entries);
  if (!entries.text.includes('"name":"drawing.svg"')) {
    throw new Error("workspace readdir omitted drawing.svg");
  }
}

await daemon.stop();
console.log("DAEMON_STOPPED");
