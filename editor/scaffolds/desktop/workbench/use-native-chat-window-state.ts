"use client";

import { useEffect, useState } from "react";
import { useDesktopBridge } from "@/lib/desktop/bridge";
import type { NativeChatWindowState } from "@grida/desktop-bridge";

const docked: NativeChatWindowState = { poppedOut: false, canReturn: false };

export function useNativeChatWindowState(enabled = true) {
  const chat = useDesktopBridge()?.nativeChat;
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
