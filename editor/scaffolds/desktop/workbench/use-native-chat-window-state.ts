"use client";

import { useEffect, useState } from "react";
import { useDesktopBridge } from "@/lib/desktop/bridge";

const docked = { poppedOut: false, canReturn: false };

export function useNativeChatWindowState() {
  const chat = useDesktopBridge()?.nativeChat;
  const [state, setState] = useState(docked);

  useEffect(() => {
    if (!chat?.getWindowState || !chat.onWindowStateChange) return;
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
  }, [chat]);

  return state;
}
