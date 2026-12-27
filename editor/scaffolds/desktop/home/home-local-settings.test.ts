import { describe, expect, it } from "vitest";
import { HomeLocalSettings } from "./home-local-settings";

function choices(selected: string, ...other: string[]) {
  return {
    selected,
    options: [selected, ...other].map((id) => ({ id, name: id })),
  };
}

describe("local Home agent preferences", () => {
  it("leaves the provider's defaults alone and stages only offered, changed choices", () => {
    const settings = new HomeLocalSettings("codex", {
      models: {
        ...choices("default", "best", "other"),
        resolvedDefaultId: "best",
      },
      mode: choices(
        "workspace-write",
        "agent",
        "agent-full-access",
        "permission-profile:name"
      ),
      effort: choices("medium", "high"),
      speed: choices("off", "on"),
      plan: choices("default", "plan"),
    });
    let selection = settings.preview;
    expect(settings.choices(selection)).toBeUndefined();
    expect(selection.mode?.options.map(({ id }) => id)).toEqual([
      "workspace-write",
      "agent",
      "agent-full-access",
    ]);
    for (const id of [
      "agent-full-access",
      "permission-profile:name",
      "unknown",
    ]) {
      selection = settings.select(selection, {
        chatId: "",
        type: "mode",
        agent: "codex",
        id,
      });
    }
    selection = settings.select(selection, {
      chatId: "",
      type: "mode",
      agent: "claude",
      id: "agent",
    });
    selection = settings.select(selection, {
      chatId: "",
      type: "effort",
      id: "unknown",
    });
    expect(settings.choices(selection)).toBeUndefined();
    selection = settings.select(selection, {
      chatId: "",
      type: "model",
      id: "other",
    });
    selection = settings.select(selection, {
      chatId: "",
      type: "mode",
      agent: "codex",
      id: "agent",
    });
    selection = settings.select(selection, {
      chatId: "",
      type: "plan",
      id: "plan",
    });
    selection = settings.select(selection, {
      chatId: "",
      type: "speed",
      id: "on",
    });
    selection = settings.select(selection, {
      chatId: "",
      type: "effort",
      id: "high",
    });
    expect(settings.choices(selection)).toEqual({
      model: "other",
      mode: "agent",
      plan: true,
      speed: "on",
      effort: "high",
    });
    selection = settings.select(selection, {
      chatId: "",
      type: "speed",
      id: "off",
    });
    expect(settings.choices(selection)).not.toHaveProperty("speed");
  });

  it("keeps Claude's previous access while in Plan and can explicitly turn Ultracode off", () => {
    const settings = new HomeLocalSettings("claude", {
      mode: choices("auto", "default", "plan", "bypassPermissions"),
      ultracode: choices("on", "off"),
    });
    const plan = settings.select(settings.preview, {
      chatId: "",
      agent: "claude",
      type: "mode",
      id: "plan",
    });
    expect(plan.beforePlan).toBe("auto");
    expect(settings.choices(plan)).toEqual({ mode: "plan" });
    const restored = settings.select(plan, {
      chatId: "",
      agent: "claude",
      type: "mode",
      id: "auto",
    });
    expect(settings.choices(restored)).toBeUndefined();
    const off = settings.select(restored, {
      chatId: "",
      type: "ultracode",
      id: "off",
    });
    expect(settings.choices(off)).toEqual({ ultracode: false });
  });

  it.each([
    ["codex", "agent", "agent-full-access"],
    ["claude", "auto", "bypassPermissions"],
  ] as const)(
    "stages only reviewed %s access and forgets it on downgrade",
    (agent, initial, id) => {
      const settings = new HomeLocalSettings(agent, {
        mode: choices(initial, id),
        models: choices("first", "second"),
      });
      const action = { chatId: "", agent, type: "mode", id } as const;
      const initialState = settings.preview;
      expect(settings.select(initialState, action)).toBe(initialState);
      const full = settings.select(initialState, {
        ...action,
        confirmed: true,
      });
      const changed = settings.select(full, {
        chatId: "",
        type: "model",
        id: "second",
      });
      expect(settings.choices(changed)).toEqual({
        model: "second",
        mode: { id, confirmed: true },
      });
      const limited = settings.select(changed, { ...action, id: initial });
      expect(settings.choices(limited)).toEqual({ model: "second" });
      expect(settings.select(limited, action)).toBe(limited);
      expect(limited.confirmedMode).toBeUndefined();
    }
  );

  it("does not restore Claude Full access on leaving Plan", () => {
    const settings = new HomeLocalSettings("claude", {
      mode: choices("default", "bypassPermissions", "plan"),
    });
    const action = { chatId: "", agent: "claude", type: "mode" } as const;
    const full = settings.select(settings.preview, {
      ...action,
      id: "bypassPermissions",
      confirmed: true,
    });
    const plan = settings.select(full, { ...action, id: "plan" });
    expect(plan.beforePlan).toBeUndefined();
    expect(plan.confirmedMode).toBeUndefined();
    expect(settings.choices(plan)).toEqual({ mode: "plan" });
  });

  it("shows the agent's own current mode without staging a new approval", () => {
    const settings = new HomeLocalSettings("claude", {
      mode: choices("bypassPermissions", "default"),
    });
    expect(settings.preview.mode?.selected).toBe("bypassPermissions");
    expect(settings.choices(settings.preview)).toBeUndefined();
  });
});
