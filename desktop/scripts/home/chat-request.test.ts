// GRIDA-SEC-004 — only a named project and a reviewed choice can be staged.
import { expect, it } from "vitest";
import { isHome, projectId, chatRequest, localAgent } from "./chat-request";
import { BUNDLED_RENDERER_BASE_URL as base } from "../../src/main/bundled-renderer-origin";
const id = "0123456789abcdef";
it("distinguishes Home, the project, an unrelated origin and a pop-out", () => {
  const project = base + "/desktop/workspace?id=" + id;
  expect(isHome(base + "/desktop/welcome")).toBe(true);
  expect(isHome(base + "/desktop")).toBe(true);
  expect(isHome(project)).toBe(false);
  expect(projectId(project)).toBe(id);
  expect(projectId(project + "&id=" + id)).toBeUndefined();
  expect(projectId(project + "&chat-window=1")).toBeUndefined();
  expect(projectId(project.replace(base, "https://desktop"))).toBeUndefined();
  expect(isHome("https://desktop/desktop/welcome")).toBe(false);
  expect(isHome(base + "/desktop/settings")).toBe(false);
});
it.each([
  ["codex", "agent-full-access", "agent"],
  ["claude", "bypassPermissions", "auto"],
] as const)(
  "binds confirmed %s access to the advertised mode",
  (agent, id, initial) => {
    const option = {
      id,
      name: "Full access",
      description: "Outside the project",
    };
    const mode = {
      selected: initial,
      options: [option, { id: initial, name: "Auto" }],
    };
    const reviewed = { mode: { id, confirmed: true } };
    expect(chatRequest(agent, "hi", reviewed, { mode })).toEqual({
      agent,
      text: "hi",
      choices: [{ type: "mode", selected: option }],
    });
    for (const value of [
      id,
      { id },
      { id, confirmed: "true" },
      { id, confirmed: false },
      { ...reviewed.mode, name: "Auto" },
      { id: initial, confirmed: true },
    ])
      expect(() => chatRequest(agent, "hi", { mode: value }, { mode })).toThrow(
        /Invalid|Review/
      );
    expect(() => chatRequest(agent, "hi", reviewed)).toThrow(/Review/);
    expect(() =>
      chatRequest(agent === "codex" ? "claude" : "codex", "hi", reviewed, {
        mode,
      })
    ).toThrow(/Review/);
  }
);

it("limits new chats to the advertised settings and checks elevated access separately", () => {
  const option = { id: "agent", name: "Agent" };
  const mode = {
    selected: "read-only",
    options: [option, { id: "agent-full-access", name: "Full" }],
  };
  expect(chatRequest("codex", "hi", { mode: "agent" }, { mode })).toEqual({
    agent: "codex",
    text: "hi",
    choices: [{ type: "mode", selected: option }],
  });
  for (const changes of [
    { mode: "agent-full-access" },
    { confirmed: true },
    { mode: "read-only" },
    { model: "other" },
    { plan: "default" },
    { ultracode: true },
  ])
    expect(() => chatRequest("codex", "hi", changes, { mode })).toThrow(
      /Invalid|Review/
    );
  expect(() =>
    chatRequest("claude", "hi", { mode: "agent" }, { mode })
  ).toThrow(/Invalid|Review/);
  expect(() => chatRequest("claude", "hi", { mode: "default" })).toThrow(
    /Invalid|Review/
  );
  expect(() => chatRequest("claude", "x".repeat(65537))).toThrow(
    /Invalid|Review/
  );
  expect(() => chatRequest("codex", " /fork now")).toThrow(/Invalid|Review/);
  expect(() => localAgent("custom")).toThrow(/Invalid|Review/);
});

it("stages the model before its dependent choices and reviewed access last", () => {
  const offer = (id: string) => ({ selected: id, options: [{ id, name: id }] });
  const mode = { id: "agent-full-access", confirmed: true };
  const request = chatRequest(
    "codex",
    "hi",
    { mode, plan: true, effort: "high", model: "b" },
    {
      mode: offer(mode.id),
      plan: offer("plan"),
      effort: offer("high"),
      models: offer("b"),
    }
  );
  expect(request).toMatchObject({
    choices: [
      { type: "model", selected: { id: "b" } },
      { type: "effort", selected: { id: "high" } },
      { type: "plan", selected: { id: "plan" } },
      { type: "mode", selected: { id: mode.id } },
    ],
  });
});
