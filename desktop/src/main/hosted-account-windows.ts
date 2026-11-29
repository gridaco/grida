// GRIDA-SEC-005 — fixed hosted account documents use the existing cookie jar.
import { BrowserWindow, session } from "electron";

const ONBOARDING_KEY = "grida.desktop.onboarding.completed.v1";
const ONBOARDING_PATH = "/desktop/auth/migrate-onboarding";
const ACCOUNT_PATH = "/account";

export class HostedAccountWindows {
  readonly #origin: string;
  #account?: BrowserWindow;

  constructor(baseUrl: string) {
    this.#origin = new URL(baseUrl).origin;
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.setPermissionRequestHandler(
      (_contents, _permission, reply) => reply(false)
    );
    session.defaultSession.on("will-download", (event) =>
      event.preventDefault()
    );
  }

  async readLegacyOnboarding(): Promise<boolean> {
    const window = this.#window();
    try {
      await window.loadURL(this.#origin + ONBOARDING_PATH);
      if (!this.#matches(window.webContents.getURL(), ONBOARDING_PATH))
        throw new Error("Could not read the old onboarding preference");
      return (
        (await window.webContents.executeJavaScript(
          `localStorage.getItem(${JSON.stringify(ONBOARDING_KEY)}) === "1"`
        )) === true
      );
    } finally {
      if (!window.isDestroyed()) window.destroy();
    }
  }

  async open(stillAdmitted: () => boolean): Promise<void> {
    if (!stillAdmitted()) throw new Error("Grida Account is unavailable");
    if (this.#account && !this.#account.isDestroyed()) {
      if (this.#account.isMinimized()) this.#account.restore();
      this.#account.focus();
      return;
    }
    const window = this.#window();
    this.#account = window;
    window.once("closed", () => {
      if (this.#account === window) this.#account = undefined;
    });
    try {
      await window.loadURL(this.#origin + ACCOUNT_PATH);
      if (
        !stillAdmitted() ||
        !this.#matches(window.webContents.getURL(), ACCOUNT_PATH)
      )
        throw new Error();
      window.show();
    } catch {
      if (!window.isDestroyed()) window.destroy();
      throw new Error("Grida Account is unavailable");
    }
  }

  closeAccount(): void {
    if (this.#account && !this.#account.isDestroyed()) this.#account.destroy();
  }

  #window(): BrowserWindow {
    const window = new BrowserWindow({
      show: false,
      title: "Grida Account",
      width: 640,
      height: 640,
      webPreferences: {
        session: session.defaultSession,
        nodeIntegration: false,
        sandbox: true,
        contextIsolation: true,
        webviewTag: false,
      },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.on("will-redirect", (event) => event.preventDefault());
    return window;
  }

  #matches(raw: string, path: string): boolean {
    const url = URL.parse(raw);
    return (
      !!url &&
      url.origin === this.#origin &&
      url.pathname === path &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  }
}
