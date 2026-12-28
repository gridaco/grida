"use client";

import { createContext, type ComponentType } from "react";
import type { AgentPaneProps } from "./agent-pane";
import type { DesktopNativeChat } from "@grida/desktop-bridge";

/** A workspace and its Videos editor share the same pane and placement owner.
 * Absent in Desktop builds without an additional chat host. */
export const WorkspaceChatHost = createContext<{
  Pane: ComponentType<AgentPaneProps>;
  placement: Pick<DesktopNativeChat, "getWindowState" | "onWindowStateChange">;
} | null>(null);
