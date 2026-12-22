// GRIDA-SEC-004 — Forge and Main admit the same closed, relocatable runtime.
import lock from "./distribution/lock.json" with { type: "json" };

export const { versions } = lock;
export const minor = versions.python.split(".").slice(0, 2).join(".");
export const interpreter = "bin/python" + minor;
export const installer = "bin/uv";
export const sitePackages = "lib/python" + minor + "/site-packages/";
export const standardLibrary = "lib/python" + minor.replace(".", "") + ".zip";
export const required = [
  interpreter,
  installer,
  standardLibrary,
  sitePackages + "sitecustomize.py",
  sitePackages + "grida_packages.py",
];

export function isNativeCode(relative) {
  return (
    relative === interpreter ||
    relative === installer ||
    /\.(dylib|so)$/.test(relative)
  );
}

/** @returns {Map<string, string>} Verified relative paths and expected SHA-256 digests. */
export function validateInventory(data, platform, arch) {
  if (
    data?.platform !== platform ||
    data.arch !== arch ||
    data.version !== versions.python ||
    !Array.isArray(data.files) ||
    data.files.length > 4096
  )
    throw new Error("Invalid Desktop Python inventory");
  const files = new Map();
  for (const item of data.files) {
    const name = item?.path;
    if (
      typeof name !== "string" ||
      (name !== interpreter &&
        name !== installer &&
        (!/^lib(?:\/(?:[a-zA-Z0-9_][a-zA-Z0-9._+-]*|\.dylibs))+$/.test(name) ||
          name.endsWith(".pth"))) ||
      files.has(name) ||
      typeof item.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(item.sha256)
    )
      throw new Error("Invalid Desktop Python file");
    files.set(name, item.sha256);
  }
  if (!required.every((name) => files.has(name)))
    throw new Error("Incomplete Desktop Python runtime");
  return files;
}
