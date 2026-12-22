// GRIDA-SEC-004 — pair the verified SDK with its engine.
import type { NativeCommandRuntime } from "../../src/main/native-command-runtime";
import { sitePackages, versions } from "../layout.mjs";

type Command = NativeCommandRuntime.Command;

// The SDK wheel reuses the installed engine. A checkout may select a different
// engine, in which case omit only its SDK and metadata from the projection.
export function withCompatibleFx(python: Command, version?: string): Command {
  if (version === versions.grida) return python;
  return {
    ...python,
    files: python.files?.filter(
      ({ relativePath }) =>
        !relativePath.startsWith(sitePackages + "grida/") &&
        !relativePath.startsWith(
          sitePackages + "grida-" + versions.grida + ".dist-info/"
        )
    ),
  };
}
