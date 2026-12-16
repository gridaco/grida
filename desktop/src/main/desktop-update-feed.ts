import {
  DesktopCompatibility,
  type DesktopUpdateStatus,
} from "@grida/desktop-bridge";
import type { AutoUpdater } from "electron";

/** Main's single owner for checks against the existing Electron release feed. */
export class DesktopUpdateFeed {
  #updater: AutoUpdater;
  #installed: string;
  #active?: PromiseWithResolvers<DesktopUpdateFeed.Result> & {
    startedAt: number;
  };
  #status: DesktopUpdateStatus = { kind: "idle" };
  #listeners = new Set<() => void>();
  #configured = false;

  constructor(
    updater: AutoUpdater,
    installed: string,
    platform: NodeJS.Platform,
    arch: string
  ) {
    this.#updater = updater;
    this.#installed = installed;
    updater.on("update-available", () => {
      if (this.#active) this.#setStatus({ kind: "downloading" });
    });
    updater.on("error", () => this.#finish({ kind: "unavailable" }));
    updater.on("update-not-available", () => this.#finish({ kind: "current" }));
    updater.on("update-downloaded", (_event, _notes, releaseName) => {
      // The GitHub release assembler names releases v<version>. Squirrel
      // Windows supplies the package version without the v prefix.
      const version = releaseName?.replace(/^v/, "");
      if (
        !version ||
        !DesktopCompatibility.releaseUrl(version) ||
        DesktopCompatibility.compare(version, this.#installed) !== 1
      ) {
        this.#setStatus({ kind: "idle" });
        this.#finish({ kind: "unavailable" });
        return;
      }
      this.#setStatus({ kind: "ready", version });
      this.#finish({ kind: "downloaded", version });
    });
    try {
      updater.setFeedURL({
        url: `https://update.electronjs.org/gridaco/grida/${platform}-${arch}/${encodeURIComponent(installed)}`,
        headers: { "User-Agent": `Grida Desktop/${installed}` },
      });
      this.#configured = true;
    } catch {
      // The verified installer remains available when native setup fails.
    }
  }

  get status(): DesktopUpdateStatus {
    return this.#status;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #setStatus(status: DesktopUpdateStatus): void {
    if (status.kind === this.#status.kind && status.kind !== "ready") return;
    this.#status = status;
    for (const listener of this.#listeners) listener();
  }

  get checkElapsedMs(): number {
    return this.#active ? performance.now() - this.#active.startedAt : 0;
  }

  check(minimumVersion?: string): Promise<DesktopUpdateFeed.Result> {
    if (this.#active) return this.#active.promise;
    if (!this.#configured) return Promise.resolve({ kind: "unavailable" });
    if (this.#status.kind === "ready") {
      const downloaded = this.#status.version;
      const order = minimumVersion
        ? DesktopCompatibility.compare(downloaded, minimumVersion)
        : 0;
      if (order !== null && order >= 0) {
        return Promise.resolve({ kind: "downloaded", version: downloaded });
      }
    }

    // The native updater can replace its pending installer during this check.
    // Only a fresh download event can identify what is ready to install.
    this.#setStatus({ kind: "idle" });
    const active = {
      ...Promise.withResolvers<DesktopUpdateFeed.Result>(),
      startedAt: performance.now(),
    };
    this.#active = active;
    try {
      this.#updater.checkForUpdates();
    } catch {
      this.#finish({ kind: "unavailable" });
    }
    return active.promise;
  }

  install(expectedVersion: string, onFailure: () => void): void {
    if (
      this.#status.kind !== "ready" ||
      this.#status.version !== expectedVersion
    ) {
      onFailure();
      return;
    }
    let failed = false;
    const fail = () => {
      if (failed) return;
      failed = true;
      this.#updater.off("error", fail);
      onFailure();
    };
    this.#updater.once("error", fail);
    try {
      this.#updater.quitAndInstall();
    } catch {
      fail();
    }
  }

  #finish(result: DesktopUpdateFeed.Result): void {
    const active = this.#active;
    this.#active = undefined;
    if (this.#status.kind === "downloading") this.#setStatus({ kind: "idle" });
    active?.resolve(result);
  }
}

export namespace DesktopUpdateFeed {
  export type Result =
    | { kind: "current" | "unavailable" }
    | { kind: "downloaded"; version: string };
}
