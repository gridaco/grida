import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { TabsContent } from "@app/ui/components/tabs";
import type {
  AgentPreferencesBridge,
  ChatAgent,
} from "@/lib/agent-chat/acp-contract";
import { FirstRunOnboarding } from "../onboarding/first-run-onboarding";
import { AgentSettings } from "./agent-settings";
import { SettingsTabs } from "./settings-layout";
import DesktopSettingsPage from "./settings-page";
import "@/app/ui.css";

let root: Root;
const startHash = location.hash;
afterEach(() => {
  root.unmount();
  document.body.replaceChildren();
  history.replaceState(
    null,
    "",
    location.pathname + location.search + startHash
  );
  vi.unstubAllGlobals();
});

function fixture(installed: ChatAgent[] = ["claude", "codex"]) {
  let current: ChatAgent = "grida";
  let change: (() => void) | undefined;
  const set = vi.fn<NonNullable<AgentPreferencesBridge["set"]>>(
    async (agent) => {
      current = agent;
      change?.();
    }
  );
  const get = vi.fn<AgentPreferencesBridge["get"]>(async () => ({
    agent: current,
    agents: [
      { agent: "grida", available: true },
      { agent: "codex", available: installed.includes("codex") },
      { agent: "claude", available: installed.includes("claude") },
    ],
  }));
  vi.stubGlobal("gridaAgentPreferences", {
    get,
    set,
    onChange(callback) {
      change = callback;
      return () => {
        change = undefined;
      };
    },
    open: vi.fn<AgentPreferencesBridge["open"]>(),
  } satisfies AgentPreferencesBridge);
  return { get, set };
}

function mount(content: ReactNode) {
  const container = document.createElement("main");
  container.className = "flex h-svh";
  document.body.appendChild(container);
  root = createRoot(container);
  root.render(content);
}

const choice = (name: string) => page.getByRole("radio", { name, exact: true });
const next = page.getByRole("button", { name: "Continue", exact: true });

it.each(["full", "standalone"])(
  "groups the available providers immediately after Agents in %s Settings",
  async (layout) => {
    fixture();
    location.hash = "agents";
    mount(
      layout === "full" ? (
        <DesktopSettingsPage />
      ) : (
        <SettingsTabs
          sections={["personalization", "agents", "models", "voice"]}
        >
          <TabsContent value="agents">
            <AgentSettings />
          </TabsContent>
        </SettingsTabs>
      )
    );
    await expect
      .element(page.getByRole("tab", { name: "Agents" }))
      .toBeVisible();
    const tabs = page
      .getByRole("tab")
      .elements()
      .map((tab) => tab.textContent);
    const start = tabs.indexOf("Agents");
    const group =
      layout === "full"
        ? ["Agents", "LLM Providers", "Media Providers"]
        : ["Agents", "LLM Providers"];
    expect(tabs.slice(start, start + group.length)).toEqual(group);
  }
);

it("opens Agents directly, saves immediately and shows unavailable installations", async () => {
  const { set } = fixture(["claude"]);
  location.hash = "agents";
  mount(<DesktopSettingsPage />);
  await expect
    .element(page.getByRole("tab", { name: "Agents" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(choice("Grida")).toBeChecked();
  await expect.element(choice("Codex")).toBeDisabled();
  await page.getByText("Claude", { exact: true }).click();
  await expect.element(choice("Claude")).toBeChecked();
  await expect
    .element(page.getByText("Recommended", { exact: true }))
    .toBeVisible();
  await expect
    .element(choice("Grida"))
    .toHaveAccessibleDescription("Recommended");
  await expect
    .element(choice("Claude"))
    .not.toHaveAccessibleDescription("Recommended");
  expect(set).toHaveBeenCalledExactlyOnceWith("claude");
  await choice("Claude").click();
  // Radix moves focus on the next tick, while the arrow is held.
  await userEvent.keyboard("{ArrowUp>}");
  await expect.element(choice("Grida")).toHaveFocus();
  await userEvent.keyboard("{/ArrowUp}");
  await expect.element(choice("Grida")).toBeChecked();
  expect(set).toHaveBeenLastCalledWith("grida");
});

it("keeps a missing default checked, updates on return and lets the user switch explicitly", async () => {
  const installed: ChatAgent[] = ["claude"];
  const { set } = fixture(installed);
  mount(<AgentSettings />);
  await choice("Claude").click();
  await expect.element(choice("Claude")).toBeChecked();
  set.mockClear();
  installed.pop();
  window.dispatchEvent(new Event("focus"));
  await expect.element(choice("Claude")).toBeDisabled();
  await expect.element(choice("Claude")).toBeChecked();
  for (const [name, url] of [
    ["Claude", "https://code.claude.com/docs/en/quickstart"],
    ["Codex", "https://learn.chatgpt.com/docs/codex/cli"],
  ]) {
    await expect
      .element(choice(name))
      .toHaveAccessibleDescription("Not installed");
    const link = page.getByRole("link", { name: "Set up " + name });
    await expect.element(link).toHaveAttribute("href", url);
    await expect.element(link).toHaveAttribute("target", "_blank");
    link
      .element()
      .addEventListener("click", (event) => event.preventDefault(), {
        once: true,
      });
    await link.click();
  }
  installed.push("claude");
  document.dispatchEvent(new Event("visibilitychange"));
  await expect.element(choice("Claude")).toBeEnabled();
  await expect.element(choice("Claude")).toBeChecked();
  await expect
    .element(page.getByRole("link", { name: "Set up Claude" }))
    .not.toBeInTheDocument();
  expect(set).not.toHaveBeenCalled();

  installed.pop();
  window.dispatchEvent(new Event("focus"));
  await expect.element(choice("Claude")).toBeDisabled();
  await choice("Grida").click();
  await expect.element(choice("Grida")).toBeChecked();
  expect(set).toHaveBeenCalledExactlyOnceWith("grida");
});

it("opens Grida's LLM Providers in the same window without changing the default agent", async () => {
  const { set } = fixture();
  location.hash = "agents";
  mount(<DesktopSettingsPage />);
  await choice("Claude").click();
  await expect.element(choice("Claude")).toBeChecked();
  await page.getByRole("button", { name: "LLM Providers" }).click();
  await expect
    .element(page.getByRole("tab", { name: "LLM Providers" }))
    .toHaveAttribute("aria-selected", "true");
  expect(location.hash).toBe("#models");
  await expect
    .element(page.getByRole("heading", { name: "LLM Providers" }))
    .toBeVisible();
  await page.getByRole("tab", { name: "Agents" }).click();
  await expect.element(choice("Claude")).toBeChecked();
  expect(set).toHaveBeenCalledExactlyOnceWith("claude");
});

it("omits the category and lands on a visible section without the preference bridge", async () => {
  location.hash = "agents";
  mount(
    <SettingsTabs sections={["voice", "agents"]}>
      <TabsContent value="voice">Voice settings</TabsContent>
      <TabsContent value="agents">
        <AgentSettings />
      </TabsContent>
    </SettingsTabs>
  );
  await expect.element(page.getByText("Voice settings")).toBeVisible();
  await expect
    .element(page.getByRole("tab", { name: "Agents" }))
    .not.toBeInTheDocument();
});

it("recovers from a failed lookup when Settings regains focus", async () => {
  const { get } = fixture();
  get.mockRejectedValueOnce(new Error("offline"));
  mount(<AgentSettings />);
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Couldn’t load");
  await expect.element(page.getByRole("radiogroup")).not.toBeInTheDocument();
  window.dispatchEvent(new Event("focus"));
  await expect.element(choice("Grida")).toBeChecked();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

it("ignores a slow focus refresh when a newer preference has arrived", async () => {
  const { get, set } = fixture();
  mount(<AgentSettings />);
  await expect.element(choice("Grida")).toBeChecked();
  const slow = Promise.withResolvers<Awaited<ReturnType<typeof get>>>();
  get.mockReturnValueOnce(slow.promise);
  window.dispatchEvent(new Event("focus"));
  await set("codex");
  await expect.element(choice("Codex")).toBeChecked();
  slow.resolve({
    agent: "grida",
    agents: [{ agent: "grida", available: true }],
  });
  await slow.promise;
  await new Promise(requestAnimationFrame);
  await expect.element(choice("Codex")).toBeChecked();
  get.mockRejectedValueOnce(new Error("offline"));
  window.dispatchEvent(new Event("focus"));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Couldn’t load");
  await expect.element(choice("Codex")).toBeChecked();
});

it("keeps the saved default if a local agent becomes unavailable while choosing it", async () => {
  const installed: ChatAgent[] = ["codex", "claude"];
  const { set } = fixture(installed);
  set.mockImplementationOnce(async () => {
    installed.pop();
    throw new Error("unavailable");
  });
  mount(<AgentSettings />);
  await choice("Claude").click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Couldn’t save");
  await expect.element(choice("Claude")).toBeDisabled();
  await expect.element(choice("Grida")).toBeChecked();
  await choice("Codex").click();
  await expect.element(choice("Codex")).toBeChecked();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

it("preserves a missing default on Welcome without routing through Grida setup", async () => {
  const { set } = fixture([]);
  await set("codex");
  set.mockClear();
  mount(<FirstRunOnboarding onDone={() => {}} />);
  await expect.element(choice("Codex")).toBeDisabled();
  await expect.element(choice("Codex")).toBeChecked();
  await expect.element(choice("Claude")).not.toBeInTheDocument();
  await next.click();
  await expect
    .element(page.getByRole("heading", { name: "Choose a workspace" }))
    .toBeVisible();
  expect(set).not.toHaveBeenCalled();
});

it.each(["Claude", "Codex"])(
  "offers %s on first run and skips the Grida subscription step",
  async (name) => {
    await page.viewport(720, 900);
    const { set } = fixture();
    const done = vi.fn<() => void>();
    mount(<FirstRunOnboarding onDone={done} />);
    await expect.element(choice("Grida")).toBeChecked();
    await expect
      .element(page.getByText("Recommended", { exact: true }))
      .not.toBeInTheDocument();
    await choice(name).click();
    await expect.element(choice(name)).toBeChecked();
    expect(next.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      window.innerHeight
    );
    await next.click();
    await expect
      .element(page.getByRole("heading", { name: "Choose a workspace" }))
      .toBeVisible();
    expect(set).toHaveBeenCalledExactlyOnceWith(name.toLowerCase());
    expect(done).not.toHaveBeenCalled();
  }
);

it.each([true, false])(
  "keeps the Grida flow without making users choose an agent (installed %s)",
  async (installed) => {
    const { get, set } = fixture(installed ? ["codex"] : []);
    mount(<FirstRunOnboarding onDone={() => {}} />);
    await expect.poll(() => get.mock.calls.length).toBeGreaterThan(0);
    if (installed) await expect.element(choice("Grida")).toBeChecked();
    else
      await expect
        .element(page.getByRole("radiogroup"))
        .not.toBeInTheDocument();
    await expect.element(choice("Claude")).not.toBeInTheDocument();
    await next.click();
    await expect
      .element(page.getByRole("heading", { name: "Connect ChatGPT" }))
      .toBeVisible();
    expect(set).not.toHaveBeenCalled();
  }
);
