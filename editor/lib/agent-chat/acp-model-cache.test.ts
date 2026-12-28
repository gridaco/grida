import { expect, it, vi } from "vitest";
import { AcpModelCache } from "./acp-model-cache";

function store() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
}

const catalog = {
  selected: "default",
  resolvedDefaultId: "first",
  options: [
    { id: "default", name: "Default" },
    { id: "first", name: "First" },
    { id: "second", name: "Second", description: "Not shown" },
  ],
};

it("uses the chat's choice, the agent's most recent choice for a new chat, and a reported default for a retired choice", () => {
  const storage = store();
  const preview = (chat: string) =>
    AcpModelCache.preview(storage, "codex", chat);
  AcpModelCache.remember(
    storage,
    "codex",
    "a",
    { ...catalog, selected: "second" },
    "High"
  );
  expect(preview("new")?.models.selected).toBe("second");
  expect(preview("new")?.models.options[2]).toEqual({
    id: "second",
    name: "Second",
  });
  expect(AcpModelCache.preview(storage, "claude", "a")).toBeUndefined();
  AcpModelCache.remember(storage, "codex", "b", catalog);
  expect(preview("a")?.effort).toBe("High");
  expect(preview("b")?.models.selected).toBe("default");
  AcpModelCache.remember(storage, "codex", "b", {
    ...catalog,
    options: catalog.options.slice(0, 2),
  });
  expect(preview("a")?.models.selected).toBe("first");
  expect(preview("a")?.effort).toBeUndefined();
  AcpModelCache.remember(storage, "codex", "b", { selected: "", options: [] });
  expect(preview("a")).toBeUndefined();
});

it("recovers from invalid cache data and tolerates a restricted profile", () => {
  const storage = store();
  const get = vi.spyOn(storage, "getItem");
  const preview = () => AcpModelCache.preview(storage, "claude", "a");
  get.mockReturnValueOnce("{").mockReturnValueOnce('{"options":[{}]}');
  expect(preview()).toBeUndefined();
  expect(preview()).toBeUndefined();
  get.mockReturnValueOnce("{");
  AcpModelCache.remember(storage, "claude", "a", catalog);
  expect(preview()?.models.selected).toBe("default");
  get.mockImplementation(() => {
    throw new Error("Blocked");
  });
  expect(preview()).toBeUndefined();
  AcpModelCache.remember(storage, "claude", "a", catalog);
});
