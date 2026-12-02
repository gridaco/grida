import fs from "node:fs";
import path from "node:path";

function findPackageDir(root, fromDir, name) {
  const relativeDir = path.relative(root, fromDir);
  if (
    relativeDir === ".." ||
    relativeDir.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeDir)
  ) {
    return undefined;
  }
  let dir = path.join(root, relativeDir);
  for (;;) {
    const candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    if (dir === root) return undefined;
    dir = path.dirname(dir);
  }
}

/** Walk the installed production tree within one Desktop source or archive. */
export function runtimePackages(root, roots) {
  // Forge's TypeScript loader can supply Windows paths with forward slashes.
  const packageRoot = path.resolve(root);
  const packages = new Set();
  const missing = [];

  function visit({ name, from, requiredBy, optional = false }) {
    const dir = findPackageDir(packageRoot, from, name);
    if (!dir) {
      if (!optional) missing.push({ spec: name, requiredBy });
      return;
    }
    if (packages.has(dir)) return;
    packages.add(dir);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8")
    );
    const optionalDependencies = manifest.optionalDependencies ?? {};
    for (const dependency of Object.keys({
      ...manifest.dependencies,
      ...optionalDependencies,
    })) {
      visit({
        name: dependency,
        from: dir,
        requiredBy: name,
        optional: Object.hasOwn(optionalDependencies, dependency),
      });
    }
  }

  for (const entry of roots) visit(entry);
  return { packages, missing };
}

export function runtimePackageFilter(root, dependencies) {
  const { packages, missing } = runtimePackages(
    root,
    Object.keys(dependencies).map((name) => ({
      name,
      from: root,
      requiredBy: "Desktop",
    }))
  );
  if (missing.length) {
    const modules = missing.map(
      ({ spec, requiredBy }) => `${spec} (needed by ${requiredBy})`
    );
    throw new Error(
      `Desktop runtime packages are missing: ${modules.join(", ")}`
    );
  }

  const included = new Set();
  for (const directory of packages) {
    const relative = path.relative(root, directory).split(path.sep).join("/");
    for (
      let parent = relative;
      parent !== ".";
      parent = path.posix.dirname(parent)
    ) {
      included.add(`/${parent}`);
    }
  }
  return (file) => {
    // Select the innermost node_modules entry, including scope directories
    // and nested dependencies that a hoisted tree may still need.
    const segments = file.split("/");
    const modules = segments.lastIndexOf("node_modules");
    if (modules < 0) return false;
    const packageSegments = segments[modules + 1]?.startsWith("@") ? 2 : 1;
    return included.has(
      segments.slice(0, modules + 1 + packageSegments).join("/")
    );
  };
}
