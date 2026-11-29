// GRIDA-SEC-004 / GRIDA-SEC-005 — one-time copy of scoped Desktop renderer data.
import { BrowserWindow, session, type Session } from "electron";
import { bundledRendererSession } from "./bundled-renderer";
import {
  BUNDLED_RENDERER_BASE_URL,
  BUNDLED_RENDERER_MIGRATION_PATH,
} from "./bundled-renderer-origin";
import migrationWorld from "./renderer-draft-migration-world.js?raw";

const hostedPath = "/desktop/auth/migrate-onboarding";
const migrationWorldId = 1001;
const chunkSize = 128 * 1024;

type Inventory = { local: string[]; rows: string[] };
type Row = {
  tree: unknown;
  binaries: Array<{
    size: number;
    file?: { name: string; type: string; lastModified: number };
  }>;
};

class MigrationWindow {
  readonly #window: BrowserWindow;
  readonly #url: string;

  constructor(url: string, browserSession: Session) {
    this.#url = url;
    this.#window = new BrowserWindow({
      show: false,
      webPreferences: {
        session: browserSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        disableDialogs: true,
      },
    });
    const contents = this.#window.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-frame-navigate", (event) => event.preventDefault());
    contents.on("will-redirect", (event) => event.preventDefault());
  }

  async open(source: boolean): Promise<void> {
    await this.#bounded(this.#window.loadURL(this.#url));
    if (
      (await this.#evaluate<boolean>(
        `${migrationWorld}\nglobalThis.gridaRendererDraftMigration(${JSON.stringify({ source, chunkSize })})`
      )) !== true
    )
      throw new Error("The Desktop migration document was unavailable");
  }

  call<T>(method: string, ...args: unknown[]): Promise<T> {
    return this.#evaluate(
      `globalThis.gridaRendererDraftMigration.${method}(...${JSON.stringify(args)})`
    );
  }

  close(): void {
    if (!this.#window.isDestroyed()) this.#window.destroy();
  }

  async #evaluate<T>(code: string): Promise<T> {
    const contents = this.#window.webContents;
    if (contents.getURL() !== this.#url)
      throw new Error("The Desktop migration document changed");
    const value = await this.#bounded(
      contents.executeJavaScriptInIsolatedWorld(migrationWorldId, [{ code }])
    );
    if (contents.getURL() !== this.#url)
      throw new Error("The Desktop migration document changed");
    return value as T;
  }

  async #bounded<T>(operation: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Reading saved Desktop work timed out")),
            15_000
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Run after account admission and before any bundled composer can start. */
export async function migrateHostedRendererDrafts(
  hostedBaseUrl: string
): Promise<void> {
  const targetSession = bundledRendererSession();
  const target = new MigrationWindow(
    BUNDLED_RENDERER_BASE_URL + BUNDLED_RENDERER_MIGRATION_PATH,
    targetSession
  );
  let source: MigrationWindow | undefined;
  try {
    await target.open(false);
    if (await target.call<boolean>("complete")) return;

    source = new MigrationWindow(
      new URL(hostedPath, hostedBaseUrl).href,
      session.defaultSession
    );
    await source.open(true);
    const { local, rows } = await source.call<Inventory>("inventory");
    for (const key of rows) {
      if (await target.call<boolean>("hasRow", key)) continue;
      const row = await source.call<Row | null>("readRow", key);
      // Rows with unsupported values stay intact in the hosted store.
      if (row === null) continue;
      await target.call("beginRow", row);
      for (const [index, { size }] of row.binaries.entries()) {
        for (let offset = 0; offset < size; offset += chunkSize) {
          const data = await source.call<string>("readChunk", index, offset);
          await target.call("appendChunk", index, data);
        }
      }
      await target.call("commitRow", key);
    }
    for (const key of local) {
      const value = await source.call<string | null>("readLocal", key);
      await target.call("writeLocal", key, value);
    }
    await target.call("finish");
    targetSession.flushStorageData();
  } catch {
    throw new Error("Could not migrate saved Desktop work");
  } finally {
    source?.close();
    target.close();
  }
}
