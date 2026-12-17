"use client";

import { useEffect, useSyncExternalStore } from "react";
import { chatgpt, getDesktopBridge } from "./bridge";
import {
  peek,
  refresh,
  subscribe,
  type ChatGptSubscriptionState,
} from "./chatgpt-subscription";

const SERVER_SNAPSHOT: ChatGptSubscriptionState = { kind: "unsupported" };

/** Thin React edge over the shared, testable subscription-status store. */
export function useChatGptSubscription(): ChatGptSubscriptionState {
  const state = useSyncExternalStore(subscribe, peek, () => SERVER_SNAPSHOT);
  useEffect(() => {
    const bridge = getDesktopBridge()?.chatgpt;
    if (bridge?.onChange) {
      void refresh();
      return chatgpt.observeConnection(bridge, ({ phase }, initial) => {
        if (!initial && phase !== "checking")
          void refresh({ connectionChanged: true });
      });
    }
    const refreshStatus = () => {
      void refresh();
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refreshStatus();
    };

    refreshStatus();
    // Older Desktop builds can re-read status when Settings loses focus.
    window.addEventListener("focus", refreshStatus);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.removeEventListener("focus", refreshStatus);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, []);
  return state;
}
