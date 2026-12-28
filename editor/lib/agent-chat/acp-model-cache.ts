import { z } from "zod";
import type { AcpAgent, AcpModels } from "./acp-contract";

/** A display hint for the picker while the agent is starting. Never supply
 * cached options to session settings, Home staging, or a send request. */
export namespace AcpModelCache {
  type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;
  const recentLimit = 32;
  const text = z.string().min(1).max(512);
  const schema = z.object({
    options: z
      .array(z.object({ id: text, name: text }))
      .min(1)
      .max(256),
    resolvedDefaultId: text.optional(),
    recent: z
      .array(
        z.object({
          chatId: text,
          selected: text,
          effort: text.optional(),
        })
      )
      .min(1)
      .max(recentLimit),
  });

  export function key(agent: AcpAgent) {
    return `grida.acp.model-picker.v1.${agent}`;
  }

  function read(storage: Storage, agent: AcpAgent) {
    try {
      const raw = storage.getItem(key(agent));
      if (!raw || raw.length > 256 * 1024) return;
      return schema.safeParse(JSON.parse(raw)).data;
    } catch {
      return;
    }
  }

  export function preview(storage: Storage, agent: AcpAgent, chatId: string) {
    const cache = read(storage, agent);
    if (!cache) return;
    const { options, resolvedDefaultId, recent } = cache;
    const last = recent.find((row) => row.chatId === chatId) ?? recent[0];
    const selected = [
      last.selected,
      resolvedDefaultId,
      recent[0].selected,
    ].find((id) => options.some((option) => option.id === id));
    if (!selected) return;
    return {
      models: { options, selected, resolvedDefaultId },
      effort: selected === last.selected ? last.effort : undefined,
    };
  }

  export function remember(
    storage: Storage,
    agent: AcpAgent,
    chatId: string,
    models: AcpModels,
    effort?: string
  ) {
    try {
      const { options, selected, resolvedDefaultId } = models;
      if (!options.length) {
        storage.removeItem(key(agent));
        return;
      }
      const previous = read(storage, agent);
      const recent = [
        { chatId, selected, effort },
        ...(previous?.recent.filter((row) => row.chatId !== chatId) ?? []),
      ].slice(0, recentLimit);
      const snapshot = {
        options: options.map(({ id, name }) => ({ id, name })),
        resolvedDefaultId,
        recent,
      };
      storage.setItem(key(agent), JSON.stringify(snapshot));
    } catch {
      // Cache persistence is optional, including in storage-restricted windows.
    }
  }
}
