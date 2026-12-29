import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Toaster } from "@app/ui/components/sonner";
import { DESKTOP_BRIDGE_PROTOCOL } from "@grida/desktop-bridge";
import type {
  ChatGptConnectResult,
  ChatGptSubscriptionChange,
  DesktopBridge,
  DesktopNativeChat,
  NativeChatMessage,
  NativeChatProfileCatalog,
  NativeChatProfileChoice,
  NativeChatSelection,
  NativeChatSelectionTarget,
  NativeChatTurnCapabilities,
} from "@grida/desktop-bridge";
import { __unsafe_reset_for_tests as resetSubscription } from "@/lib/desktop/chatgpt-subscription";
import type {
  AcpHomeBridge,
  AgentPreferencesBridge,
  ChatAgent,
} from "@/lib/agent-chat/acp-contract";
import DesktopHomePage from "../home/home-page";
import { NativeAgentPane } from "./native-agent-pane";
import { ChatAgents } from "./chat-agents";
import "@/app/ui.css";

vi.mock("@/app/(library)/library/attachment", () => ({
  readLibraryAttachment: async () => null,
}));
vi.mock("../shared/agent-library-attachment-picker", () => ({
  AgentLibraryAttachmentPicker: () => null,
}));
const push = vi.hoisted(() => vi.fn<(href: string) => void>());
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

type Subscription = NonNullable<DesktopBridge["chatgpt"]>;

const modelId = "openai/gpt-6.2-sol";
const sol: NativeChatProfileChoice = {
  id: "a".repeat(64),
  connection: "ChatGPT Subscription",
  model: "GPT-6.2 Sol",
  subscriptionModelId: modelId,
  reasoning: true,
  ultra: true,
};
const legacySol: NativeChatProfileChoice = {
  ...sol,
  id: "b".repeat(64),
};
const newlyOffered: NativeChatProfileChoice = {
  ...sol,
  id: "c".repeat(64),
  model: "GPT-6.2 New Offer",
  subscriptionModelId: "openai/gpt-6.2-new-offer",
};
const originalAccount = "original@example.invalid";
const replacementAccount = "replacement@example.invalid";
const draft = "Keep this draft after reconnecting.";
const history = "Previously accepted request";
const sessionId = "saved-chat";
const send = page.getByRole("button", { name: "Send", exact: true });
const modelSearch = page.getByPlaceholder("Search all models…");
const success = page.getByText("ChatGPT reconnected", { exact: true });

function fixture({
  start = "reauthenticationRequired",
  legacy = false,
  retireAttachment = false,
  legacyHomeChoice = false,
}: {
  start?: NativeChatProfileCatalog["subscriptionIssue"] | "ready";
  legacy?: boolean;
  retireAttachment?: boolean;
  legacyHomeChoice?: boolean;
} = {}) {
  let issue: NativeChatProfileCatalog["subscriptionIssue"] =
    start === "ready" ? undefined : start;
  let change: ChatGptSubscriptionChange = { revision: 0, phase: "settled" };
  let account = start === "ready" ? originalAccount : undefined;
  let pending: PromiseWithResolvers<ChatGptConnectResult> | undefined;
  let selectionRevision = 1;
  let activeAttachment: string | undefined;
  let attachmentRevision = 0;
  let reconnectCompleted = false;
  let solOffered = true;
  let selected: NativeChatSelection = {
    profileId: sol.id,
    modelId,
    effort: "medium",
    speed: "fast",
  };
  const messages: NativeChatMessage[] = [
    { messageId: "accepted", role: "user", text: history },
  ];
  const submissions: { account: string; selection: NativeChatSelection }[] = [];
  const listeners = new Set<(event: ChatGptSubscriptionChange) => void>();
  const notify = (phase: ChatGptSubscriptionChange["phase"]) => {
    change = { revision: change.revision + 1, phase };
    for (const listen of listeners) listen(change);
  };
  const status = () => ({
    configured: true,
    signed_in:
      !!account || issue === "unavailable" || issue === "noCompatibleModels",
    ready:
      !!account || issue === "unavailable" || issue === "noCompatibleModels",
    signing_in: change.phase === "signingIn",
    account: account ? { email: account } : undefined,
  });
  const subscription = {
    status: async () => status(),
    connect: vi.fn<Subscription["connect"]>(() => {
      pending = Promise.withResolvers<ChatGptConnectResult>();
      notify("signingIn");
      return pending.promise;
    }),
    cancel: vi.fn<Subscription["cancel"]>(async () => {
      notify("settled");
      pending?.resolve({ outcome: "cancelled" });
      pending = undefined;
    }),
    sign_out: async () => {
      account = undefined;
      issue = "disconnected";
      notify("settled");
      return status();
    },
    ...(!legacy && {
      connectionState: async () => change,
      onChange(listener: (event: ChatGptSubscriptionChange) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    }),
  } satisfies Subscription;

  const selection = (target: NativeChatSelectionTarget) => ({
    target,
    revision: selectionRevision,
    selection: selected,
    available: !!account && !issue && solOffered,
  });
  const profiles = (): NativeChatProfileCatalog => ({
    modelChanges: true,
    inputRoutes: true,
    active: null,
    subscriptionIssue: issue,
    newChatDefault: selected,
    choices: !account
      ? []
      : !solOffered
        ? [newlyOffered]
        : [sol, ...(reconnectCompleted ? [newlyOffered] : [])],
    saved: [
      {
        ...sol,
        available: !!account && !issue && solOffered,
        ...(!solOffered && { subscriptionIssue: "modelNotOffered" as const }),
      },
    ],
  });
  const capabilities = (): NativeChatTurnCapabilities =>
    account && !issue && solOffered
      ? { status: "available", speeds: ["fast"], webSearch: true }
      : {
          status:
            issue === "unavailable"
              ? "unavailable"
              : "reauthenticationRequired",
          speeds: [],
          webSearch: false,
        };
  const requireAttachment = (attachmentId?: string) => {
    if (!attachmentId || attachmentId !== activeAttachment)
      throw new Error("native_chat_closed");
  };
  const native: DesktopNativeChat = {
    status: async () => "native-ready",
    takeNotificationFocus: async () => null,
    list: async () => ({ sessionIds: [sessionId], nextCursor: null }),
    profiles: vi.fn<NonNullable<DesktopNativeChat["profiles"]>>(async () =>
      profiles()
    ),
    selectProfile: vi.fn<NonNullable<DesktopNativeChat["selectProfile"]>>(),
    welcomeProfiles: vi.fn<NonNullable<DesktopNativeChat["welcomeProfiles"]>>(
      async (priorChoice) => {
        const catalog = profiles();
        if (!legacyHomeChoice) return catalog;
        if (!reconnectCompleted)
          return {
            ...catalog,
            newChatDefault: { ...selected, profileId: legacySol.id },
            choices: account ? [legacySol] : [],
            saved: [{ ...legacySol, available: !!account }],
          };
        return {
          ...catalog,
          newChatDefault: undefined,
          saved:
            priorChoice?.profileId === legacySol.id &&
            priorChoice.modelId === modelId
              ? [
                  {
                    ...legacySol,
                    available: !!account && solOffered,
                    subscriptionPreferenceId: sol.id,
                    ...(!solOffered && {
                      subscriptionIssue: "modelNotOffered" as const,
                    }),
                  },
                ]
              : catalog.saved,
        };
      }
    ),
    selection: async (target) => selection(target),
    updateSelection: vi.fn<NonNullable<DesktopNativeChat["updateSelection"]>>(
      async (target, revision, _operation, choice) => {
        if (revision !== selectionRevision)
          throw new Error("selection_revision_changed");
        if (!account || choice.profileId !== sol.id)
          throw new Error("native_chat_profile_unavailable");
        selected = { ...selected, ...choice, modelId };
        selectionRevision++;
        return selection(target);
      }
    ),
    turnCapabilities: async () => capabilities(),
    welcomeTurnCapabilities: async (_workspaceId, profileId) => ({
      ...capabilities(),
      profileId,
      modelId,
    }),
    create: vi.fn<DesktopNativeChat["create"]>(),
    createFromDraft: vi.fn<NonNullable<DesktopNativeChat["createFromDraft"]>>(),
    load: vi.fn<DesktopNativeChat["load"]>(async (id) => {
      if (change.phase === "checking")
        throw new Error("native_chat_unavailable");
      activeAttachment = `attachment-${++attachmentRevision}`;
      return { attachmentId: activeAttachment, sessionId: id };
    }),
    detach: async () => {},
    submit: vi.fn<DesktopNativeChat["submit"]>(),
    submitInRegime: vi.fn<NonNullable<DesktopNativeChat["submitInRegime"]>>(
      async (
        _action,
        attachmentId,
        inputId,
        text,
        _regime,
        _effort,
        _svg,
        revision
      ) => {
        requireAttachment(attachmentId);
        if (!account || issue || !solOffered)
          throw new Error("native_chat_profile_unavailable");
        if (revision !== selectionRevision)
          throw new Error("native_chat_selection_revision_changed");
        submissions.push({ account, selection: selected });
        messages.push({ messageId: inputId, role: "user", text });
        return {
          sessionId,
          inputId,
          disposition: "claimed",
          inputPosition: 1,
          turnId: "explicit-send",
        };
      }
    ),
    enqueue: vi.fn<NonNullable<DesktopNativeChat["enqueue"]>>(),
    submitImage: vi.fn<NonNullable<DesktopNativeChat["submitImage"]>>(),
    acceptsPng: vi.fn<NonNullable<DesktopNativeChat["acceptsPng"]>>(
      async (id) => {
        requireAttachment(id);
        return true;
      }
    ),
    inputReceipt: async () => {
      throw new Error("input_unavailable");
    },
    observe: async (id) => {
      requireAttachment(id);
      return {
        observationId: `observation-${id}`,
        snapshot: {
          sessionId,
          sessionRevision: 0,
          queuedInputs: 0,
          admissionPaused: false,
          current: null,
          latest: null,
        },
      };
    },
    transcript: async () => [...messages],
    subscribe: async () => "subscription",
    unsubscribe: async () => {},
    control: vi.fn<DesktopNativeChat["control"]>(),
  };
  const openWorkspace = vi.fn<DesktopBridge["workspaces"]["open"]>();
  const bridge = () => ({
    protocol: DESKTOP_BRIDGE_PROTOCOL,
    app: { version: "0.18.0", platform: "darwin" },
    window: {},
    caps: { native: {} },
    nativeChat: native,
    // Preload wrappers are distinct in each renderer.
    chatgpt: { ...subscription },
    workspaces: {
      list: async () => [
        {
          id: "fixture-workspace",
          root: "/fixture-workspace",
          name: "Fixture workspace",
          opened_at: 0,
          pinned: false,
          is_default: true,
        },
      ],
      open: openWorkspace,
    },
  });
  return {
    bridge,
    native,
    subscription,
    openWorkspace,
    submissions,
    attachmentId: () => activeAttachment,
    checking() {
      if (retireAttachment) activeAttachment = undefined;
      notify("checking");
    },
    complete(currentAccount: string, offerSol = true) {
      account = currentAccount;
      issue = undefined;
      solOffered = offerSol;
      reconnectCompleted = true;
      notify("settled");
      pending?.resolve(status());
      pending = undefined;
    },
    noModels() {
      issue = "noCompatibleModels";
      notify("settled");
    },
  };
}

let root: Root | undefined;
let settingsFrame: HTMLIFrameElement | undefined;

afterEach(() => {
  root?.unmount();
  root = undefined;
  settingsFrame?.remove();
  settingsFrame = undefined;
  document.body.replaceChildren();
  resetSubscription();
  vi.unstubAllGlobals();
  push.mockClear();
});

async function mountComposer(
  f: ReturnType<typeof fixture>,
  home = false,
  fillDraft = true
) {
  vi.stubGlobal("grida", f.bridge());
  await page.viewport(1540, 850);
  const container = document.createElement("section");
  container.className = "flex h-[760px] w-[820px] flex-col bg-background";
  document.body.append(container);
  root = createRoot(container);
  root.render(
    <>
      {home ? (
        <DesktopHomePage />
      ) : (
        <NativeAgentPane
          bridge={f.native}
          draftScope={crypto.randomUUID()}
          initialSession={sessionId}
          sideChatPlacement={{ present() {}, withdraw() {} }}
        />
      )}
      <Toaster />
    </>
  );
  await expect
    .element(
      home
        ? page.getByTestId("desktop-welcome")
        : page.getByText(history, { exact: true })
    )
    .toBeVisible();
  await expect
    .poll(() => container.querySelector('[contenteditable="true"]'))
    .not.toBeNull();
  const editor = container.querySelector<HTMLElement>(
    '[contenteditable="true"]'
  )!;
  if (fillDraft) await userEvent.fill(editor, draft);
  return editor;
}

async function click(name: string) {
  await page.getByRole("button", { name, exact: true }).click();
}

async function openModels(model = sol.model) {
  await page.getByRole("combobox", { name: "Model connection" }).click();
  await click(model);
  await expect.element(modelSearch).toBeVisible();
}

async function openSettings(f: ReturnType<typeof fixture>) {
  const frame = Object.assign(document.createElement("iframe"), {
    fixtureBridge: f.bridge(),
  });
  settingsFrame = frame;
  frame.title = "Desktop Settings fixture";
  frame.style.cssText =
    "position: fixed; top: 0; right: 0; width: 650px; height: 700px;";
  const source = new URL(
    "./native-chat-subscription.settings-fixture.tsx",
    import.meta.url
  );
  frame.srcdoc = `<div id="settings"></div><script type="module">
    globalThis.process = { env: { NODE_ENV: "test" } };
    import(${JSON.stringify(source.href)}).catch(error => {
      document.getElementById("settings").textContent = String(error.stack ?? error);
    });
  </script>`;
  document.body.append(frame);
  const settings = page.frameLocator(page.getByTitle(frame.title));
  await expect
    .poll(
      () => frame.contentDocument?.getElementById("settings")?.textContent,
      { timeout: 5_000 }
    )
    .toContain("Settings");
  await settings
    .getByRole("tab", { name: "LLM Providers", exact: true })
    .click();
  const subscription = settings.getByRole("button", {
    name: "ChatGPT Subscription",
    exact: true,
  });
  await expect.element(subscription).toHaveAccessibleDescription("Recommended");
  await expect
    .element(subscription.getByText("Recommended", { exact: true }))
    .toBeVisible();
  await subscription.click();
  return settings;
}

function expectNoWork(f: ReturnType<typeof fixture>, editor: HTMLElement) {
  expect(editor.textContent).toBe(draft);
  expect(f.native.submit).not.toHaveBeenCalled();
  expect(f.native.enqueue).not.toHaveBeenCalled();
  expect(f.native.submitInRegime).not.toHaveBeenCalled();
  expect(f.native.submitImage).not.toHaveBeenCalled();
  expect(f.native.createFromDraft).not.toHaveBeenCalled();
  expect(f.native.create).not.toHaveBeenCalled();
  expect(f.openWorkspace).not.toHaveBeenCalled();
}

async function reconnectFromSettings(account: string, offerSol = true) {
  const f = fixture({ retireAttachment: true });
  const editor = await mountComposer(f);
  const originalAttachment = f.attachmentId();
  expect(originalAttachment).toBeDefined();
  const settings = await openSettings(f);
  const reconnect = page.getByRole("button", {
    name: "Reconnect ChatGPT",
    exact: true,
  });
  const progress = page.getByText("Continue in your browser");
  const checking = page.getByText(/checking models/i);
  const offer = page.getByRole("option", { name: newlyOffered.model });

  await openModels();
  await expect.element(reconnect.first()).toBeVisible();
  await expect.element(send).toBeDisabled();

  // Keep a pre-transition read pending over the Settings reconnect. The
  // completed notification must run a newer read without waiting for focus.
  const delayed = Promise.withResolvers<NativeChatProfileCatalog>();
  const staleRead = vi.fn<() => Promise<NativeChatProfileCatalog>>(
    () => delayed.promise
  );
  vi.mocked(f.native.profiles!).mockImplementationOnce(staleRead);
  window.dispatchEvent(new FocusEvent("focus"));
  await expect.poll(() => staleRead.mock.calls.length).toBe(1);

  const focus = vi.fn<() => void>();
  window.addEventListener("focus", focus);
  try {
    await settings
      .getByRole("button", {
        name: "Sign in with your ChatGPT account",
        exact: true,
      })
      .click();
    expect(f.subscription.connect).toHaveBeenCalledTimes(1);
    await expect.element(progress.first()).toBeVisible();
    await expect.element(modelSearch).toBeVisible();
    await expect.element(send).toBeDisabled();
    await expect.element(success).not.toBeInTheDocument();

    f.checking();
    await expect.element(checking.first()).toBeVisible();
    await expect
      .element(page.getByText(history, { exact: true }))
      .toBeVisible();
    await expect.element(success).not.toBeInTheDocument();
    f.complete(account, offerSol);

    await expect.element(offer).toBeVisible();
    await expect.element(modelSearch).toBeVisible();
    await expect
      .element(page.getByText(history, { exact: true }))
      .toBeVisible();
    await expect
      .element(settings.getByText("ChatGPT is connected.", { exact: true }))
      .toBeVisible();
    expect(f.native.updateSelection).not.toHaveBeenCalled();

    delayed.resolve({
      active: null,
      modelChanges: true,
      subscriptionIssue: "reauthenticationRequired",
      choices: [],
      saved: [{ ...sol, available: false }],
    });
    await expect.element(offer).toBeVisible();
    await expect.element(reconnect.first()).not.toBeInTheDocument();
    expect(focus).not.toHaveBeenCalled();
    expectNoWork(f, editor);
    return { f, editor, originalAttachment };
  } finally {
    window.removeEventListener("focus", focus);
    delayed.resolve({ active: null, choices: [], saved: [] });
  }
}

async function expectRecoveredChat({
  f,
  editor,
  originalAttachment,
}: Awaited<ReturnType<typeof reconnectFromSettings>>) {
  await expect.element(send).toBeEnabled();
  await expect
    .element(page.getByRole("button", { name: "Response speed" }))
    .toBeEnabled();
  await expect.element(page.getByText(history, { exact: true })).toBeVisible();
  await expect.poll(f.attachmentId).not.toBeUndefined();
  expect(f.attachmentId()).not.toBe(originalAttachment);
  await expect
    .poll(() => vi.mocked(f.native.acceptsPng!).mock.lastCall)
    .toEqual([f.attachmentId()]);
  expectNoWork(f, editor);
}

it.each([
  { explanation: "the same account", account: originalAccount },
  { explanation: "a different account", account: replacementAccount },
])(
  "keeps the saved model and draft when signing in to $explanation",
  async ({ account }) => {
    const recovered = await reconnectFromSettings(account);
    await expect.element(success).toBeVisible();
    expect(success.elements()).toHaveLength(1);
    const savedModel = page.getByRole("option").filter({ hasText: sol.model });
    await expect.element(savedModel).toBeEnabled();
    expect(savedModel.elements()).toHaveLength(1);
    await expect
      .element(
        page.getByRole("button", { name: "Use current account", exact: true })
      )
      .not.toBeInTheDocument();
    await click("Back to effort");
    await expectRecoveredChat(recovered);
    const target = { sessionId };
    const selection = await recovered.f.native.selection!(target);
    expect(selection).toEqual({
      target,
      revision: 1,
      available: true,
      selection: {
        profileId: sol.id,
        modelId,
        effort: "medium",
        speed: "fast",
      },
    });

    await send.click();
    const submit = vi.mocked(recovered.f.native.submitInRegime!);
    await expect.poll(() => submit.mock.calls.length).toBe(1);
    expect(submit.mock.lastCall?.slice(0, 5)).toEqual([
      "submit",
      recovered.f.attachmentId(),
      expect.any(String),
      draft,
      "act",
    ]);
    expect(submit.mock.lastCall?.[7]).toBe(selection!.revision);
    expect(recovered.f.submissions).toEqual([
      { account, selection: selection!.selection },
    ]);
    expect(recovered.f.native.updateSelection).not.toHaveBeenCalled();

    root?.unmount();
    document.body.replaceChildren();
    await mountComposer(recovered.f, false, false);
    await expect.element(page.getByText(draft, { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("combobox", { name: "Model connection" }))
      .toHaveTextContent(sol.model);
    expect(await recovered.f.native.selection!(target)).toEqual(selection);
    await page.getByRole("combobox", { name: "Model connection" }).click();
    await page.getByRole("slider", { name: "Effort" }).click();
    await userEvent.keyboard("{ArrowRight}");
    await expect
      .poll(() => vi.mocked(recovered.f.native.updateSelection!).mock.lastCall)
      .toEqual([
        target,
        selection!.revision,
        expect.any(String),
        expect.objectContaining({ profileId: sol.id, effort: "high" }),
      ]);
    expect(await recovered.f.native.selection!(target)).toMatchObject({
      revision: selection!.revision + 1,
      selection: { profileId: sol.id, effort: "high", speed: "fast" },
    });
    expect(submit).toHaveBeenCalledTimes(1);
  }
);

it("preserves the draft when the current account does not offer the saved model", async () => {
  const { f, editor } = await reconnectFromSettings(replacementAccount, false);
  await expect.element(send).toBeDisabled();
  await expect.element(success).not.toBeInTheDocument();
  await expect
    .element(
      page.getByText(/does not offer the selected chatgpt model/i).first()
    )
    .toBeVisible();
  await expect
    .element(page.getByRole("option", { name: newlyOffered.model }))
    .toBeEnabled();
  expectNoWork(f, editor);
});

it("keeps transient model discovery separate from sign-in and shows no eligible models", async () => {
  const f = fixture({ start: "unavailable" });
  const editor = await mountComposer(f);
  await openModels();
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  const reconnect = page.getByRole("button", {
    name: "Reconnect ChatGPT",
    exact: true,
  });
  await expect.element(retry.first()).toBeVisible();
  await expect.element(reconnect.first()).not.toBeInTheDocument();
  const reads = vi.mocked(f.native.profiles!).mock.calls.length;
  await retry.first().click();
  await expect
    .poll(() => vi.mocked(f.native.profiles!).mock.calls.length)
    .toBeGreaterThan(reads);
  expect(f.subscription.connect).not.toHaveBeenCalled();
  f.noModels();
  await expect
    .element(page.getByText(/no compatible (chatgpt |chat )?models/i).first())
    .toBeVisible();
  await expect.element(reconnect.first()).not.toBeInTheDocument();
  await expect.element(success).not.toBeInTheDocument();
  expectNoWork(f, editor);
});

async function customEndpointFixture(available: boolean) {
  const f = fixture({ start: available ? "ready" : "disconnected" });
  const profiles = vi.mocked(f.native.profiles!);
  const catalog = (await profiles())!;
  const endpoint: NativeChatProfileChoice = {
    id: "d".repeat(64),
    connection: "ChatGPT Subscription",
    model: "Custom endpoint model",
  };
  profiles.mockResolvedValue({
    ...catalog,
    choices: available ? [...catalog.choices, endpoint] : catalog.choices,
    saved: [...catalog.saved, { ...endpoint, available }],
  });
  vi.spyOn(f.native, "selection").mockImplementation(async (target) => ({
    target,
    revision: 1,
    selection: {
      profileId: endpoint.id,
      modelId: "custom-endpoint-model",
      effort: "medium",
    },
    available,
  }));
  return { f, endpoint };
}

it("keeps an unavailable custom endpoint with the ChatGPT label out of subscription recovery", async () => {
  const { f, endpoint } = await customEndpointFixture(false);
  const editor = await mountComposer(f);
  await openModels(endpoint.model);
  await expect
    .element(page.getByRole("option").filter({ hasText: endpoint.model }))
    .toBeDisabled();
  await expect.element(send).toBeDisabled();
  await expect
    .element(
      page
        .getByRole("button", { name: "Reconnect ChatGPT", exact: true })
        .first()
    )
    .not.toBeInTheDocument();
  expect(f.subscription.connect).not.toHaveBeenCalled();
  expectNoWork(f, editor);
});

it("keeps a healthy custom endpoint with the ChatGPT label enabled during subscription sign-in", async () => {
  const { f, endpoint } = await customEndpointFixture(true);
  const editor = await mountComposer(f);
  await openModels(endpoint.model);
  const custom = page.getByRole("option").filter({ hasText: endpoint.model });
  const subscription = page.getByRole("option", { name: sol.model });
  await expect.element(custom).toBeEnabled();
  await expect.element(subscription).toBeEnabled();

  const signingIn = f.subscription.connect();
  try {
    await expect.element(subscription).toBeDisabled();
    await expect.element(custom).toBeEnabled();
    await expect.element(send).toBeEnabled();
    expectNoWork(f, editor);
  } finally {
    await f.subscription.cancel();
    await signingIn;
  }
});

it("offers reconnect when the catalog loads before a saved subscription selection", async () => {
  const f = fixture();
  const list = vi.mocked(f.native.profiles!);
  const catalog = (await list())!;
  list.mockClear();
  let selected = false;
  list.mockImplementation(async () =>
    selected ? catalog : { ...catalog, saved: [] }
  );
  const allowSelection = Promise.withResolvers<void>();
  const selection = f.native.selection!;
  vi.spyOn(f.native, "selection").mockImplementation(async (target) => {
    await allowSelection.promise;
    const view = await selection(target);
    selected = true;
    return view;
  });

  const mounting = mountComposer(f);
  try {
    await expect.poll(() => list.mock.calls.length).toBeGreaterThan(0);
  } finally {
    allowSelection.resolve();
  }
  const editor = await mounting;
  await expect
    .element(
      page.getByRole("button", { name: "Reconnect ChatGPT", exact: true })
    )
    .toBeVisible();
  await expect.element(send).toBeDisabled();
  expectNoWork(f, editor);
});

it.for([
  { surface: "Home", home: true },
  { surface: "workspace chat", home: false },
])(
  "keeps picker recovery available after dismissing the $surface banner and clears success automatically",
  async ({ home }, { onTestFinished }) => {
    const f = fixture({ retireAttachment: true });
    const editor = await mountComposer(f, home);
    const reconnect = page.getByRole("button", { name: "Reconnect ChatGPT" });
    await click("Dismiss notification");
    await expect.element(reconnect).not.toBeInTheDocument();
    await expect.element(send).toBeDisabled();
    await openModels();
    await reconnect.click();
    f.checking();
    if (!home) {
      // Reloading the saved chat can take longer than the confirmation lasts.
      const load = vi.mocked(f.native.load);
      const original = load.getMockImplementation()!;
      const now = Date.now;
      load.mockImplementationOnce(async (id) => {
        const clock = vi
          .spyOn(Date, "now")
          .mockImplementation(() => now() + 5000);
        onTestFinished(() => {
          clock.mockRestore();
        });
        return original(id);
      });
    }
    f.complete(originalAccount);
    await expect.element(success).toBeVisible();
    expect(success.elements()).toHaveLength(1);
    await expect.element(success, { timeout: 5000 }).not.toBeInTheDocument();
    await expect.element(send).toBeEnabled();
    expectNoWork(f, editor);

    await userEvent.keyboard("{Escape}");
    await f.subscription.sign_out();
    await expect.element(reconnect).toBeVisible();
    await expect.element(send).toBeDisabled();
  }
);

it.each([
  { name: "a current bridge", legacy: false },
  { name: "an older bridge", legacy: true },
])("cancels a deliberate picker reconnect with $name", async ({ legacy }) => {
  const f = fixture({ legacy });
  const editor = await mountComposer(f);
  const attachment = f.attachmentId();
  await openModels();
  const reconnect = page.getByRole("button", {
    name: "Reconnect ChatGPT",
    exact: true,
  });
  await reconnect.last().click();
  await expect
    .element(page.getByText("Continue in your browser").first())
    .toBeVisible();
  const cancel = page.getByRole("button", { name: "Cancel", exact: true });
  await cancel.last().click();
  await expect.element(reconnect.last()).toBeVisible();
  await expect.element(modelSearch).toBeVisible();
  await expect.element(success).not.toBeInTheDocument();
  await expect.element(send).toBeDisabled();
  expect(f.subscription.connect).toHaveBeenCalledTimes(1);
  expect(f.subscription.cancel).toHaveBeenCalledTimes(1);
  expect(f.attachmentId()).toBe(attachment);
  expectNoWork(f, editor);
});

it("keeps an older Home model choice and draft on a different sign-in", async () => {
  const f = fixture({ start: "ready", legacyHomeChoice: true });
  const editor = await mountComposer(f, true);
  await openModels();
  await page.getByRole("option").filter({ hasText: sol.model }).click();
  await userEvent.keyboard("{Escape}");
  await openModels();
  await expect.element(send).toBeEnabled();
  await f.subscription.sign_out();
  const reconnect = page.getByRole("button", {
    name: "Reconnect ChatGPT",
    exact: true,
  });
  await reconnect.last().click();
  await expect
    .element(page.getByText("Continue in your browser").first())
    .toBeVisible();
  f.checking();
  await expect
    .element(page.getByText(/checking models/i).first())
    .toBeVisible();
  f.complete(replacementAccount, false);
  await expect
    .element(page.getByRole("option", { name: newlyOffered.model }))
    .toBeVisible();
  const selected = page.getByRole("option").filter({ hasText: sol.model });
  await expect.element(send).toBeDisabled();
  await expect.element(selected).toBeDisabled();
  expectNoWork(f, editor);

  f.complete(replacementAccount);
  await expect.element(send).toBeEnabled();
  await expect.element(selected).toBeEnabled();
  expect(selected.elements()).toHaveLength(1);
  expect(f.native.welcomeProfiles).toHaveBeenCalledWith({
    profileId: legacySol.id,
    modelId,
  });
  expect(f.native.updateSelection).not.toHaveBeenCalled();
  expectNoWork(f, editor);
});

it("remembers the Home workspace selection and the reset to default", async ({
  onTestFinished,
}) => {
  const storageKey = "grida.homeWorkspace";
  const originalUrl = window.location.href;
  localStorage.setItem(storageKey, "unregistered-workspace");
  onTestFinished(() => {
    localStorage.removeItem(storageKey);
    window.history.replaceState(window.history.state, "", originalUrl);
  });

  const f = fixture({ start: "ready" });
  const bridge = f.bridge();
  const registered = await bridge.workspaces.list();
  const list = vi.spyOn(bridge.workspaces, "list");
  const mountHome = async () => {
    root?.unmount();
    root = undefined;
    document.body.replaceChildren();
    await mountComposer({ ...f, bridge: () => bridge }, true);
  };
  const picker = page.getByTestId("desktop-home-workspace-picker");
  const workspace = page.getByRole("option", { name: "Fixture workspace" });
  const defaultWorkspace = page.getByRole("option", {
    name: "Default workspace",
  });

  await mountHome();
  await picker.click();
  await expect.element(workspace).toBeVisible();
  await expect.element(picker).toHaveTextContent("Default workspace");
  await workspace.click();
  await expect.element(picker).toHaveTextContent("Fixture workspace");

  const lookup = Promise.withResolvers<typeof registered>();
  list.mockReturnValue(lookup.promise);
  const remount = mountHome();
  try {
    await expect
      .poll(() =>
        document
          .querySelector(
            '[data-testid="desktop-welcome"] [data-composer-editor]'
          )
          ?.getAttribute("contenteditable")
      )
      .toBe("false");
  } finally {
    lookup.resolve(registered);
  }
  await remount;
  await expect.element(picker).toHaveTextContent("Fixture workspace");

  const onboardingUrl = new URL(originalUrl);
  onboardingUrl.searchParams.set("onboardingWorkspace", registered[0].id);
  window.history.replaceState(window.history.state, "", onboardingUrl);
  await mountHome();
  await picker.click();
  await defaultWorkspace.click();

  await mountHome();
  await picker.click();
  await expect.element(workspace).toBeVisible();
  await expect.element(picker).toHaveTextContent("Default workspace");
});

it("keeps a Home draft and its offered default after a different account signs in", async () => {
  const f = fixture({ start: "ready" });
  const editor = await mountComposer(f, true);
  await openModels();
  await f.subscription.sign_out();
  await page
    .getByRole("button", { name: "Reconnect ChatGPT", exact: true })
    .last()
    .click();
  f.checking();
  f.complete(replacementAccount);
  await expect.element(send).toBeEnabled();
  const choice = page.getByRole("option").filter({ hasText: sol.model });
  await expect.element(choice).toBeEnabled();
  expect(choice.elements()).toHaveLength(1);
  await expect
    .element(
      page.getByRole("button", { name: "Use current account", exact: true })
    )
    .not.toBeInTheDocument();
  expect(f.native.updateSelection).not.toHaveBeenCalled();
  expectNoWork(f, editor);
});

it("keeps the Grida model available without agent pickers after a request", async () => {
  const f = fixture({ start: "ready" });
  vi.stubGlobal("grida", f.bridge());
  const container = document.createElement("div");
  container.style.cssText =
    "width: 400px; height: 600px; display:flex; flex-direction: column;";
  document.body.append(container);
  root = createRoot(container);
  root.render(
    <ChatAgents
      value={{
        index: {
          grida: true,
          agent: "codex",
          chatId: "draft",
          chats: [],
          agents: [
            { agent: "codex", available: true },
            { agent: "claude", available: true },
          ],
        },
        changing: false,
        others: [],
        refresh: () => {},
        open: () => {},
      }}
    >
      <NativeAgentPane
        bridge={f.native}
        draftScope={crypto.randomUUID()}
        initialSession={sessionId}
        sideChatPlacement={{ present() {}, withdraw() {} }}
      />
    </ChatAgents>
  );
  await expect.element(page.getByText(history, { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("combobox", { name: "Model connection" }))
    .toBeVisible();
  expect(
    document.querySelector(
      '[aria-label="Choose agent"],[aria-label="Change agent"]'
    )
  ).toBeNull();
});

function localHomeBridge(initial: ChatAgent = "grida", missing?: ChatAgent) {
  let selected = initial;
  const listeners = new Set<() => void>();
  const open = vi.fn<AgentPreferencesBridge["open"]>(async () => {});
  vi.stubGlobal("gridaAgentPreferences", {
    get: async () => ({
      agent: selected,
      agents: (["grida", "claude", "codex"] as const).map((agent) => ({
        agent,
        available: agent !== missing,
      })),
    }),
    set: async (agent) => {
      selected = agent;
      listeners.forEach((listener) => listener());
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open,
  } satisfies AgentPreferencesBridge);

  const preview = vi.fn<AcpHomeBridge["preview"]>(
    async (_workspace, agent) => ({
      models: {
        selected: "default",
        resolvedDefaultId: "preferred",
        options: [
          { id: "default", name: "Recommended" },
          { id: "preferred", name: "Preferred model" },
          { id: "alternate", name: "Alternate model" },
        ],
      },
      mode:
        agent === "claude"
          ? {
              selected: "default",
              options: [
                { id: "default", name: "Ask" },
                { id: "plan", name: "Plan" },
                { id: "bypassPermissions", name: "Full access" },
              ],
            }
          : {
              selected: "agent",
              options: [
                { id: "agent", name: "Auto" },
                { id: "agent-full-access", name: "Full access" },
              ],
            },
    })
  );
  const pickFiles = vi.fn<AcpHomeBridge["pickFiles"]>(async () => [
    "assets/first shot.png",
  ]);
  const start = vi.fn<AcpHomeBridge["start"]>(async () => {});
  vi.stubGlobal("gridaLocalAgents", {
    preview,
    pickFiles,
    start,
    preferGrida: async () => {},
  } satisfies AcpHomeBridge);
  return { preview, pickFiles, start, open };
}

async function expectHomeAgent(name: string) {
  const home = page.getByTestId("desktop-welcome");
  const input = home.getByRole("textbox");
  expect(
    document.querySelector(
      '[aria-label="Choose agent"],[aria-label="Change agent"]'
    )
  ).toBeNull();
  await expect
    .element(
      home.getByRole("heading", { level: 1, name: /What would you like to do/ })
    )
    .toBeVisible();
  await expect
    .element(home.getByRole("heading", { name, exact: true }))
    .not.toBeInTheDocument();
  return input;
}

async function chooseHomeAgent(name: string) {
  // Emulate a save in the separate Settings window.
  const before = page
    .getByTestId("desktop-welcome")
    .getByRole("textbox")
    .element();
  const api = (
    window as Window & { gridaAgentPreferences?: AgentPreferencesBridge }
  ).gridaAgentPreferences;
  if (!api?.set) throw Error("Missing preference fixture");
  await api.set(name.toLowerCase() as ChatAgent);
  await expect.poll(() => before.isConnected).toBe(false);
  return expectHomeAgent(name);
}

it.each(["grida", "claude", "codex"] as const)(
  "starts Home with the saved %s default and links directly to Agent settings",
  async (agent) => {
    const { open, preview, start } = localHomeBridge(agent);
    await mountComposer(fixture({ start: "ready" }), true);
    const input = await expectHomeAgent(agent);
    const model = page.getByRole("combobox", { name: "Model connection" });
    await expect
      .element(model)
      .toHaveTextContent(agent === "grida" ? "GPT-6.2 Sol" : "Preferred model");
    await model.click();
    await click("Agent settings…");
    await expect.poll(() => open.mock.calls.length).toBe(1);
    expect(preview.mock.calls).toEqual(
      agent === "grida" ? [] : [["fixture-workspace", agent]]
    );
    await expect.element(input).toHaveTextContent(draft);
    expect(start).not.toHaveBeenCalled();
  }
);

it("keeps one settings shortcut in the expanded Grida model list", async () => {
  const { open } = localHomeBridge("grida");
  const f = fixture({ start: "ready" });
  const openSettings = vi.fn<() => Promise<void>>();
  const editor = await mountComposer(
    {
      ...f,
      bridge: () => ({
        ...f.bridge(),
        window: { open_settings: openSettings },
      }),
    },
    true
  );
  await expectHomeAgent("Grida");
  await openModels();
  await page.getByRole("option", { name: "Show all models" }).click();
  await expect.element(page.getByText("Manage models")).not.toBeInTheDocument();
  await click("Agent settings…");
  expect(open).toHaveBeenCalledOnce();
  expect(openSettings).not.toHaveBeenCalled();
  await expect.element(modelSearch).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent(draft);
});

it("keeps an unavailable agent selected and offers a way back to Settings", async () => {
  const { open, preview, start } = localHomeBridge("claude", "claude");
  await mountComposer(fixture({ start: "ready" }), true);
  const model = page.getByRole("combobox", { name: "Model connection" });
  await expect.element(model).toHaveTextContent("Claude");
  await expect.element(send).toBeDisabled();
  await model.click();
  await click("Agent settings…");
  expect(open).toHaveBeenCalledOnce();
  expect(preview).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("opens a local chat from Home with its own draft, model, plan and project files", async () => {
  const f = fixture({ start: "ready" });
  const { preview, pickFiles, start } = localHomeBridge();
  const grida = await mountComposer(f, true);
  await expectHomeAgent("Grida");
  const position = grida.getBoundingClientRect();
  const input = await chooseHomeAgent("Claude");
  await expect.element(input).toHaveTextContent("");
  expect(input.element().getBoundingClientRect().top).toBeCloseTo(position.top);
  await expect
    .poll(() => preview.mock.calls)
    .toEqual([["fixture-workspace", "claude"]]);
  const model = page.getByRole("combobox", { name: "Model connection" });
  await expect.element(model).toHaveTextContent("Preferred model");
  await model.click();
  await page.getByRole("option", { name: /Alternate model/ }).click();
  await input.fill("Review these");
  await click("Add to message");
  await page.getByRole("option", { name: "Files", exact: true }).click();
  expect(pickFiles).toHaveBeenCalledExactlyOnceWith("fixture-workspace");
  await expect
    .poll(() =>
      input
        .element()
        .querySelector("[data-workspace-mention]")
        ?.getAttribute("title")
    )
    .toBe("assets/first shot.png");
  await click("Add to message");
  await page.getByRole("option", { name: /Plan mode/ }).click();
  const staged = Promise.withResolvers<void>();
  start.mockReturnValueOnce(staged.promise);
  await send.click();
  await expect
    .poll(() => start.mock.calls)
    .toEqual([
      [
        "fixture-workspace",
        "claude",
        'Review these\n\n[first shot.png](<./assets/first shot.png> "Workspace file")',
        { model: "alternate", mode: "plan" },
      ],
    ]);
  expect(push).not.toHaveBeenCalled();
  staged.resolve();
  await expect.poll(() => push.mock.calls.length).toBe(1);
  expect(f.submissions).toEqual([]);
  await expect.element(await chooseHomeAgent("Grida")).toHaveTextContent(draft);
});

it.each([
  ["Claude", "claude", "bypassPermissions", "Ask for approval"],
  ["Codex", "codex", "agent-full-access", "Auto"],
] as const)(
  "reviews %s Full access on Home for one new chat",
  async (name, agent, id, initial) => {
    const { start } = localHomeBridge();
    await mountComposer(fixture({ start: "ready" }), true);
    const input = await chooseHomeAgent(name);
    await input.fill("Keep this draft");
    const dialog = page.getByRole("alertdialog", {
      name: "Enable Full access?",
    });
    const review = async () => {
      await click("Access: " + initial);
      await page.getByRole("button", { name: /^Full access/ }).click();
      await expect.element(dialog).toHaveTextContent("Fixture workspace");
      await expect
        .element(dialog)
        .toHaveTextContent(name + " can read and edit");
    };
    await review();
    await click("Cancel");
    await expect.element(input).toHaveTextContent("Keep this draft");
    await review();
    await click("Enable");
    const full = page.getByRole("button", { name: "Access: Full access" });
    await expect.element(full).toBeVisible();
    await expect.element(input).toHaveTextContent("Keep this draft");
    await chooseHomeAgent("Grida");
    await expect
      .element(await chooseHomeAgent(name))
      .toHaveTextContent("Keep this draft");
    await review();
    await click("Enable");
    await expect.element(full).toBeVisible();
    expect(start).not.toHaveBeenCalled();
    await send.click();
    await expect
      .poll(() => start.mock.calls)
      .toEqual([
        [
          "fixture-workspace",
          agent,
          "Keep this draft",
          { mode: { id, confirmed: true } },
        ],
      ]);
    await expect.element(dialog).not.toBeInTheDocument();
  }
);

it("keeps Grida's subscription warning out of local Home composers", async () => {
  const f = fixture({ start: "ready" });
  localHomeBridge();
  await mountComposer(f, true);
  await expectHomeAgent("Grida");
  const reconnect = page.getByRole("button", {
    name: "Reconnect ChatGPT",
    exact: true,
  });
  const warning = page.getByText("ChatGPT signed out", { exact: true });
  await f.subscription.sign_out();
  await expect.element(reconnect).toBeVisible();
  await expect.element(warning).toBeVisible();
  for (const agent of ["Claude", "Codex"]) {
    const editor = await chooseHomeAgent(agent);
    await expect.element(reconnect).not.toBeInTheDocument();
    await expect.element(warning).not.toBeInTheDocument();
    await editor.fill("Local draft");
    await expect.element(send).toBeEnabled();
  }
  await expect.element(await chooseHomeAgent("Grida")).toHaveTextContent(draft);
  await expect.element(reconnect).toBeVisible();
  expect(f.subscription.connect).not.toHaveBeenCalled();
  expect(f.submissions).toEqual([]);
});

it("isolates Home drafts across agents and destinations, keeps failures and supports empty entry", async ({
  onTestFinished,
}) => {
  const f = fixture({ start: "ready" });
  const bridge = f.bridge();
  const [managed] = await bridge.workspaces.list();
  vi.spyOn(bridge.workspaces, "list").mockResolvedValue([
    managed,
    {
      ...managed,
      id: "other-workspace",
      name: "Other project",
      is_default: false,
    },
  ]);
  onTestFinished(() => localStorage.removeItem("grida.homeWorkspace"));
  const { preview, start } = localHomeBridge();
  await mountComposer({ ...f, bridge: () => bridge }, true);
  const codex = await chooseHomeAgent("Codex");
  await codex.fill("Local message");
  start.mockRejectedValueOnce(new Error("Start refused"));
  await send.click();
  await expect.element(page.getByText("Start refused")).toBeVisible();
  expect(push).not.toHaveBeenCalled();
  await expect.element(await chooseHomeAgent("Grida")).toHaveTextContent(draft);
  await expect
    .element(await chooseHomeAgent("Codex"))
    .toHaveTextContent("Local message");
  await click("Access: Auto");
  await page.getByRole("button", { name: /^Full access/ }).click();
  await click("Enable");
  await expect
    .element(page.getByRole("button", { name: "Access: Full access" }))
    .toBeVisible();
  await page.getByTestId("desktop-home-workspace-picker").click();
  await page.getByRole("option", { name: "Other project" }).click();
  await expect
    .element(page.getByRole("button", { name: "Access: Auto" }))
    .toBeVisible();
  await expect
    .poll(() => preview.mock.calls.at(-1))
    .toEqual(["other-workspace", "codex"]);
  await click("Open workspace");
  expect(start.mock.calls).toEqual([
    ["fixture-workspace", "codex", "Local message", undefined],
    ["other-workspace", "codex", "", undefined],
  ]);
  expect(push).toHaveBeenCalledTimes(1);
  expect(f.submissions).toEqual([]);
});

it("shows the last resolved model on Home without sending cached choices", async () => {
  const { preview, start } = localHomeBridge("claude");
  await mountComposer(fixture({ start: "ready" }), true);
  const model = page.getByRole("combobox", { name: "Model connection" });
  await expect.element(model).toHaveTextContent("Preferred model");
  await expect.element(model).toHaveAttribute("aria-busy", "false");
  await chooseHomeAgent("Grida");
  const pending =
    Promise.withResolvers<Awaited<ReturnType<AcpHomeBridge["preview"]>>>();
  preview.mockReturnValueOnce(pending.promise);
  const input = await chooseHomeAgent("Claude");
  await expect.element(model).toHaveAttribute("aria-busy", "true");
  await expect.element(model).toHaveTextContent("Preferred model");
  await input.fill("While loading");
  await send.click();
  expect(start).toHaveBeenCalledExactlyOnceWith(
    "fixture-workspace",
    "claude",
    "While loading",
    undefined
  );
  pending.resolve({});
});

it("ignores file picks and model loads from an earlier visit to the same Home draft", async () => {
  const f = fixture({ start: "ready" });
  const { preview, pickFiles, start } = localHomeBridge();
  const stale =
    Promise.withResolvers<Awaited<ReturnType<AcpHomeBridge["preview"]>>>();
  const files = Promise.withResolvers<string[]>();
  preview.mockReturnValueOnce(stale.promise);
  pickFiles.mockReturnValueOnce(files.promise);
  await mountComposer(f, true);
  const first = await chooseHomeAgent("Claude");
  await first.fill("Review this");
  await click("Add to message");
  await page.getByRole("option", { name: "Files", exact: true }).click();
  expect(pickFiles).toHaveBeenCalledExactlyOnceWith("fixture-workspace");
  await chooseHomeAgent("Grida");
  const reopened = await chooseHomeAgent("Claude");
  await expect.element(reopened).toHaveTextContent("Review this");
  const model = page.getByRole("combobox", { name: "Model connection" });
  await expect.element(model).toHaveTextContent("Preferred model");
  files.resolve(["stale.txt"]);
  stale.resolve({
    models: {
      selected: "stale",
      options: [{ id: "stale", name: "Stale model" }],
    },
  });
  await send.click();
  expect(start).toHaveBeenCalledExactlyOnceWith(
    "fixture-workspace",
    "claude",
    "Review this",
    undefined
  );
  await expect.element(model).toHaveTextContent("Preferred model");
});
