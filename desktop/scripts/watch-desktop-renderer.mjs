import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { build } from "vite";
import { verifyRendererBundle } from "./verify-renderer-bundle.mjs";

const buildMarker = ".grida-renderer-build";

async function publishBundle(staging, served) {
  verifyRendererBundle(staging);
  const entry = path.join(staging, "index.html");
  const marker = path.join(staging, buildMarker);
  await writeFile(marker, randomUUID() + "\n");

  // Retain older hashed chunks for documents that still reference them.
  for (const file of await readdir(staging, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!file.isFile()) continue;
    const source = path.join(file.parentPath, file.name);
    if (source === entry || source === marker) continue;
    const target = path.join(served, path.relative(staging, source));
    await mkdir(path.dirname(target), { recursive: true });
    await rename(source, target);
  }
  await rename(entry, path.join(served, "index.html"));
  await rename(marker, path.join(served, buildMarker));
}

export async function watchDesktopRenderer(configFile, rendererDirectory) {
  const served = path.join(rendererDirectory, "desktop");
  await mkdir(rendererDirectory, { recursive: true });
  const staging = await mkdtemp(path.join(rendererDirectory, ".desktop-hot-"));
  let watcher;
  try {
    const result = await build({
      configFile,
      logLevel: "warn",
      mode: "development",
      build: { outDir: staging, watch: {} },
    });
    if (!("on" in result)) throw new Error("Expected a Vite renderer watcher");
    watcher = result;

    const first = Promise.withResolvers();
    let published = false;
    watcher.on("event", async (event) => {
      if (event.code === "ERROR" && !published) first.reject(event.error);
      if (event.code !== "BUNDLE_END") return;
      try {
        await publishBundle(staging, served);
        published = true;
        first.resolve();
      } catch (error) {
        if (!published) first.reject(error);
        else
          console.error("[grida] Could not publish the renderer build", error);
      }
    });

    await first.promise;
    // Forge owns this process and clears .vite before the next launch.
    return watcher;
  } catch (error) {
    try {
      await watcher?.close();
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    throw error;
  }
}
