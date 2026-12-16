import {
  DesktopCompatibility,
  type DesktopUpdateStatus,
} from "@grida/desktop-bridge";
import { DesktopUpdateFeed } from "./desktop-update-feed";
import { DesktopUpdateWindow } from "./desktop-update-window";

const SUPPORT_POLICY_TIMEOUT_MS = 5_000;
const INSTALLER_FALLBACK_MS = 45_000;
const UPDATE_TIMEOUT_MS = 10 * 60 * 1_000;
const CHECK_INTERVAL_MS = 10 * 60 * 1_000;
const RELEASES_URL = "https://github.com/gridaco/grida/releases/latest";
const REQUIRED_TITLE = "Update to continue";

/**
 * Enforces the hosted support floor and owns the user-visible updater.
 * See test/desktop-update-required.md for packaged-app verification.
 */
export class DesktopUpdates {
  #options: DesktopUpdates.Options;
  #window: DesktopUpdateWindow;
  #startup?: PromiseWithResolvers<boolean>;
  #foregroundCheck?: AbortController;
  #generation = 0;
  #open = false;
  #supportPolicy?: DesktopCompatibility.SupportPolicy;
  #downloadUrl?: string;
  #restartVersion?: string;
  #lastNotification?: string;
  #backgroundCheck = false;
  #timer?: NodeJS.Timeout;

  constructor(options: DesktopUpdates.Options) {
    this.#options = options;
    this.#window = new DesktopUpdateWindow(
      (action) => this.#action(action),
      () => this.#dismiss()
    );
  }

  admitStartup(): Promise<boolean> {
    if (this.#startup) return this.#startup.promise;
    this.#startup = Promise.withResolvers<boolean>();
    const startup = this.#startup;
    void this.#check("startup");
    return startup.promise;
  }

  checkFromMenu(): void {
    if (this.#foregroundCheck || this.#restartVersion) {
      if (this.#open) this.focus();
      else this.#showChecking();
      return;
    }
    // A download can finish after the user dismisses the progress window.
    const status = this.status;
    if (!this.#startup && status.kind === "ready") {
      this.#present({ kind: "downloaded", version: status.version });
      return;
    }
    this.focus();
    void this.#check("manual");
  }

  get status(): DesktopUpdateStatus {
    const status = this.#options.feed?.status;
    if (
      !status ||
      (status.kind === "ready" && this.#requiresUpdate(status.version))
    )
      return { kind: "idle" };
    return status;
  }

  onChange(listener: (status: DesktopUpdateStatus) => void): void {
    this.#options.feed?.onChange(() => listener(this.status));
  }

  /** Dismissing the window ends its observation, not the native download. */
  openFromHome(): void {
    const status = this.status;
    if (status.kind === "idle") return;
    if (this.#open) this.focus();
    if (this.#foregroundCheck || this.#restartVersion) return;
    if (status.kind === "ready") {
      this.#present({ kind: "downloaded", version: status.version });
    } else {
      void this.#check("join");
    }
  }

  focus(): void {
    this.#window.focus();
  }

  startBackgroundChecks(): void {
    if (!this.#options.feed || this.#timer) return;
    this.#timer = setInterval(
      () => void this.#notifyWhenDownloaded(),
      CHECK_INTERVAL_MS
    );
    this.#timer.unref();
    void this.#notifyWhenDownloaded();
  }

  stopBackgroundChecks(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #dismiss(): void {
    this.#generation++;
    this.#foregroundCheck?.abort();
    this.#foregroundCheck = undefined;
    this.#open = false;
    this.#downloadUrl = undefined;
    this.#restartVersion = undefined;
    this.#startup?.resolve(false);
    this.#startup = undefined;
  }

  #action(action: DesktopUpdateWindow.Action): void {
    switch (action) {
      case "retry":
        void this.#check("manual");
        break;
      case "restart":
        if (this.#restartVersion && this.#options.feed) {
          const feed = this.#options.feed;
          const downloadUrl = this.#downloadUrl;
          const version = this.#restartVersion;
          this.#options.restart(() =>
            feed.install(version, () =>
              this.#options.installFailed(downloadUrl)
            )
          );
        }
        break;
      case "download":
        if (this.#downloadUrl) {
          const generation = this.#generation;
          void this.#options.openExternal(this.#downloadUrl).catch(() => {
            if (generation !== this.#generation) return;
            this.#options.showError(
              "Couldn't open the installer page",
              "Try opening the installer again."
            );
          });
        }
        break;
    }
  }

  async #check(source: "startup" | "manual" | "join"): Promise<void> {
    if (this.#foregroundCheck) return;
    const check = new AbortController();
    this.#foregroundCheck = check;
    const { signal } = check;
    this.#generation++;
    this.#restartVersion = undefined;
    this.#downloadUrl = undefined;
    if (source === "manual") this.#showChecking();

    try {
      // Home reopens an active download with its original policy and deadlines.
      const policy =
        source === "join"
          ? this.#supportPolicy
          : await this.#fetchSupportPolicy(signal);
      if (signal.aborted) return;
      if (!policy) {
        this.#showCheckFailure(this.#policyReleaseDownload());
        return;
      }

      this.#supportPolicy = policy;
      const requiredVersion = this.#requiresUpdate(this.#options.version)
        ? policy.installerVersion
        : undefined;
      if (this.#startup && !requiredVersion) {
        const startup = this.#startup;
        this.#startup = undefined;
        this.#dismiss();
        this.#window.close();
        startup.resolve(true);
        return;
      }

      const feed = this.#options.feed;
      if (feed) {
        await this.#checkFeed(feed, requiredVersion, signal);
      } else if (requiredVersion) {
        this.#showInstaller(requiredVersion);
      } else {
        const result = await this.#checkLinuxRelease();
        if (signal.aborted) return;
        if (result.kind === "unavailable") {
          this.#showCheckFailure(this.#fallbackDownload());
        } else {
          this.#present(result);
        }
      }
    } finally {
      if (this.#foregroundCheck === check) this.#foregroundCheck = undefined;
    }
  }

  #showChecking(): void {
    void this.#show({ title: "Checking for updates…", busy: true });
  }

  #showCheckFailure(downloadUrl?: string): void {
    this.#downloadUrl = downloadUrl;
    void this.#show({
      title: "Couldn't check for updates",
      message: "Check your internet connection and try again.",
      action: "retry",
      installerLink: Boolean(downloadUrl),
    });
  }

  async #checkFeed(
    feed: DesktopUpdates.Feed,
    requiredVersion: string | undefined,
    signal: AbortSignal
  ): Promise<void> {
    const pending = feed.check(this.#supportPolicy?.minimumVersion);
    let elapsedMs = feed.checkElapsedMs;
    const showProgress = () => {
      const showInstaller = elapsedMs >= INSTALLER_FALLBACK_MS;
      this.#downloadUrl = showInstaller ? this.#fallbackDownload() : undefined;
      if (elapsedMs >= UPDATE_TIMEOUT_MS) {
        void this.#show({
          title: "Update is taking too long",
          message: requiredVersion
            ? `Install Grida Desktop ${requiredVersion} to continue.`
            : undefined,
          action: "download",
        });
        return;
      }
      void this.#show({
        title:
          feed.status.kind === "downloading"
            ? "Downloading update…"
            : "Checking for updates…",
        installerLink: showInstaller,
        busy: true,
      });
    };
    const unsubscribe = feed.onChange(() => {
      if (feed.status.kind === "downloading") showProgress();
    });
    showProgress();
    const timers = [INSTALLER_FALLBACK_MS, UPDATE_TIMEOUT_MS]
      .filter((deadline) => deadline > elapsedMs)
      .map((deadline) =>
        setTimeout(() => {
          elapsedMs = deadline;
          showProgress();
        }, deadline - elapsedMs).unref()
      );
    const stopObserving = () => {
      for (const timer of timers) clearTimeout(timer);
      unsubscribe();
    };
    signal.addEventListener("abort", stopObserving, { once: true });
    try {
      // Electron cannot cancel a check. A late compatible download can still install.
      const result = await pending;
      if (!signal.aborted) this.#present(result);
    } finally {
      signal.removeEventListener("abort", stopObserving);
      if (!signal.aborted) stopObserving();
    }
  }

  async #checkLinuxRelease(): Promise<DesktopUpdates.Result> {
    const version = await this.#options.linuxRelease?.();
    if (!version) return { kind: "unavailable" };
    return DesktopCompatibility.compare(version, this.#options.version) === 1
      ? { kind: "available", version }
      : { kind: "current" };
  }

  #present(result: DesktopUpdates.Result): void {
    const required = this.#requiresUpdate(this.#options.version);
    if (result.kind === "downloaded" && !this.#requiresUpdate(result.version)) {
      this.#lastNotification = result.version;
      this.#restartVersion = result.version;
      this.#downloadUrl = this.#fallbackDownload(result.version);
      void this.#show({
        title: "Update ready",
        message: `Grida Desktop ${result.version} is ready to install.`,
        action: "restart",
        installerLink: true,
      });
    } else if (result.kind === "available") {
      this.#showInstaller(result.version);
    } else if (result.kind === "current" && !required) {
      const installerVersion = this.#supportPolicy?.installerVersion;
      if (
        this.#options.feed &&
        installerVersion &&
        this.#policyReleaseDownload()
      ) {
        this.#showInstaller(installerVersion);
        return;
      }
      this.#downloadUrl = undefined;
      void this.#show({
        title: "Grida Desktop is up to date",
        message: `You’re running version ${this.#options.version}.`,
      });
    } else {
      this.#downloadUrl = this.#fallbackDownload();
      void this.#show({
        title: required ? REQUIRED_TITLE : "Couldn't check for updates",
        message:
          result.kind === "unavailable"
            ? "The automatic update failed."
            : "Automatic updates did not find a compatible version.",
        detail: required
          ? `Installed ${this.#options.version} · Required ${this.#supportPolicy?.minimumVersion}`
          : undefined,
        action: "retry",
        installerLink: true,
      });
    }
  }

  #showInstaller(version: string): void {
    this.#downloadUrl = this.#fallbackDownload(version);
    const required = this.#requiresUpdate(this.#options.version);
    void this.#show({
      title: required ? REQUIRED_TITLE : "Update available",
      message: `Install Grida Desktop ${version} to ${required ? "continue" : "update"}.`,
      detail: `Installed ${this.#options.version}`,
      action: "download",
    });
  }

  #fallbackDownload(version?: string): string {
    return (
      (version && DesktopCompatibility.releaseUrl(version)) ||
      this.#policyReleaseDownload() ||
      RELEASES_URL
    );
  }

  #requiresUpdate(version: string): boolean {
    const minimum = this.#supportPolicy?.minimumVersion;
    if (!minimum) return false;
    const order = DesktopCompatibility.compare(version, minimum);
    return order === null || order < 0;
  }

  #policyReleaseDownload(): string | undefined {
    const target = this.#supportPolicy?.installerVersion;
    if (!target) return undefined;
    const order = DesktopCompatibility.compare(target, this.#options.version);
    return order === 1 || order === null
      ? (DesktopCompatibility.releaseUrl(target) ?? undefined)
      : undefined;
  }

  async #notifyWhenDownloaded(): Promise<void> {
    if (this.#backgroundCheck || this.#open || !this.#options.feed) return;
    this.#backgroundCheck = true;
    try {
      const result = await this.#options.feed.check(
        this.#supportPolicy?.minimumVersion
      );
      if (
        this.#timer &&
        !this.#open &&
        result.kind === "downloaded" &&
        !this.#requiresUpdate(result.version) &&
        result.version !== this.#lastNotification
      ) {
        this.#present(result);
      }
    } finally {
      this.#backgroundCheck = false;
    }
  }

  async #show(view: DesktopUpdateWindow.View): Promise<void> {
    this.#open = true;
    const generation = this.#generation;
    try {
      await this.#window.show(view);
    } catch {
      if (generation !== this.#generation) return;
      this.#window.close();
      this.#options.showError(
        "Couldn't open the Grida update window",
        "Reopen Grida and try again."
      );
      this.#dismiss();
    }
  }

  async #fetchSupportPolicy(
    signal: AbortSignal
  ): Promise<DesktopCompatibility.SupportPolicy | null> {
    try {
      const response = await this.#options.requestSupportPolicy(
        new URL("/desktop/support-policy", this.#options.origin).href,
        AbortSignal.any([
          signal,
          AbortSignal.timeout(SUPPORT_POLICY_TIMEOUT_MS),
        ])
      );
      if (
        response.status !== 200 ||
        !response.headers.get("content-type")?.startsWith("application/json") ||
        !response.body
      ) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      return DesktopCompatibility.parseSupportPolicy(await response.json());
    } catch {
      return null;
    }
  }
}

export namespace DesktopUpdates {
  export type Options = {
    origin: string;
    version: string;
    requestSupportPolicy: (
      url: string,
      signal: AbortSignal
    ) => Promise<Response>;
    linuxRelease?: () => Promise<string | null>;
    openExternal: (url: string) => Promise<void>;
    restart: (install: () => void) => void;
    installFailed: (downloadUrl?: string) => void;
    showError: (title: string, message: string) => void;
    feed?: Feed;
  };
  export type Feed = Pick<
    DesktopUpdateFeed,
    "check" | "checkElapsedMs" | "install" | "onChange" | "status"
  >;
  export type Result =
    | DesktopUpdateFeed.Result
    | { kind: "available"; version: string };
}
