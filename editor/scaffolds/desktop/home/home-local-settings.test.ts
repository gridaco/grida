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

  it("never guesses a restricted label for an unreviewed full access preview", () => {
    const settings = new HomeLocalSettings("claude", {
      mode: choices("bypassPermissions", "default"),
    });
    expect(settings.preview.mode).toBeUndefined();
    expect(settings.choices(settings.preview)).toBeUndefined();
  });
});
