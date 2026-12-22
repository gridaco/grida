// GRIDA-SEC-004 — only CPython needs to load third-party native wheels.
// Neither it nor any other Python code needs Electron's JIT or device access.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { installer, interpreter, isNativeCode } from "../layout.mjs";

const directory = path.join(path.sep, "Resources", "managed-python") + path.sep;
const tools = new Map([
  [interpreter, ["com.apple.security.cs.disable-library-validation"]],
  [installer, []],
]);

function relative(file) {
  const index = file.lastIndexOf(directory);
  return index < 0
    ? undefined
    : file
        .slice(index + directory.length)
        .split(path.sep)
        .join("/");
}

export const pythonSigning = {
  // osx-sign also detects binary data such as the standard library ZIP.
  ignore(file) {
    const name = relative(file);
    return name !== undefined && !isNativeCode(name);
  },
  optionsForFile(file) {
    const name = relative(file);
    if (name !== undefined)
      return { hardenedRuntime: true, entitlements: tools.get(name) ?? [] };
  },
  verify(resources) {
    for (const [tool, keys] of tools) {
      const file = path.join(resources, "managed-python", tool);
      const plist = execFileSync("/usr/bin/codesign", [
        "--display",
        "--entitlements",
        "-",
        "--xml",
        file,
      ]);
      const entitlements = execFileSync(
        "/usr/bin/plutil",
        ["-convert", "json", "-o", "-", "-"],
        { input: plist, encoding: "utf8" }
      );
      assert.deepEqual(
        JSON.parse(entitlements),
        Object.fromEntries(keys.map((key) => [key, true])),
        "Unexpected signed entitlements for " + tool
      );
    }
  },
};
