import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it.skipIf(process.platform === "win32")(
  "reuses the standard editor for regular and hot starts and keeps the isolated workspace independent",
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
        `#!/bin/sh
for arg do url="$arg"; done
echo "$url" >> "$TMPDIR/urls"
printf '{"user":null}\\n200'
`,
        { mode: 0o755 }
      );
      writeFileSync(path.join(root, "supabase"), "#!/bin/sh\nexit 1\n", {
        mode: 0o755,
      });
      writeFileSync(
        path.join(root, "pnpm"),
        '#!/bin/sh\necho "pnpm $* ${GRIDA_DESKTOP_LOCAL_AGENTS:-off} ${GRIDA_DESKTOP_RENDERER_HOT:-off}"\n',
        { mode: 0o755 }
      );
      const launch = (...args: string[]) =>
        execFileSync("bash", [run, ...args], {
          encoding: "utf8",
          stdio: "pipe",
          env: {
            TMPDIR: root,
            PATH: [root, process.env.PATH].join(path.delimiter),
          },
        })
          .split("\n")
          .filter((line) => line.startsWith("pnpm "));
      expect(launch()).toEqual(["pnpm --dir desktop dev off 0"]);
      expect(launch("hot")).toEqual(["pnpm --dir desktop dev off 1"]);
      expect(launch("agents")).toEqual(["pnpm --dir desktop dev:acp off off"]);
      expect(() => launch("home")).toThrow("Usage: just desktop [hot|agents]");
      const urls = () =>
        readFileSync(path.join(root, "urls"), "utf8").trim().split("\n");
      const account = "http://localhost:3000/desktop/auth/me";
      expect(urls()).toEqual([account, account]);
      mkdirSync(path.join(root, "editor"));
      writeFileSync(
        path.join(root, "editor", ".env.local"),
        "NEXT_PUBLIC_GRIDA_USE_INSIDERS_AUTH=1\nNEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321\n"
      );
      expect(launch("")).toEqual(["pnpm --dir desktop dev off 0"]);
      const health = "http://127.0.0.1:54321/auth/v1/health";
      expect(urls()).toEqual([account, account, health, account]);
      writeFileSync(
        path.join(root, "editor", ".env.development.local"),
        "NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:55421\n"
      );
      expect(launch("hot")).toEqual(["pnpm --dir desktop dev off 1"]);
      expect(urls()).toEqual([account, account, health, account, account]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);
