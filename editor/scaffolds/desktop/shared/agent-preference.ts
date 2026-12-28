"use client";

import { useSyncExternalStore } from "react";
import type {
  AgentPreferenceSnapshot,
  AgentPreferencesBridge,
  ChatAgent,
} from "@/lib/agent-chat/acp-contract";

function bridge() {
  return typeof window === "undefined"
    ? undefined
    : (window as Window & { gridaAgentPreferences?: AgentPreferencesBridge })
        .gridaAgentPreferences;
}

export function getAgentSettingsOpener() {
  return bridge()?.open;
}

type Snapshot = AgentPreferenceSnapshot & {
  ready: boolean;
  error?: string;
};

/** One subscription per window. Main owns the saved choice. Neither a
 * stale refresh nor a missing installation can redirect a draft to Grida. */
class AgentPreferenceStore {
  private listeners = new Set<() => void>();
  private stop?: () => void;
  private revision = 0;
  private retry?: number;
  private snapshot: Snapshot;

  constructor(private readonly api?: AgentPreferencesBridge) {
    this.snapshot = { agent: "grida", agents: [], ready: !api };
  }

  read = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.api && this.listeners.size === 1) {
      this.stop = this.api.onChange(this.refresh);
      window.addEventListener("focus", this.refresh);
      document.addEventListener("visibilitychange", this.onVisibilityChange);
      void this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        ++this.revision;
        window.clearTimeout(this.retry);
        this.stop?.();
        window.removeEventListener("focus", this.refresh);
        document.removeEventListener(
          "visibilitychange",
          this.onVisibilityChange
        );
      }
    };
  };

  private onVisibilityChange = () => {
    if (!document.hidden) void this.refresh();
  };

  refresh = async () => {
    if (!this.api || !this.listeners.size) return;
    window.clearTimeout(this.retry);
    const revision = ++this.revision;
    try {
      const result = await this.api.get();
      if (revision !== this.revision) return;
      this.snapshot = { ...result, ready: true };
    } catch {
      if (revision !== this.revision) return;
      this.snapshot = {
        ...this.snapshot,
        ready: true,
        error: "Couldn’t load agent settings.",
      };
    }
    const { error, agents, agent } = this.snapshot;
    if (
      error ||
      agents.some((entry) => entry.agent === agent && !entry.available)
    ) {
      this.retry = window.setTimeout(this.refresh, 5000);
    }
    for (const listener of this.listeners) listener();
  };

  setAgent = async (agent: ChatAgent) => {
    if (!this.api?.set) throw new Error("Agent settings unavailable.");
    try {
      await this.api.set(agent);
    } finally {
      // Main can reject a stale choice if the CLI disappeared since discovery.
      await this.refresh();
    }
  };
}

const stores = new WeakMap<AgentPreferencesBridge, AgentPreferenceStore>();
const disabled = new AgentPreferenceStore();

export function useAgentPreference() {
  const api = bridge();
  let store = api ? stores.get(api) : disabled;
  if (!store && api) {
    store = new AgentPreferenceStore(api);
    stores.set(api, store);
  }
  const active = store ?? disabled;
  const snapshot = useSyncExternalStore(
    active.subscribe,
    active.read,
    disabled.read
  );
  return {
    ...snapshot,
    enabled: !!api,
    writable: !!api?.set,
    refresh: active.refresh,
    setAgent: active.setAgent,
  };
}
