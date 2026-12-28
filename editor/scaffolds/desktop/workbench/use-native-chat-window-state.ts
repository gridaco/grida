"use client";

import { WorkspaceChatHost } from "./workspace-chat-host";
import { useContext, useEffect, useState } from "react";
import { useDesktopBridge } from "@/lib/desktop/bridge";
import type { NativeChatWindowState } from "@grida/desktop-bridge";

const docked: NativeChatWindowState = { poppedOut: false, canReturn: false };

export function useNativeChatWindowState(enabled = true) {
  const host = useContext(WorkspaceChatHost);
  const native = useChatWindowState(useDesktopBridge()?.nativeChat, enabled);
  const other = useChatWindowState(host?.placement, !!host && enabled);
  if (!host) return native;
  if (other.poppedOut) return other;
  return { ...native, known: native.known && other.known };
}

/** Subscribe first so a live transfer always wins over an older snapshot. */
export function useChatWindowState(
  chat:
    | {
        getWindowState?(): Promise<NativeChatWindowState>;
        onWindowStateChange?(
          listener: (next: NativeChatWindowState) => void
        ): () => void;
      }
    | undefined,
  enabled = true
) {
  const [state, setState] = useState<NativeChatWindowState>();

  useEffect(() => {
    if (!enabled || !chat?.getWindowState || !chat.onWindowStateChange) return;
    let active = true;
    let receivedUpdate = false;
    const unsubscribe = chat.onWindowStateChange((next) => {
      receivedUpdate = true;
      if (active) setState(next);
    });
    void chat
      .getWindowState()
      .then((initial) => {
        if (active && !receivedUpdate) setState(initial);
      })
      .catch(() => {});
    return () => {
      active = false;
      unsubscribe();
    };
  }, [chat, enabled]);

  return { ...(state ?? docked), known: state !== undefined };
}
