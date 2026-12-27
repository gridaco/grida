import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it.skipIf(process.platform === "win32")(
  "uses the running editor for Home and enables local agents only in its Forge process",
  () => {
    const root = mkdtempSync(path.join(tmpdir(), "desktop-local-"));
    try {
      const scripts = path.join(root, "scripts", "desktop-local");
      const run = path.join(scripts, "run.sh");
      mkdirSync(scripts, { recursive: true });
      mkdirSync(path.join(root, "node_modules"));
      copyFileSync(
        new URL("../../scripts/desktop-local/run.sh", import.meta.url),
        run
      );
      writeFileSync(
        path.join(root, "curl"),
        "#!/bin/sh\nprintf '{\"user\":null}\\n200'\n",
        { mode: 0o755 }
      );
      writeFileSync(
        path.join(root, "pnpm"),
        '#!/bin/sh\necho "pnpm $* ${GRIDA_DESKTOP_LOCAL_AGENTS:-off} ${GRIDA_DESKTOP_RENDERER_HOT:-off} ${GRIDA_DESKTOP_HOME_PORT:-default}"\n',
        { mode: 0o755 }
      );
      const launch = (mode: string) =>
        execFileSync("bash", [run, mode], {
          encoding: "utf8",
          env: {
            TMPDIR: root,
            PATH: [root, process.env.PATH].join(path.delimiter),
          },
        })
          .split("\n")
          .filter((line) => line.startsWith("pnpm "));
      expect(launch("home")).toEqual([
        "pnpm --dir desktop dev:acp --prepare-home off off default",
        "pnpm --dir desktop dev 1 0 3000",
      ]);
      expect(launch("agents")).toEqual([
        "pnpm --dir desktop dev:acp off off default",
      ]);
      mkdirSync(path.join(root, "editor"));
      writeFileSync(
        path.join(root, "editor", ".env.local"),
        "NEXT_PUBLIC_GRIDA_USE_INSIDERS_AUTH=1\n"
      );
      expect(launch("home")).toEqual([
        "pnpm --dir desktop dev:acp --prepare-home off off default",
        "pnpm --dir desktop dev 1 0 3041",
      ]);
      expect(launch("")).toEqual(["pnpm --dir desktop dev off 0 default"]);
      expect(launch("hot")).toEqual(["pnpm --dir desktop dev off 1 default"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);
