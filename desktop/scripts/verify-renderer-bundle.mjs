import fs from "node:fs";
import path from "node:path";
import { parse } from "parse5";
import { bundledRendererAssetMime } from "../bundled-renderer-assets.mjs";

const templateRoot = "templates/slides";
const templateIndex = `${templateRoot}/index.json`;

// Vite's manifest cannot see filenames written as raw root-relative URLs.
const localAssetUrl =
  /["'`(]\/((?:assets|brand|brands|onboarding|templates|images|fonts)\/(?:[a-z\d_.-]+\/)*[a-z\d_.-]+\.(?:css|m?js|json|png|svg|webp|jpe?g|gif|avif|ico|woff2?|ttf|otf|wasm|glb|zip|mp[34]|webm|wav))(?=["'`)#?])/gi;

export function verifyRendererBundle(root) {
  function file(name) {
    if (
      typeof name !== "string" ||
      !/^[a-z\d_.-]+(?:\/[a-z\d_.-]+)*$/i.test(name) ||
      name.split("/").some((part) => part === "." || part === "..")
    ) {
      throw new Error(
        `Invalid packaged renderer path: ${JSON.stringify(name)}`
      );
    }
    const target = path.join(root, name);
    if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing packaged renderer asset: ${name}`);
    }
    return target;
  }

  const read = (name) => fs.readFileSync(file(name), "utf8");
  const json = (name) => JSON.parse(read(name));
  const manifest = json(".vite/manifest.json");
  const emitted = new Set();
  for (const chunk of Object.values(manifest)) {
    emitted.add(chunk.file);
    for (const asset of [...(chunk.css ?? []), ...(chunk.assets ?? [])]) {
      emitted.add(asset);
    }
    for (const dependency of [
      ...(chunk.imports ?? []),
      ...(chunk.dynamicImports ?? []),
    ]) {
      if (!Object.hasOwn(manifest, dependency)) {
        throw new Error(`Missing renderer manifest entry: ${dependency}`);
      }
    }
  }
  for (const asset of emitted) {
    if (!bundledRendererAssetMime(asset)) {
      throw new Error(`Renderer manifest path cannot be served: ${asset}`);
    }
    file(asset);
  }

  const html = parse(read("index.html")).childNodes.find(
    (node) => node.nodeName === "html"
  );
  const head = html?.childNodes.find((node) => node.nodeName === "head");
  const scripts = [];
  const styles = [];
  const preloads = [];
  for (const node of head?.childNodes ?? []) {
    const attributes = new Map(
      node.attrs?.map(({ name, value }) => [name, value])
    );
    if (node.nodeName === "script" && attributes.get("type") === "module") {
      scripts.push(attributes.get("src"));
    }
    if (node.nodeName === "link" && attributes.get("rel") === "stylesheet") {
      styles.push(attributes.get("href"));
    }
    if (node.nodeName === "link" && attributes.get("rel") === "modulepreload") {
      preloads.push(attributes.get("href"));
    }
  }
  if (!scripts.length || !styles.length) {
    throw new Error("Packaged renderer HTML requires a script and stylesheet");
  }
  for (const url of [...scripts, ...styles, ...preloads]) {
    if (
      typeof url !== "string" ||
      !/^\/assets\/[a-z\d_.-]+\.(?:js|css)$/i.test(url) ||
      !emitted.has(url.slice(1))
    ) {
      throw new Error(`Invalid renderer HTML asset: ${JSON.stringify(url)}`);
    }
  }

  const staged = json(".vite/workbench-assets.json");
  if (!Array.isArray(staged)) throw new Error("Invalid workbench asset list");
  for (const asset of staged) file(asset);
  for (const asset of [
    "assets/grida_canvas_wasm.wasm",
    "assets/pdf.worker.min.mjs",
    templateIndex,
  ]) {
    file(asset);
  }
  const templates = json(templateIndex);
  if (!Array.isArray(templates) || templates.length === 0) {
    throw new Error("Packaged slide templates index is empty or invalid");
  }
  for (const template of templates) {
    if (
      typeof template !== "string" ||
      !/^[a-z\d_-]+\.canvas\.zip$/i.test(template)
    ) {
      throw new Error(
        `Invalid packaged slide template: ${JSON.stringify(template)}`
      );
    }
    file(`${templateRoot}/${template}`);
  }

  for (const asset of emitted) {
    if (!/\.(?:m?js|css)$/.test(asset)) continue;
    const contents = read(asset);
    // The renderer gets resolved routes. The release documents belong to Main
    // and the sidecar, even when a picker imports shared adapter policy.
    if (/grida\.co\/schemas\/ai-(?:model-facts|agents)-v2\.json/.test(contents))
      throw new Error(`Models V2 data in renderer chunk: ${asset}`);
    for (const [, name] of contents.matchAll(localAssetUrl)) {
      file(name);
    }
  }
}
