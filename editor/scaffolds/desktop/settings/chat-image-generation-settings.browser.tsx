import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import {
  DESKTOP_BRIDGE_PROTOCOL,
  type ChatGptSubscriptionChange,
  type DesktopBridge,
  type DesktopChatImageGeneration,
  type DesktopChatImageGenerationSettings,
} from "@grida/desktop-bridge";
import { __unsafe_reset_for_tests } from "@/lib/desktop/chatgpt-subscription";
import { ChatImageGenerationSettings } from "./chat-image-generation-settings";

const picker = page.getByRole("combobox", { name: "Chat image generation" });
const subscription = page.getByRole("option", { name: "ChatGPT Subscription" });
let root: Root;
let container: HTMLElement;

async function mount(api: DesktopChatImageGeneration) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("main");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <ChatImageGenerationSettings api={api} providerKeysRevision={0} />
    );
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  __unsafe_reset_for_tests();
});

it("omits subscription on older hosts while keeping Automatic and BYOK selections", async () => {
  let value: DesktopChatImageGenerationSettings = {
    provider: "auto",
    availableProviders: ["openrouter"],
  };
  const set = vi.fn<DesktopChatImageGeneration["set"]>(async (provider) => {
    value = { ...value, provider };
    return value;
  });
  await mount({ get: async () => value, set });

  await expect.element(picker).toHaveValue("auto");
  await expect.element(subscription).not.toBeInTheDocument();
  await expect
    .element(page.getByText("Chat images are billed to OpenRouter."))
    .toBeInTheDocument();
  await act(() => picker.selectOptions("openrouter"));
  await expect.element(picker).toHaveValue("openrouter");
  expect(set).toHaveBeenCalledExactlyOnceWith("openrouter");
});

it("shows the Automatic subscription preference and retains an explicit choice when the connection is lost", async () => {
  let ready = true;
  let listener: ((change: ChatGptSubscriptionChange) => void) | undefined;
  vi.stubGlobal("grida", {
    protocol: DESKTOP_BRIDGE_PROTOCOL,
    chatgpt: {
      status: async () => ({
        configured: true,
        signed_in: ready,
        ready,
        signing_in: false,
      }),
      onChange: (receive) => {
        listener = receive;
        return () => {
          listener = undefined;
        };
      },
    } satisfies Pick<
      NonNullable<DesktopBridge["chatgpt"]>,
      "status" | "onChange"
    >,
  });
  let provider: DesktopChatImageGenerationSettings["provider"] = "auto";
  const get = async (): Promise<DesktopChatImageGenerationSettings> => ({
    provider,
    availableProviders: ["openrouter"],
    chatgptSubscription: { ready },
  });
  const set = vi.fn<DesktopChatImageGeneration["set"]>(async (value) => {
    provider = value;
    return await get();
  });
  await mount({ get, set });
  await expect.element(picker).toHaveValue("auto");
  await expect.element(subscription).toBeEnabled();
  await expect
    .element(page.getByText(/Automatic prefers your ChatGPT plan/))
    .toHaveTextContent("Other requests use a compatible saved provider.");
  expect(set).not.toHaveBeenCalled();
  await act(() => picker.selectOptions("chatgpt-subscription"));
  await expect.element(picker).toHaveValue("chatgpt-subscription");
  await expect
    .element(
      page.getByText(
        "Experimental. Images in project chats use your ChatGPT plan."
      )
    )
    .toBeInTheDocument();
  expect(set).toHaveBeenCalledExactlyOnceWith("chatgpt-subscription");

  await act(async () => {
    ready = false;
    listener?.({ revision: 1, phase: "settled" });
  });
  await expect.element(subscription).toBeDisabled();
  await expect.element(picker).toHaveValue("chatgpt-subscription");
  await expect
    .element(page.getByRole("status"))
    .toHaveTextContent("ChatGPT Subscription is unavailable.");
  expect(set).toHaveBeenCalledTimes(1);
});
