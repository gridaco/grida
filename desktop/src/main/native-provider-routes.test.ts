import { describe, expect, it, vi } from "vitest";
import {
  NativeProviderRoutes,
  type NativeProviderRouteLaunch,
} from "./native-provider-routes";

const endpoint: NativeProviderRouteLaunch = {
  configuredEndpointId: "local",
  provider: "openai-compatible",
  endpoint: "http://127.0.0.1:8000/v1",
  compatibleOutputLimitField: "max-tokens",
  model: "fixture",
  providerNetwork: { isCurrent: () => true, prepare: () => null },
};
const selection = { connectionId: "a".repeat(64), model: endpoint.model };

describe("configured endpoint routes", () => {
  it("uses a refreshed window for new work and keeps earlier handles intact", async () => {
    let binding = endpoint;
    const routes = new NativeProviderRoutes(
      selection.connectionId,
      endpoint,
      async () => ({
        binding,
        prepare: async () => ({
          launch: { ...binding, maxOutputTokens: 4096 },
        }),
      })
    );
    try {
      expect((await routes.resolve(selection)).kind).toBe("launch");
      binding = { ...endpoint, contextWindowTokens: 32_768 };
      const first = await routes.resolve(selection);
      expect(first).toMatchObject({
        kind: "http",
        contextWindowTokens: 32_768,
      });
      expect(await routes.resolve(selection)).toEqual(first);

      binding = { ...endpoint, contextWindowTokens: 8192 };
      const next = await routes.resolve(selection);
      expect(next).toMatchObject({ kind: "http", contextWindowTokens: 8192 });
      expect(next.routeId).not.toBe(first.routeId);
      expect(routes.get(first.routeId)?.launch.contextWindowTokens).toBe(
        32_768
      );
      expect(await routes.resolve(selection)).toEqual(next);
    } finally {
      routes.close();
    }
  });

  it("rejects a window change between lookup and preparation without caching it", async () => {
    const binding = { ...endpoint, contextWindowTokens: 32_768 };
    const release = vi.fn<() => void>();
    let prepared = { ...endpoint, contextWindowTokens: 8192 };
    const routes = new NativeProviderRoutes(null, endpoint, async () => ({
      binding,
      prepare: async () => ({ launch: prepared, release }),
    }));
    try {
      await expect(routes.resolve(selection)).rejects.toThrow(
        "native_chat_profile_unavailable"
      );
      expect(release).toHaveBeenCalledOnce();
      prepared = binding;
      expect(await routes.resolve(selection)).toMatchObject({
        kind: "http",
        contextWindowTokens: 32_768,
      });
    } finally {
      routes.close();
    }
  });
});
