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
  NativeChatProfileCatalog,
  NativeChatProfileChoice,
  NativeChatSelection,
  NativeChatSelectionTarget,
  NativeChatTurnCapabilities,
} from "@grida/desktop-bridge";
import { __unsafe_reset_for_tests as resetSubscription } from "@/lib/desktop/chatgpt-subscription";
import DesktopHomePage from "../home/home-page";
import { NativeAgentPane } from "./native-agent-pane";
import "@/app/ui.css";

vi.mock("@/app/(library)/library/attachment", () => ({
  readLibraryAttachment: async () => null,
}));
vi.mock("../shared/agent-library-attachment-picker", () => ({
  AgentLibraryAttachmentPicker: () => null,
}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

type Subscription = NonNullable<DesktopBridge["chatgpt"]>;

const original: NativeChatProfileChoice = {
  id: "a".repeat(64),
  connection: "ChatGPT Subscription",
  model: "GPT-6.2 Sol",
  subscriptionModelId: "gpt-6.2-sol",
  reasoning: true,
  ultra: true,
};
const replacement: NativeChatProfileChoice = {
  ...original,
  id: "b".repeat(64),
};
const newlyOffered: NativeChatProfileChoice = {
  ...original,
  id: "c".repeat(64),
  model: "GPT-6.2 New Offer",
  subscriptionModelId: "gpt-6.2-new-offer",
};
const draft = "Keep this draft after reconnecting.";
const history = "Previously accepted request";
const sessionId = "saved-chat";
const modelId = "gpt-6.2-sol";
const send = page.getByRole("button", { name: "Send", exact: true });
const modelSearch = page.getByPlaceholder("Search all models…");
const success = page.getByText("ChatGPT reconnected", { exact: true });

function fixture({
  start = "reauthenticationRequired",
  legacy = false,
  retireAttachment = false,
  welcomeGeneric = false,
}: {
  start?: NativeChatProfileCatalog["subscriptionIssue"] | "ready";
  legacy?: boolean;
  retireAttachment?: boolean;
  welcomeGeneric?: boolean;
} = {}) {
  let issue: NativeChatProfileCatalog["subscriptionIssue"] =
    start === "ready" ? undefined : start;
  let change: ChatGptSubscriptionChange = { revision: 0, phase: "settled" };
  let connection = start === "ready" ? original : undefined;
  let pending: PromiseWithResolvers<ChatGptConnectResult> | undefined;
  let selectionRevision = 1;
  let activeAttachment: string | undefined;
  let attachmentRevision = 0;
  let reconnectCompleted = false;
  let verifiedRenewal = false;
  let selected: NativeChatSelection = {
    profileId: original.id,
    modelId,
    effort: "high",
    speed: "fast",
  };
  const listeners = new Set<(event: ChatGptSubscriptionChange) => void>();
  const notify = (phase: ChatGptSubscriptionChange["phase"]) => {
    change = { revision: change.revision + 1, phase };
    for (const listen of listeners) listen(change);
  };
  const status = () => ({
    configured: true,
    signed_in:
      !!connection || issue === "unavailable" || issue === "noCompatibleModels",
    ready:
      !!connection || issue === "unavailable" || issue === "noCompatibleModels",
    signing_in: change.phase === "signingIn",
    // Success with the same label does not prove account identity.
    account: connection ? { email: "same-label@example.invalid" } : undefined,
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
      connection = undefined;
      verifiedRenewal = false;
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

  const equivalent = () =>
    verifiedRenewal && connection && selected.profileId === original.id
      ? { ...selected, profileId: connection.id }
      : selected;
  const selection = (target: NativeChatSelectionTarget) => ({
    target,
    revision: selectionRevision,
    selection: equivalent(),
    available: connection?.id === equivalent().profileId,
  });
  const profiles = (): NativeChatProfileCatalog => ({
    modelChanges: true,
    inputRoutes: true,
    active: null,
    subscriptionIssue: issue,
    newChatDefault: equivalent(),
    choices: connection
      ? [connection, ...(reconnectCompleted ? [newlyOffered] : [])]
      : [],
    saved: [
      {
        ...original,
        available: verifiedRenewal || connection?.id === original.id,
        ...(connection?.id === replacement.id &&
          (verifiedRenewal
            ? { renewedSubscriptionProfileId: replacement.id }
            : {
                subscriptionIssue: "unverifiedAccount" as const,
                currentSubscriptionProfileId: replacement.id,
              })),
      },
      ...(connection?.id === selected.profileId && connection.id !== original.id
        ? [{ ...connection, available: true }]
        : []),
    ],
  });
  const capabilities = (): NativeChatTurnCapabilities =>
    connection?.id === equivalent().profileId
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
    welcomeProfiles: async () =>
      welcomeGeneric
        ? {
            ...profiles(),
            saved:
              connection?.id === selected.profileId
                ? []
                : [
                    {
                      id: selected.profileId!,
                      connection: "Saved connection",
                      model: selected.modelId,
                      available: false,
                    },
                  ],
          }
        : profiles(),
    selection: async (target) => selection(target),
    updateSelection: vi.fn<NonNullable<DesktopNativeChat["updateSelection"]>>(
      async (target, revision, _operation, choice) => {
        if (revision !== selectionRevision)
          throw new Error("selection_revision_changed");
        if (!connection || choice.profileId !== connection.id)
          throw new Error("native_chat_profile_unavailable");
        selected = { ...choice, modelId };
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
        _text,
        _regime,
        _effort,
        _svg,
        revision
      ) => {
        requireAttachment(attachmentId);
        if (connection?.id !== equivalent().profileId)
          throw new Error("native_chat_profile_unavailable");
        if (revision !== selectionRevision)
          throw new Error("native_chat_selection_revision_changed");
        if (equivalent() !== selected) {
          selected = equivalent();
          selectionRevision++;
        }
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
    transcript: async () => [
      { messageId: "accepted", role: "user", text: history },
    ],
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
    attachmentId: () => activeAttachment,
    checking() {
      if (retireAttachment) activeAttachment = undefined;
      notify("checking");
    },
    complete(profile: NativeChatProfileChoice, sameAccount = false) {
      connection = profile;
      issue = undefined;
      reconnectCompleted = true;
      verifiedRenewal = sameAccount;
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
});

async function mountComposer(f: ReturnType<typeof fixture>, home = false) {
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
  await userEvent.fill(editor, draft);
  return editor;
}

async function click(name: string) {
  await page.getByRole("button", { name, exact: true }).click();
}

async function openModels() {
  await page.getByRole("combobox", { name: "Model connection" }).click();
  await click(original.model);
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
  await settings
    .getByRole("button", { name: "ChatGPT Subscription", exact: true })
    .click();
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

async function reconnectFromSettings(
  profile: NativeChatProfileChoice,
  sameAccount = false
) {
  const f = fixture({ retireAttachment: true });
  const editor = await mountComposer(f);
  const originalAttachment = f.attachmentId();
  expect(originalAttachment).toBeDefined();
  const settings = await openSettings(f);
  const reconnect = page.getByRole("button", {
    name: "Reconnect ChatGPT",
    exact: true,
  });
  const progress = page.getByText(/finish signing in in your browser/i);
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
    f.complete(profile, sameAccount);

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
      saved: [{ ...original, available: false }],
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
  {
    explanation: "an unchanged connection",
    profile: original,
    sameAccount: false,
  },
  {
    explanation: "a renewed connection to the verified account",
    profile: replacement,
    sameAccount: true,
  },
])(
  "keeps one available saved model and the draft for $explanation",
  async ({ profile, sameAccount }) => {
    const recovered = await reconnectFromSettings(profile, sameAccount);
    await expect.element(success).toBeVisible();
    expect(success.elements()).toHaveLength(1);
    const sameModel = page
      .getByRole("option")
      .filter({ hasText: original.model });
    await expect.element(sameModel).toBeEnabled();
    expect(sameModel.elements()).toHaveLength(1);
    await expect
      .element(
        page.getByRole("button", { name: "Use current account", exact: true })
      )
      .not.toBeInTheDocument();
    await click("Back to effort");
    await expectRecoveredChat(recovered);

    // The first send remains a deliberate user action and uses the fresh attachment.
    await send.click();
    const submit = vi.mocked(recovered.f.native.submitInRegime!);
    await expect.poll(() => submit.mock.calls.length).toBe(1);
    expect(submit.mock.lastCall?.slice(0, 6)).toEqual([
      "submit",
      recovered.f.attachmentId(),
      expect.any(String),
      draft,
      "act",
      "high",
    ]);
    expect(submit.mock.lastCall?.[7]).toBe(1);
    expect(recovered.f.native.updateSelection).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await page.getByRole("combobox", { name: "Model connection" }).click();
    await click("Reset effort");
    await expect
      .poll(() => vi.mocked(recovered.f.native.updateSelection!).mock.lastCall)
      .toEqual([
        { sessionId },
        sameAccount ? 2 : 1,
        expect.any(String),
        expect.objectContaining({ profileId: profile.id, effort: "medium" }),
      ]);
  }
);

it("keeps the chat blocked on the unverified account until the person chooses it", async () => {
  const recovered = await reconnectFromSettings(replacement);
  await expect.element(send).toBeDisabled();
  await expect.element(success).not.toBeInTheDocument();
  await page
    .getByRole("dialog")
    .getByRole("button", {
      name: "Use current account",
      exact: true,
    })
    .click();
  expect(recovered.f.native.updateSelection).toHaveBeenCalledExactlyOnceWith(
    { sessionId },
    1,
    expect.any(String),
    expect.objectContaining({ profileId: replacement.id })
  );
  await expectRecoveredChat(recovered);
  await send.click();
  await expect
    .poll(() => vi.mocked(recovered.f.native.submitInRegime!).mock.calls.length)
    .toBe(1);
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
    .element(page.getByText(/finish signing in in your browser/i).first())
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

it("keeps a Home draft blocked until the person chooses the current ChatGPT account", async () => {
  const f = fixture({ start: "ready", welcomeGeneric: true });
  const editor = await mountComposer(f, true);
  await openModels();
  await expect.element(send).toBeEnabled();
  await f.subscription.sign_out();
  const reconnect = page.getByRole("button", {
    name: "Reconnect ChatGPT",
    exact: true,
  });
  await reconnect.last().click();
  await expect
    .element(page.getByText(/finish signing in in your browser/i).first())
    .toBeVisible();
  f.checking();
  await expect
    .element(page.getByText(/checking models/i).first())
    .toBeVisible();
  f.complete(replacement);
  await expect
    .element(page.getByRole("option", { name: newlyOffered.model }))
    .toBeVisible();
  await expect.element(send).toBeDisabled();
  const useCurrent = page.getByRole("button", {
    name: "Use current account",
    exact: true,
  });
  await useCurrent.last().click();
  await expect.element(send).toBeEnabled();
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

it("keeps a Home draft and its offered default after the same account signs in again", async () => {
  const f = fixture({ start: "ready" });
  const editor = await mountComposer(f, true);
  await openModels();
  await f.subscription.sign_out();
  await page
    .getByRole("button", { name: "Reconnect ChatGPT", exact: true })
    .last()
    .click();
  f.checking();
  f.complete(replacement, true);
  await expect.element(send).toBeEnabled();
  const choice = page.getByRole("option").filter({ hasText: original.model });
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
