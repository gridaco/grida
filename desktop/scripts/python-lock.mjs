// Refresh only when adopting a reviewed CPython build, uv or SDK release.
// node desktop/scripts/python-lock.mjs 3.15.3 20261215 0.14.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import desktop from "../package.json" with { type: "json" };

const [python, build, uv] = process.argv.slice(2);
assert(
  /^3\.\d+\.\d+$/.test(python) && /^\d{8}$/.test(build),
  "Expected a stable Python version and python-build-standalone date"
);
assert(/^\d+\.\d+\.\d+$/.test(uv), "Expected a stable uv version");
const grida = desktop.devDependencies["@grida/fx"];
const libnothing = desktop.devDependencies.libnothing;
const abi = "cp" + python.split(".").slice(0, 2).join("");

async function metadata(url) {
  const response = await fetch(url);
  assert(response.ok, `Cannot read ${url}: ${response.status}`);
  return response.json();
}

async function wheelRelease(name, version) {
  const release = await metadata(
    `https://pypi.org/pypi/${name}/${version}/json`
  );
  assert.equal(release.info.version, version);
  // Fail on new runtime dependencies until the offline inventory is reviewed.
  const dependencies = (release.info.requires_dist ?? []).filter(
    (d) => !/; extra == "/.test(d)
  );
  if (name === "grida")
    assert.match(dependencies.join(","), /^pillow==\d+\.\d+\.\d+$/);
  else assert.deepEqual(dependencies, []);
  return release;
}

function wheel(release, suffix) {
  const matches = release.urls.filter(
    (file) => !file.yanked && file.filename.endsWith(suffix + ".whl")
  );
  assert.equal(matches.length, 1, `Expected one wheel for ${suffix}`);
  const [{ url, digests }] = matches;
  return { url, sha256: digests.sha256 };
}

const [runtime, fx, nothing, installer] = await Promise.all([
  metadata(
    `https://api.github.com/repos/astral-sh/python-build-standalone/releases/tags/${build}`
  ),
  wheelRelease("grida", grida),
  wheelRelease("libnothing", libnothing),
  wheelRelease("uv", uv),
]);
const pillow = fx.info.requires_dist
  .find((d) => d.startsWith("pillow=="))
  .split("==")[1];
const imaging = await wheelRelease("pillow", pillow);
const targets = {};
for (const [target, triple, tag] of [
  ["darwin-arm64", "aarch64-apple-darwin", "macosx_11_0_arm64"],
  ["darwin-x64", "x86_64-apple-darwin", "macosx_10_12_x86_64"],
  ["linux-arm64", "aarch64-unknown-linux-gnu", "manylinux_2_28_aarch64"],
  ["linux-x64", "x86_64-unknown-linux-gnu", "manylinux_2_28_x86_64"],
]) {
  const filename = `cpython-${python}+${build}-${triple}-install_only_stripped.tar.gz`;
  const asset = runtime.assets.find((item) => item.name === filename);
  assert(asset, `Missing ${filename}`);
  assert.match(asset.digest, /^sha256:[a-f0-9]{64}$/);
  const imagingTag = tag
    .replace("10_12", "10_15")
    .replace(/^manylinux_2_28_(.*)$/, "manylinux_2_27_$1.manylinux_2_28_$1");
  const uvTag =
    target === "linux-x64" ? "manylinux2014_x86_64.manylinux_2_17_x86_64" : tag;
  targets[target] = {
    python: { url: asset.browser_download_url, sha256: asset.digest.slice(7) },
    uv: wheel(installer, `-py3-none-${uvTag}`),
    grida: wheel(fx, `-py3-none-${tag}`),
    pillow: wheel(imaging, `-${abi}-${abi}-${imagingTag}`),
  };
}
// install_only_stripped omits the standalone project's dependency notices.
const url = `https://codeload.github.com/astral-sh/python-build-standalone/tar.gz/refs/tags/${build}`;
const source = await fetch(url);
assert(source.ok, `Cannot read ${url}: ${source.status}`);
const sha256 = createHash("sha256")
  .update(new Uint8Array(await source.arrayBuffer()))
  .digest("hex");
const lock = {
  versions: { python, grida, libnothing, pillow },
  uv,
  libnothing: wheel(nothing, "-py3-none-any"),
  notices: { url, sha256 },
  targets,
};
fs.writeFileSync(
  new URL("./python.lock.json", import.meta.url),
  JSON.stringify(lock, null, 2) + "\n"
);
