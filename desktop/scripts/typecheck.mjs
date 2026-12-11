import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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

const diagnostics = error ? [error] : check(config);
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

function check(project) {
  const parsed = ts.parseJsonConfigFileContent(
    project,
    ts.sys,
    root,
    { noEmit: true },
    filename
  );
  if (parsed.errors.length) return parsed.errors;
  return ts.getPreEmitDiagnostics(
    ts.createProgram(parsed.fileNames, parsed.options)
  );
}
