import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { filmEditorAliases } from "../film-extension.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const filename = path.join(root, "tsconfig.json");
const { config, error } = ts.readConfigFile(filename, ts.sys.readFile);
const checkout = process.env.GRIDA_FX_CHECKOUT;

if (!error && checkout !== undefined) {
  if (!path.isAbsolute(checkout)) {
    throw new Error("GRIDA_FX_CHECKOUT must be an absolute FX checkout path");
  }
  const sdk = path.join(
    fs.realpathSync(checkout),
    "js",
    "fx",
    "dist",
    "index.d.ts"
  );
  if (!fs.existsSync(sdk)) {
    throw new Error(`Build the local FX SDK first. Missing ${sdk}`);
  }
  config.compilerOptions.paths["@grida/fx"] = [sdk];
}

const diagnostics = error ? [error] : await check(config);
if (diagnostics.length) {
  console.error(
    ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getCanonicalFileName: (file) => file,
      getNewLine: () => ts.sys.newLine,
    })
  );
  process.exitCode = 1;
}

async function check(project) {
  const aliases = Object.entries(await filmEditorAliases("development"));
  const parsed = ts.parseJsonConfigFileContent(
    project,
    ts.sys,
    root,
    { noEmit: true },
    aliases.length ? undefined : filename
  );
  if (parsed.errors.length) return parsed.errors;
  if (aliases.length) {
    // A checkout supplies .ts sources outside Grida. This no-emit check
    // needs no output layout. Resolve the SDK's Electron peer from Desktop.
    const options = parsed.options;
    delete options.rootDir;
    delete options.outDir;
    options.allowImportingTsExtensions = true;
    options.paths.electron = ["./node_modules/electron"];
    for (const [name, file] of aliases) options.paths[name] = [file];
  }
  return ts.getPreEmitDiagnostics(
    ts.createProgram(parsed.fileNames, parsed.options)
  );
}
