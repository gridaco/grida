// GRIDA-SEC-004 / GRIDA-SEC-005 — Main owns window and account authority.
import type { BrowserWindow } from "electron";
import type { DesktopBrowserTools } from "./desktop-browser-tools";
import type { DesktopPreferences } from "./desktop-preferences";
import type { DesktopProfile } from "./desktop-profile";
import type { DesktopProjects } from "./desktop-projects";
import type { createDesktopArchives } from "./native-desktop-archives";
import type { createDesktopChatCatalog } from "./native-desktop-chat-catalog";

/** The same admission decision guards IPC, pop-outs and notification returns. */
export type LocalAgentHost = {
  profile: DesktopProfile;
  preferences: DesktopPreferences;
  navigation: {
    can_open(): boolean;
    register(window: BrowserWindow): boolean;
    admits(window: BrowserWindow): boolean;
  };
  projects?: Pick<DesktopProjects, "open">;
  catalog: ReturnType<typeof createDesktopChatCatalog>;
  archives: ReturnType<typeof createDesktopArchives>;
  onboarding(window: BrowserWindow): boolean;
  openAgentSettings(): void | Promise<void>;
  subject(): string | undefined;
  followUp(): "queue" | "steer";
  browserTools(): DesktopBrowserTools | undefined;
};

/** Revoke access synchronously, then await all owned processes on teardown. */
export type DesktopLocalAgents = {
  ownsPopup(window: BrowserWindow): boolean;
  focusGrida(window: BrowserWindow, id: string, valid: () => boolean): void;
  forget(id: string, removal: Promise<void>): Promise<void>;
  clear(): Promise<void>;
  close(): Promise<void>;
};
