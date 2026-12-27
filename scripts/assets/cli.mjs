#!/usr/bin/env node
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SiteAssets } from "./site-assets.mjs";

const USAGE = `Usage:
  node scripts/assets/cli.mjs push                Host every file the web app still serves itself
  node scripts/assets/cli.mjs push <name> <file>  Host a file, for example: push home/reel reel.mp4
  node scripts/assets/cli.mjs check               Download every hosted file and compare it
  node scripts/assets/cli.mjs list                Print what each name means`;

const run = promisify(execFile);
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);
const bucket = process.env.GRIDA_ASSETS_BUCKET ?? "grida-assets";
const assets = new SiteAssets({
  origin: "https://assets.grida.co",
  manifest: path.join(root, "editor/www/assets.json"),
  served: path.join(root, "editor/public"),
  kept: path.join(root, ".artifacts/assets"),
  // The Tigris CLI holds the sign-in, so no key is needed here or in CI.
  put: async (key, file, type) => {
    // Uploads are marked private unless told otherwise, even in a public bucket.
    const options = `--access public --content-type ${type}`.split(" ");
    const cache = ["--cache-control", "public, max-age=31536000, immutable"];
    const upload = ["objects", "put", bucket, key, file];
    await run("tigris", upload.concat(options, cache));
  },
});

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "push" && (args.length === 0 || args.length === 2)) {
    const files = args.length ? [args] : await assets.local();
    for (const [name, file] of files) {
      const { url } = await assets.push(name, file);
      console.log(`${name}  ${url}`);
    }
    if (!files.length) console.log("Every file is hosted already.");
  } else if (command === "check" && !args.length) {
    const { hosted, problems } = await assets.check();
    for (const [name, problem] of problems)
      console.error(`${name}: ${problem}`);
    if (problems.length) process.exitCode = 1;
    else console.log(`${hosted} hosted files, all there and unchanged.`);
  } else if (command === "list" && !args.length) {
    for (const [name, { url }] of Object.entries(await assets.read()))
      console.log(`${name}  ${url}`);
  } else {
    console.error(USAGE);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.stderr?.trim() || error.message);
  process.exitCode = 1;
}
