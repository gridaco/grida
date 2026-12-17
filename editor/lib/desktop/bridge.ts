/**
 * GRIDA-SEC-008 — renderer adapter for the secret-free ChatGPT capability.
 *
 * Typed client for the Grida Desktop bridge exposed by the bundled renderer's
 * preload.
 *
 * Renderer components use this client to access `window.grida`. The desktop
 * host owns native IPC.
 *
 * GRIDA-SEC-004 — the preload exposes the bridge only to top-level documents
 * on admitted routes at the Desktop application origin.
 */

import { useSyncExternalStore } from "react";
import {
  BYOK_PROVIDER_IDS,
  BYOK_PROVIDER_METADATA,
  OPENAI_PROJECT_PROVIDER_ID,
  OLLAMA_ENDPOINT_PRESET,
  mergeProbedModels,
  resolveEndpointModel,
  resolveEndpointModels,
  type ByokProviderId,
  type ProviderId,
  type ChatGptSubscriptionStatus,
  type EndpointModelEntry,
  type EndpointModelOverrides,
  type EndpointModelSpec,
  type EndpointProviderConfig,
  type GGModelsView,
  type VisualModelCatalogueView,
  type ProbedEndpointModel,
  type ImageGenerateRequest,
  type ImageGenerateResult,
  type MusicGenerateRequest,
  type MusicGenerateResult,
  type SoundEffectGenerateRequest,
  type SoundEffectGenerateResult,
  type TextToSpeechGenerateRequest,
  type TextToSpeechGenerateResult,
  type TextToSpeechListVoicesResult,
  type TextToSpeechVoice,
  type ThreeDGenerateRequest,
  type ThreeDGenerateResult,
  type ThreeDInputImage,
  type RigCheckRequest,
  type RigCheckResult,
  type RiggingGenerateRequest,
  type RiggingGenerateResult,
  type ModelGenerationGenerateRequest,
  type ModelGenerationGenerateResult,
  type VideoGenerateRequest,
  type VideoGenerateResult,
} from "@grida/ai-host";
import type {
  DesktopBridge,
  ChatGptConnectResult,
  ChatGptSubscriptionChange,
  DesktopMediaReadResult,
  DesktopMediaSaveCopyResult,
  DesktopHostAppId,
  DesktopHostAppInfo,
  DesktopSettingsSection,
  DesktopVoiceProvider,
  DesktopVoiceSettings,
  DesktopVoiceSettingsPatch,
  DesktopVoiceTranscriptionRequest,
  DesktopVoiceTranscriptionResult,
  MediaItem,
  NativeEditorSurfaceSnapshot,
  NavigationState,
  Workspace,
  WorkspaceChangeEvent,
  WorkspaceCreateInput,
  WorkspaceFsEntry,
  WorkspaceReadFileBytesResult,
  WorkspaceReadFileResult,
  WorkspaceWriteFileResult,
} from "@grida/desktop-bridge";
import { WorkspaceHistory } from "./workspace-history";
import {
  DESKTOP_BRIDGE_PROTOCOL,
  DESKTOP_HOST_APP_IDS,
} from "@grida/desktop-bridge";

export {
  BYOK_PROVIDER_IDS,
  BYOK_PROVIDER_METADATA,
  OLLAMA_ENDPOINT_PRESET,
  mergeProbedModels,
  resolveEndpointModel,
  resolveEndpointModels,
  type EndpointModelEntry,
  type EndpointModelOverrides,
  type EndpointModelSpec,
  type EndpointProviderConfig,
  type ProbedEndpointModel,
  type ImageGenerateRequest,
  type ImageGenerateResult,
  type MusicGenerateRequest,
  type MusicGenerateResult,
  type SoundEffectGenerateRequest,
  type SoundEffectGenerateResult,
  type TextToSpeechGenerateRequest,
  type TextToSpeechGenerateResult,
  type TextToSpeechListVoicesResult,
  type TextToSpeechVoice,
  type ThreeDGenerateRequest,
  type ThreeDGenerateResult,
  type ThreeDInputImage,
  type RigCheckRequest,
  type RigCheckResult,
  type RiggingGenerateRequest,
  type RiggingGenerateResult,
  type ModelGenerationGenerateRequest,
  type ModelGenerationGenerateResult,
  type VideoGenerateRequest,
  type VideoGenerateResult,
  type ByokProviderId,
  type ByokProviderMetadata,
  type ProviderId,
  type ChatGptSubscriptionAccount,
  type ChatGptSubscriptionStatus,
} from "@grida/ai-host";

export type {
  ChatGptConnectResult,
  DesktopBridge,
  DesktopCapabilities,
  DesktopNativeCapabilities,
  FileReadResult,
  FileWriteResult,
  HandshakeResponse,
  DesktopMediaReadResult,
  MediaItem,
  NavigationState,
  OpenDialogOptions,
  RecentEntry,
  SaveDialogOptions,
  Workspace,
  WorkspaceChangeEvent,
  WorkspaceFsEntry,
  WorkspaceReadFileBytesResult,
  WorkspaceReadFileResult,
  WorkspaceWriteFileResult,
} from "@grida/desktop-bridge";

export { DESKTOP_BRIDGE_PROTOCOL, DESKTOP_HOST_APP_IDS };
export type {
  DesktopVoiceProvider,
  DesktopVoiceSettings,
  DesktopVoiceSettingsPatch,
  DesktopVoiceTranscriptionRequest,
  DesktopVoiceTranscriptionResult,
};

export type HostAppId = DesktopHostAppId;

export type HostAppInfo = {
  id: HostAppId;
  label: string;
  installed: boolean;
  supports: Array<"workspace">;
};

declare global {
  interface Window {
    grida?: DesktopBridge;
  }
}

export type DesktopBridgeStatus =
  | { kind: "missing" }
  | { kind: "unsupported"; protocol: unknown }
  | { kind: "ready"; bridge: DesktopBridge };

/**
 * The single "no bridge" instance. `useSyncExternalStore` compares
 * snapshots by reference, so every "missing" code path must return
 * *this* object — a fresh `{ kind: "missing" }` literal each call looks
 * like a perpetual state change and triggers the getServerSnapshot
 * infinite-loop warning.
 */
const MISSING_STATUS: DesktopBridgeStatus = { kind: "missing" };

// Memoized so repeated calls return a stable reference while
// `window.grida` is unchanged. The bridge is installed once and never
// torn down, so this only ever transitions missing → ready/unsupported.
let cachedStatus: DesktopBridgeStatus = MISSING_STATUS;
let cachedCandidate: DesktopBridge | undefined;
let statusComputed = false;

/**
 * Inspect the bridge without collapsing "browser" and "old desktop app"
 * into the same state. Safe to call during SSR.
 */
export function getDesktopBridgeStatus(): DesktopBridgeStatus {
  if (typeof window === "undefined") return MISSING_STATUS;
  const candidate = (window as Window).grida;
  if (statusComputed && cachedCandidate === candidate) {
    return cachedStatus;
  }
  statusComputed = true;
  cachedCandidate = candidate;
  if (typeof candidate !== "object" || candidate === null) {
    cachedStatus = MISSING_STATUS;
  } else if (candidate.protocol !== DESKTOP_BRIDGE_PROTOCOL) {
    cachedStatus = { kind: "unsupported", protocol: candidate.protocol };
  } else {
    cachedStatus = { kind: "ready", bridge: candidate };
  }
  return cachedStatus;
}

/**
 * Return the bridge if the page is currently running inside a compatible
 * desktop app, else `null`. Safe to call during SSR.
 */
export function getDesktopBridge(): DesktopBridge | null {
  const status = getDesktopBridgeStatus();
  return status.kind === "ready" ? status.bridge : null;
}

/**
 * Reactive variant of {@link getDesktopBridge}. Returns `null` during
 * SSR and on the first client render, then flips to the bridge once the
 * preload has installed it.
 *
 * Why `useSyncExternalStore` for a value that never changes once set:
 * the preload installs `window.grida` synchronously at preload-run time,
 * which can still race with React mount. A single post-mount re-snapshot is enough; the
 * bridge is never torn down for the session.
 */
export function useDesktopBridge(): DesktopBridge | null {
  return useSyncExternalStore(
    subscribeToBridge,
    getDesktopBridge,
    getServerBridgeSnapshot
  );
}

function subscribeToBridge(callback: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  // One post-mount re-snapshot catches preload/React mount ordering.
  // Don't fake reactivity with `popstate` — the bridge is never revoked
  // mid-session, so there's nothing else to react to.
  const timer = window.setTimeout(callback, 0);
  return () => window.clearTimeout(timer);
}

function getServerBridgeSnapshot(): DesktopBridge | null {
  return null;
}

/**
 * Thrown when a namespace below is invoked but `window.grida` isn't
 * installed. This can happen outside the Desktop renderer or before preload
 * setup completes.
 *
 * Single source of truth — every namespace below funnels through
 * `bridgeOrThrow()` so the error class only exists once.
 */
export class DesktopBridgeMissingError extends Error {
  constructor() {
    super("desktop bridge not available — `window.grida` is undefined");
    this.name = "DesktopBridgeMissingError";
  }
}

function bridgeOrThrow(): DesktopBridge {
  const b = getDesktopBridge();
  if (!b) throw new DesktopBridgeMissingError();
  return b;
}

/* ─────────────────────── secrets namespace ───────────────────── */

export const BYOK_PROVIDER_LABELS = Object.fromEntries(
  BYOK_PROVIDER_METADATA.map((provider) => [provider.id, provider.label])
) as Record<ByokProviderId, string>;

/**
 * GRIDA-SEC-004 — there is **no `get` method** on the bridge or here.
 * The renderer can only check presence (`has`), `set`, or `delete`.
 * The agent host uses stored keys internally when calling BYOK providers;
 * even if a hypothetical XSS bypassed preload path-scoping it could
 * not exfiltrate the secret material. Mirrors the constraint
 * documented at {@link DesktopBridge.secrets}.
 */
export namespace secrets {
  /** Iteration helper so callers don't reach into the const tuple. */
  export function byokProviders(): ReadonlyArray<ByokProviderId> {
    return BYOK_PROVIDER_METADATA.map((provider) => provider.id);
  }

  export function byokProviderMetadata() {
    return BYOK_PROVIDER_METADATA;
  }

  // Provider ids here are BYOK ids OR configured endpoint ids —
  // a keyed gateway stores its key under its endpoint id through these
  // same helpers. The agent host validates membership; unknown ids 400.

  export async function hasKey(providerId: ProviderId): Promise<boolean> {
    return await bridgeOrThrow().secrets.has(providerId);
  }

  /**
   * Reject empty / whitespace-only keys client-side. The agent host
   * enforces the same rule in its secret-write validation,
   * but failing fast here keeps the UI responsive without a
   * round-trip.
   */
  export async function setKey(
    providerId: ProviderId,
    key: string
  ): Promise<void> {
    if (key.trim().length === 0) {
      throw new Error("Key cannot be empty.");
    }
    await bridgeOrThrow().secrets.set(providerId, key);
  }

  export async function deleteKey(providerId: ProviderId): Promise<void> {
    await bridgeOrThrow().secrets.delete(providerId);
  }

  /**
   * Native confirm dialog for the destructive "Remove key" action.
   * Returns `true` if the user clicked the destructive option. Lives
   * in the secrets namespace (not a generic dialog helper) so the
   * settings page never needs to import the raw bridge — keeping the
   * GRIDA-SEC-004 surface visible at the import sites.
   *
   * Buttons are ordered `[remove, cancel]` so `default_id: 1` (cancel)
   * matches platform convention for destructive prompts.
   */
  export async function confirmDeleteKey(
    providerId: ProviderId,
    /** Display name override — endpoint ids have no BYOK label. */
    displayLabel?: string
  ): Promise<boolean> {
    const label =
      displayLabel ??
      BYOK_PROVIDER_LABELS[providerId as ByokProviderId] ??
      providerId;
    const choice = await bridgeOrThrow().dialog.confirm({
      message: `Remove ${label} key?`,
      detail:
        providerId === "gg"
          ? "This removes the saved key from Desktop and the Grida CLI when they share the same Grida home."
          : "The desktop app will stop using this key. You can add it back any time.",
      buttons: ["Remove", "Cancel"],
      default_id: 1,
      cancel_id: 1,
    });
    return choice === 0;
  }
}

/* ─────────────────────── providers namespace ─────────────────── */

/**
 * Endpoint provider config — user-configured OpenAI-
 * compatible endpoints (Ollama preset, self-hosted gateways). Plain
 * readable config, unlike `secrets`: the renderer may list configs back.
 * A keyed gateway stores its key via the `secrets` namespace under the
 * endpoint's id; this namespace never carries credentials.
 *
 * The bridge field is OPTIONAL (older desktop binaries) — UI must gate
 * on {@link providers.isSupported}.
 */
export namespace providers {
  export function supportsGgModels(): boolean {
    return typeof getDesktopBridge()?.providers?.gg_models === "function";
  }
  export async function ggModels(): Promise<GGModelsView | null> {
    const bridge = getDesktopBridge()?.providers;
    return bridge?.gg_models ? bridge.gg_models() : null;
  }

  export function supportsOpenAiImages(bridge = getDesktopBridge()): boolean {
    return bridge?.caps?.media?.openai_images === true;
  }

  export async function visualModels(
    bridge = getDesktopBridge()
  ): Promise<VisualModelCatalogueView | null> {
    const native = bridge?.providers;
    if (!native?.visual_models) return null;
    const catalogue = await native.visual_models();
    if (supportsOpenAiImages(bridge)) return catalogue;
    return {
      ...catalogue,
      image: catalogue.image.flatMap((card) => {
        const { [OPENAI_PROJECT_PROVIDER_ID]: openAi, ...otherProviders } =
          card.providers;
        if (!openAi) return [card];
        return Object.keys(otherProviders).length
          ? [{ ...card, providers: otherProviders }]
          : [];
      }),
    };
  }

  export function isSupported(): boolean {
    return getDesktopBridge()?.providers != null;
  }

  export async function listEndpoints(): Promise<EndpointProviderConfig[]> {
    const bridge = bridgeOrThrow().providers;
    if (!bridge) return [];
    return await bridge.list_endpoints();
  }

  export async function setEndpoint(
    config: EndpointProviderConfig
  ): Promise<void> {
    const bridge = bridgeOrThrow().providers;
    if (!bridge) throw new DesktopBridgeMissingError();
    await bridge.set_endpoint(config);
  }

  /** Both capabilities identify hosts whose Connect/Save consent is durable. */
  export function supportsEndpointConsent(): boolean {
    const native = getDesktopBridge()?.providers;
    return (
      typeof native?.endpoint_authorization === "function" &&
      typeof native.update_endpoint_models === "function"
    );
  }

  export async function endpointAuthorization(
    id: string,
    baseUrl: string
  ): Promise<boolean> {
    const native = bridgeOrThrow().providers;
    if (!native?.endpoint_authorization) throw new DesktopBridgeMissingError();
    return await native.endpoint_authorization(id, baseUrl);
  }

  /** Discovery cannot authorize a destination or overwrite human settings. */
  export async function updateEndpointModels(update: {
    id: string;
    base_url: string;
    models: ProbedEndpointModel[];
  }): Promise<void> {
    const native = bridgeOrThrow().providers;
    if (!native?.update_endpoint_models) throw new DesktopBridgeMissingError();
    await native.update_endpoint_models(update);
  }

  export async function deleteEndpoint(id: string): Promise<void> {
    const bridge = bridgeOrThrow().providers;
    if (!bridge) throw new DesktopBridgeMissingError();
    await bridge.delete_endpoint(id);
  }

  /**
   * Discover the models an endpoint serves. The fetch happens on the
   * agent host — the renderer's origin cannot reach a local Ollama
   * directly (CORS). Throws when the bridge predates the surface or the
   * endpoint is unreachable; callers fall back to manual entry.
   */
  export async function probeEndpoint(baseUrl: string): Promise<{
    source: "ollama" | "openai";
    models: ProbedEndpointModel[];
  }> {
    const bridge = bridgeOrThrow().providers;
    if (!bridge?.probe_endpoint) throw new DesktopBridgeMissingError();
    return await bridge.probe_endpoint(baseUrl);
  }

  /**
   * Reveal `endpoints.json` (the hand-editable config — `overrides` for
   * power users live there) in the OS file manager. Returns `false` when
   * the host lacks the capability. Callers hide the affordance.
   */
  export async function revealConfigFile(): Promise<boolean> {
    if (!canRevealConfigFile()) return false;
    const bridge = getDesktopBridge()!;
    const { path } = await bridge.providers!.info();
    await bridge.shell.show_item_in_folder(path);
    return true;
  }

  /** Whether {@link revealConfigFile} can work in this host. */
  export function canRevealConfigFile(): boolean {
    const bridge = getDesktopBridge();
    return Boolean(bridge?.providers?.info && bridge.caps.native.shell);
  }

  /**
   * Native confirm for the destructive "Remove endpoint" action —
   * same convention as `secrets.confirmDeleteKey`.
   */
  export async function confirmDeleteEndpoint(label: string): Promise<boolean> {
    const choice = await bridgeOrThrow().dialog.confirm({
      message: `Remove ${label}?`,
      detail:
        "The agent will stop using this endpoint and its registered models. You can add it back any time.",
      buttons: ["Remove", "Cancel"],
      default_id: 1,
      cancel_id: 1,
    });
    return choice === 0;
  }
}

/* ─────────────────────── account namespace ────────────────────── */

/** Global Grida-account lifecycle owned by the native entry controller. */
export namespace account {
  export async function signOut(): Promise<void> {
    const native = bridgeOrThrow().account;
    if (!native) throw new DesktopBridgeMissingError();
    await native.sign_out();
  }
}

/* ───────────────────── onboarding namespace ───────────────────── */

/**
 * Purpose-scoped first-run workspace operations. Electron main owns both the
 * daemon credential and the native picker; this renderer sees only Workspace
 * DTOs and cannot turn onboarding access into a general daemon capability.
 */
export namespace onboarding {
  export async function getDefaultWorkspace(): Promise<Workspace | null> {
    const native = bridgeOrThrow().onboarding;
    if (!native) throw new DesktopBridgeMissingError();
    return await native.get_default_workspace();
  }

  export async function chooseWorkspace(): Promise<Workspace | null> {
    const native = bridgeOrThrow().onboarding;
    if (!native) throw new DesktopBridgeMissingError();
    return await native.choose_workspace();
  }
}

/* ─────────────────────── ChatGPT namespace ────────────────────── */

/**
 * Native ChatGPT-subscription provider controls. This is separate from ACP:
 * Grida remains the agent and uses the signed-in account only as a model
 * provider. Results are secret-free status objects, except for the explicit
 * normal cancellation outcome returned by connect.
 */
export namespace chatgpt {
  let legacyChange: ChatGptSubscriptionChange = {
    phase: "settled",
    revision: 0,
  };
  let legacyOperation: object | undefined;
  const legacyObservers = new Set<(state: ChatGptSubscriptionChange) => void>();

  function emitLegacy(phase: ChatGptSubscriptionChange["phase"]) {
    legacyChange = { phase, revision: legacyChange.revision + 1 };
    for (const listener of legacyObservers) listener(legacyChange);
  }

  async function mutate<T>(
    bridge: NonNullable<DesktopBridge["chatgpt"]>,
    start: ChatGptSubscriptionChange["phase"] | undefined,
    action: () => Promise<T>,
    didDrain?: (value: T) => boolean
  ): Promise<T> {
    if (bridge.onChange) return await action();
    // Binaries without the event only report changes initiated in this renderer.
    const operation = {};
    legacyOperation = operation;
    if (start) emitLegacy(start);
    try {
      const result = await action();
      if (legacyOperation === operation && didDrain?.(result))
        emitLegacy("checking");
      return result;
    } finally {
      if (legacyOperation === operation) {
        legacyOperation = undefined;
        emitLegacy("settled");
      }
    }
  }

  export function isSupported(): boolean {
    return getDesktopBridge()?.chatgpt != null;
  }

  export async function connect(): Promise<ChatGptConnectResult> {
    const bridge = bridgeOrThrow().chatgpt;
    if (!bridge) throw new DesktopBridgeMissingError();
    return await mutate(
      bridge,
      "signingIn",
      () => bridge.connect(),
      (result) => !("outcome" in result)
    );
  }

  export async function cancel(): Promise<void> {
    const bridge = bridgeOrThrow().chatgpt;
    if (!bridge) throw new DesktopBridgeMissingError();
    await mutate(bridge, undefined, () => bridge.cancel());
  }

  export async function status(): Promise<ChatGptSubscriptionStatus> {
    const bridge = bridgeOrThrow().chatgpt;
    if (!bridge) throw new DesktopBridgeMissingError();
    return await bridge.status();
  }

  export async function signOut(): Promise<ChatGptSubscriptionStatus> {
    const bridge = bridgeOrThrow().chatgpt;
    if (!bridge) throw new DesktopBridgeMissingError();
    return await mutate(bridge, "checking", () => bridge.sign_out());
  }

  export function observeConnection(
    bridge: DesktopBridge["chatgpt"],
    listener: (state: ChatGptSubscriptionChange, initial: boolean) => void
  ): () => void {
    if (!bridge) return () => {};
    if (!bridge.onChange) {
      const receive = (state: ChatGptSubscriptionChange) =>
        listener(state, false);
      legacyObservers.add(receive);
      listener(legacyChange, true);
      return () => legacyObservers.delete(receive);
    }
    let active = true;
    let revision = -1;
    const receive = (state: ChatGptSubscriptionChange, initial: boolean) => {
      if (!active || state.revision <= revision) return;
      revision = state.revision;
      listener(state, initial);
    };
    const stop = bridge.onChange((state) => receive(state, false));
    if (bridge.connectionState)
      void bridge.connectionState().then(
        (state) => receive(state, true),
        () => {}
      );
    return () => {
      active = false;
      stop();
    };
  }
}

/* ─────────────────────── images namespace ───────────────────── */

/**
 * BYOK image generation. Desktop-only: the request resolves the user's
 * connected provider key inside the services sidecar and returns base64 image
 * bytes — the key never crosses the bridge (GRIDA-SEC-004). Feature-detect
 * with {@link isSupported}; old binaries lack the surface.
 */
export namespace images {
  export function isSupported(): boolean {
    return getDesktopBridge()?.images != null;
  }

  export async function generate(
    req: ImageGenerateRequest
  ): Promise<ImageGenerateResult> {
    const bridge = bridgeOrThrow().images;
    if (!bridge) throw new DesktopBridgeMissingError();
    return await bridge.generate(req);
  }
}

/* ─────────────────────── video namespace ────────────────────── */

/**
 * BYOK video generation. Same posture as {@link images}: the request
 * resolves the user's key in the sidecar and returns base64 video bytes — no
 * provider URL or key crosses the bridge (GRIDA-SEC-004). Feature-detect with
 * {@link isSupported}.
 */
export namespace video {
  export function isSupported(): boolean {
    return getDesktopBridge()?.video != null;
  }

  export async function generate(
    req: VideoGenerateRequest
  ): Promise<VideoGenerateResult> {
    const bridge = bridgeOrThrow().video;
    if (!bridge) throw new DesktopBridgeMissingError();
    return await bridge.generate(req);
  }
}

/* ───────────────────────── 3D namespace ─────────────────────── */

/**
 * Experimental fal-only 3D generation for the Desktop Tools playground.
 * The sidecar returns GLB bytes; provider credentials and result URLs never
 * cross this renderer boundary.
 */
export namespace threeD {
  export function isSupported(): boolean {
    return getDesktopBridge()?.threeD != null;
  }

  export async function generate(
    req: ThreeDGenerateRequest
  ): Promise<ThreeDGenerateResult> {
    const bridge = bridgeOrThrow().threeD;
    if (!bridge) throw new DesktopBridgeMissingError();
    return await bridge.generate(req);
  }
}

/** Eligibility and explicit rigging require a compatible native host. */
export namespace rigging {
  export function isSupported(bridge = getDesktopBridge()): boolean {
    return (
      bridge?.caps?.media?.rigging === true &&
      typeof bridge.rigging?.check === "function" &&
      typeof bridge.rigging?.generate === "function"
    );
  }
  // GRIDA-GG: desktop — older hosts can have GG sessions without funded rigging.
  export function isGgSupported(bridge = getDesktopBridge()): boolean {
    return (
      isSupported(bridge) &&
      bridge?.caps.media?.rigging_gg === true &&
      bridge.gg != null
    );
  }
  export async function check(
    request: RigCheckRequest
  ): Promise<RigCheckResult> {
    const bridge = bridgeOrThrow();
    if (!isSupported(bridge)) throw new DesktopBridgeMissingError();
    if (request.provider === "gg" && !isGgSupported(bridge))
      throw new DesktopBridgeMissingError();
    return await bridge.rigging!.check(request);
  }
  export async function generate(
    request: RiggingGenerateRequest
  ): Promise<RiggingGenerateResult> {
    const bridge = bridgeOrThrow();
    if (!isSupported(bridge)) throw new DesktopBridgeMissingError();
    if (request.provider === "gg" && !isGgSupported(bridge))
      throw new DesktopBridgeMissingError();
    return await bridge.rigging!.generate(request);
  }
}

/** Explicit model-generation feature, available only on compatible native hosts. */
export namespace modelGeneration {
  export function isSupported(bridge = getDesktopBridge()): boolean {
    return (
      bridge?.caps?.media?.tripo === true &&
      typeof bridge.modelGeneration?.generate === "function"
    );
  }

  // GRIDA-GG: desktop — require explicit support for the funded Tripo lane.
  export function isGgSupported(bridge = getDesktopBridge()): boolean {
    return (
      isSupported(bridge) &&
      bridge?.caps.media?.tripo_gg === true &&
      bridge.gg != null
    );
  }

  export async function generate(
    request: ModelGenerationGenerateRequest
  ): Promise<ModelGenerationGenerateResult> {
    const bridge = bridgeOrThrow();
    if (!isSupported(bridge)) throw new DesktopBridgeMissingError();
    if (request.provider === "gg" && !isGgSupported(bridge))
      throw new DesktopBridgeMissingError();
    return await bridge.modelGeneration!.generate(request);
  }
}

/* ──────────────────────── audio namespace ───────────────────── */

/** Organizational parent for exact, independently optional audio routes. */
export namespace audio {
  export namespace music {
    export function isSupported(): boolean {
      return getDesktopBridge()?.audio?.music != null;
    }

    export async function generate(
      req: MusicGenerateRequest
    ): Promise<MusicGenerateResult> {
      const bridge = bridgeOrThrow().audio?.music;
      if (!bridge) throw new DesktopBridgeMissingError();
      return await bridge.generate(req);
    }
  }

  export namespace soundEffects {
    export function isSupported(): boolean {
      return getDesktopBridge()?.audio?.soundEffects != null;
    }

    export async function generate(
      req: SoundEffectGenerateRequest
    ): Promise<SoundEffectGenerateResult> {
      const bridge = bridgeOrThrow().audio?.soundEffects;
      if (!bridge) throw new DesktopBridgeMissingError();
      return await bridge.generate(req);
    }
  }

  export namespace textToSpeech {
    export function isSupported(): boolean {
      return getDesktopBridge()?.audio?.textToSpeech != null;
    }

    export async function listVoices(): Promise<TextToSpeechListVoicesResult> {
      const bridge = bridgeOrThrow().audio?.textToSpeech;
      if (!bridge) throw new DesktopBridgeMissingError();
      return await bridge.listVoices();
    }

    export async function generate(
      req: TextToSpeechGenerateRequest
    ): Promise<TextToSpeechGenerateResult> {
      const bridge = bridgeOrThrow().audio?.textToSpeech;
      if (!bridge) throw new DesktopBridgeMissingError();
      return await bridge.generate(req);
    }
  }
}

/* ───────────────────── media library namespace ─────────────────── */

/**
 * App-managed, format-oriented media saved by Desktop Tools.
 *
 * The optional bridge carries only opaque ids, path-free descriptors, and
 * bytes. Native paths stay in Electron main; Finder actions resolve an id
 * through the host-owned store rather than accepting a renderer path.
 */
export namespace mediaLibrary {
  export function isSupported(): boolean {
    return getDesktopBridge()?.media != null;
  }

  export function canSaveCopy(): boolean {
    return typeof getDesktopBridge()?.media?.save_copy === "function";
  }

  export async function list(): Promise<MediaItem[]> {
    const bridge = bridgeOrThrow().media;
    if (!bridge) throw new DesktopBridgeMissingError();
    return await bridge.list();
  }

  export async function read(id: string): Promise<DesktopMediaReadResult> {
    const bridge = bridgeOrThrow().media;
    if (!bridge) throw new DesktopBridgeMissingError();
    return await bridge.read(id);
  }

  export async function saveCopy(
    id: string
  ): Promise<DesktopMediaSaveCopyResult> {
    const bridge = bridgeOrThrow().media;
    if (!bridge?.save_copy) throw new DesktopBridgeMissingError();
    return await bridge.save_copy(id);
  }

  export async function reveal(id: string): Promise<void> {
    const bridge = bridgeOrThrow().media;
    if (!bridge) throw new DesktopBridgeMissingError();
    await bridge.reveal(id);
  }

  export async function openFolder(): Promise<void> {
    const bridge = bridgeOrThrow().media;
    if (!bridge) throw new DesktopBridgeMissingError();
    await bridge.open_folder();
  }
}

/* ───────────────────────── app namespace ────────────────────── */

export type DesktopAppInfo = {
  version: string;
  platform: string;
};

export namespace voice {
  function owner() {
    const capability = bridgeOrThrow().voice;
    if (!capability) throw new DesktopBridgeMissingError();
    return capability;
  }

  export async function getSettings(): Promise<DesktopVoiceSettings | null> {
    return (await getDesktopBridge()?.voice?.getSettings()) ?? null;
  }

  export function subscribe(
    listener: (settings: DesktopVoiceSettings) => void
  ): () => void {
    return getDesktopBridge()?.voice?.subscribe(listener) ?? (() => {});
  }

  export async function updateSettings(patch: DesktopVoiceSettingsPatch) {
    return owner().updateSettings(patch);
  }

  export async function saveKey(provider: DesktopVoiceProvider, key: string) {
    return owner().saveKey(provider, key);
  }

  export async function removeKey() {
    return owner().removeKey();
  }

  export async function transcribe(request: DesktopVoiceTranscriptionRequest) {
    return owner().transcribe(request);
  }

  export async function cancel(id: string) {
    await owner().cancel(id);
  }
}

/**
 * The static identity fields the preload fills in once at handshake
 * (app version, OS platform). Read by the settings page (and any
 * future "About" surface) without importing the raw bridge.
 *
 * GRIDA-SEC-004 — keeping the bridge import surface narrow: pages
 * reach for the namespaces here, and only this module touches
 * `window.grida`.
 */
export namespace app {
  /** Open or focus the native Tools window, keeping Welcome in place. */
  export async function openTools(): Promise<void> {
    const open = bridgeOrThrow().window.open_tools;
    if (!open) throw new DesktopBridgeMissingError();
    await open();
  }

  /** Open or focus the native Settings window, keeping the caller in place. */
  export async function openSettings(
    section?: DesktopSettingsSection
  ): Promise<void> {
    const window = bridgeOrThrow().window;
    const open =
      section === "models"
        ? (window.open_llm_provider_settings ?? window.open_settings)
        : section === "voice"
          ? (window.open_voice_settings ?? window.open_settings)
          : window.open_settings;
    if (!open) throw new DesktopBridgeMissingError();
    await open();
  }

  /**
   * Reads the app information populated by preload. The bundled renderer
   * requires the bridge before it mounts Desktop screens.
   */
  export function getAppInfo(): DesktopAppInfo {
    const b = bridgeOrThrow();
    return { version: b.app.version, platform: b.app.platform };
  }

  /**
   * Human-friendly platform label. macOS / Windows / Linux is what
   * the settings page wants; `process.platform` strings like "darwin"
   * / "win32" / "linux" leak Node-ism into the UI.
   */
  export function describePlatform(platform: string): string {
    switch (platform) {
      case "darwin":
        return "macOS";
      case "win32":
        return "Windows";
      case "linux":
        return "Linux";
      default:
        return platform;
    }
  }
}

/* ────────────────────────── nav namespace ────────────────── */

/** Window navigation, with exact same-document steps for the workbench. */
export namespace nav {
  export type Scope = "window" | "workspace";

  export function observe(
    scope: Scope,
    onChange: (state: NavigationState) => void
  ): (() => void) | undefined {
    const native = getDesktopBridge()?.window.navigation;
    if (!native) return;
    const history = scope === "workspace" ? window.navigation : undefined;
    let latest: NavigationState | undefined;
    let observing = true;
    const publish = () => {
      if (!observing || !latest) return;
      onChange(
        history
          ? WorkspaceHistory.project(history, window.location.origin, latest)
          : latest
      );
    };
    const unsubscribe = native.subscribe((state) => {
      latest = state;
      publish();
    });
    const onCurrentEntryChange = () => {
      // Next.js writes history in an insertion effect. Notify subscribers
      // after the commit so React consumers can safely schedule updates.
      queueMicrotask(publish);
    };
    history?.addEventListener("currententrychange", onCurrentEntryChange);
    void native
      .state()
      .then((state) => {
        latest ??= state;
        publish();
      })
      .catch(() => {});
    return () => {
      observing = false;
      unsubscribe();
      history?.removeEventListener("currententrychange", onCurrentEntryChange);
    };
  }

  export async function go(
    direction: "back" | "forward",
    scope: Scope
  ): Promise<void> {
    const native = bridgeOrThrow().window.navigation;
    const history = scope === "workspace" ? window.navigation : undefined;
    const target =
      history &&
      WorkspaceHistory.target(
        history,
        window.location.origin,
        direction === "back" ? -1 : 1
      );
    if (history && target) {
      const { committed, finished } = history.traverseTo(target.key);
      await Promise.all([committed, finished]).catch(() => {});
      return;
    }
    await native[direction]();
  }
}

/* ───────────────────── workspaces namespace ────────────────── */

/**
 * GRIDA-SEC-004 — opened-directory workspaces. The agent host persists
 * the list at `${userData}/workspaces.json` and is the source of
 * truth; this namespace is just the typed wrapper.
 *
 * The "Recent Workspaces" UX reads `list()` sorted by `openedAt`.
 * Opening a folder via the native picker:
 *
 *   const paths = await bridge.dialog.open({properties: ["openDirectory"]});
 *   if (paths?.[0]) await workspaces.openFolder(paths[0]);
 */
export namespace workspaces {
  export async function publishEditorSurfaces(
    snapshot: NativeEditorSurfaceSnapshot
  ): Promise<boolean> {
    return (
      (await getDesktopBridge()?.workspaces.publish_editor_surfaces?.(
        snapshot
      )) ?? false
    );
  }

  export async function list(): Promise<Workspace[]> {
    return await bridgeOrThrow().workspaces.list();
  }
  export async function openFolder(rootPath: string): Promise<Workspace> {
    return await bridgeOrThrow().workspaces.open(rootPath);
  }
  export async function chooseFolder(): Promise<Workspace | null> {
    const bridge = bridgeOrThrow();
    if (bridge.workspaces.choose) return await bridge.workspaces.choose();
    const paths = await bridge.dialog.open({
      properties: ["openDirectory", "createDirectory"],
    });
    return paths?.[0] ? await openFolder(paths[0]) : null;
  }
  /**
   * Auto-create a fresh project — mint an EMPTY managed-root folder and
   * register it. No document is seeded: the agent creates whatever the task
   * needs on its first turn. Powers the home's "auto-create, ask nothing" flow:
   * no OS folder dialog. Rejects when the host has no managed root.
   */
  export async function createProject(
    input: WorkspaceCreateInput
  ): Promise<Workspace> {
    return await bridgeOrThrow().workspaces.create(input);
  }
  /**
   * The host's DEFAULT workspace — the managed root itself (`~/Documents/Grida Projects`),
   * surfaced by {@link list} with `is_default`. The home roots a fresh session
   * HERE instead of minting a per-session folder (the old auto-create flow
   * littered the managed root and pre-picked where to work). Null on a host with
   * no managed root, where the caller falls back to opening a folder.
   */
  export async function getDefault(): Promise<Workspace | null> {
    return (await list()).find((w) => w.is_default) ?? null;
  }
  export async function pin(id: string, pinned: boolean): Promise<void> {
    await bridgeOrThrow().workspaces.pin(id, pinned);
  }
  // NOTE: `DesktopBridge.workspaces.forget` intentionally has no wrapper here —
  // the home redesign dropped the per-row forget affordance, so nothing in the
  // renderer calls it today. Re-add the wrapper with the next forget UI.
  /**
   * List immediate children of `relPath` (workspace root if omitted).
   * Empty array on an empty directory; throws on workspace-not-found,
   * path escape, or fs errors.
   */
  export async function readdir(
    workspaceId: string,
    relPath?: string
  ): Promise<WorkspaceFsEntry[]> {
    return await bridgeOrThrow().workspaces.readdir(workspaceId, relPath);
  }
  export async function searchPaths(workspaceId: string, query: string) {
    return (
      (await bridgeOrThrow().workspaces.search_paths?.(workspaceId, query)) ??
      null
    );
  }
  /**
   * Read a UTF-8 text file inside the workspace. The agent host refuses
   * binary content and files larger than 1 MiB — callers should catch
   * and surface the error rather than retrying.
   */
  export async function readFile(
    workspaceId: string,
    relPath: string
  ): Promise<WorkspaceReadFileResult> {
    return await bridgeOrThrow().workspaces.read_file(workspaceId, relPath);
  }
  export function supportsSvgDocumentReads(): boolean {
    return (
      typeof getDesktopBridge()?.workspaces?.read_svg_document === "function"
    );
  }
  /**
   * Read SVG source using the host's document allowance. Older Desktop builds
   * and deck entries with other extensions still use the generic text reader.
   */
  export async function readSvgDocument(
    workspaceId: string,
    relPath: string
  ): Promise<WorkspaceReadFileResult> {
    const bridge = bridgeOrThrow().workspaces;
    const filename = relPath.split("/").at(-1) ?? relPath;
    if (
      !bridge.read_svg_document ||
      filename.length <= 4 ||
      !filename.toLowerCase().endsWith(".svg")
    ) {
      return await bridge.read_file(workspaceId, relPath);
    }
    const result = await bridge.read_svg_document(workspaceId, relPath);
    if ("error" in result) {
      const number = new Intl.NumberFormat();
      const maxMiB = number.format(result.max_size / (1024 * 1024));
      throw new Error(
        `“${filename}” is ${number.format(result.size)} bytes. The SVG document limit is ${maxMiB} MiB (${number.format(result.max_size)} bytes).`
      );
    }
    return result;
  }
  /**
   * Read raw bytes (base64-encoded) for buffered workspace resources. The
   * agent host allows up to 8 MiB here, separately from {@link readFile}'s
   * 1 MiB source-text cap, and skips the UTF-8 / null-byte gates so genuine
   * binary content can come through. Callers should pair the result with a
   * `data:<mime>;base64,` prefix derived from the file extension.
   */
  export async function readFileBytes(
    workspaceId: string,
    relPath: string
  ): Promise<WorkspaceReadFileBytesResult> {
    return await bridgeOrThrow().workspaces.read_file_bytes(
      workspaceId,
      relPath
    );
  }
  /**
   * Streamable media `src` for the read-only image/video viewer, or
   * `undefined` when the host lacks the streaming capability. The viewer falls
   * back to {@link readFileBytes}. Synchronous
   * passthrough; see the bridge contract for the URL shape. Returns `undefined`
   * (rather than throwing) when no desktop bridge is present, so the viewer can
   * branch on it directly.
   */
  export function mediaUrl(
    workspaceId: string,
    relPath: string
  ): string | undefined {
    return getDesktopBridge()?.workspaces.media_url?.(workspaceId, relPath);
  }
  /**
   * Atomic write via tmpfile + rename inside the workspace. Creates
   * parent directories.
   *
   * `expectedMtime` is the optimistic-concurrency token:
   * pass the mtime last observed for this file (from `readFile` or a
   * prior `writeFile`) and the host rejects — instead of silently
   * clobbering — when the file on disk has advanced past it. The
   * rejection is detectable with {@link isWriteConflict}; resolve it by
   * reloading from disk or re-calling with `expectedMtime` omitted
   * (force overwrite). Omit it entirely for last-writer-wins.
   */
  export async function writeFile(
    workspaceId: string,
    relPath: string,
    content: string,
    expectedMtime?: number
  ): Promise<WorkspaceWriteFileResult> {
    return await bridgeOrThrow().workspaces.write_file(
      workspaceId,
      relPath,
      content,
      expectedMtime
    );
  }
  /**
   * True when a {@link writeFile} rejection is the optimistic-concurrency
   * conflict (HTTP 409 `modified-since`) rather than a generic failure.
   *
   * Detection is deliberately tolerant: on the web path the rejection is
   * a real `AgentTransport.HttpError` carrying `status`/`code`, but on the
   * desktop path it has crossed the Electron `contextBridge`, which can
   * strip custom Error properties. The one field that always survives is
   * `message` — and the host sets the 409 body's `error` to the literal
   * code `"modified-since"`, so the carried message contains it verbatim.
   * We key off whichever signal is present.
   */
  export function isWriteConflict(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const e = err as { status?: number; code?: string; message?: unknown };
    if (e.code === "modified-since") return true;
    return (
      typeof e.message === "string" && e.message.includes("modified-since")
    );
  }
  /**
   * True when this desktop binary can watch the workspace for external
   * file changes. Additive on protocol 1 — older binaries
   * lack the channel, so the workbench falls back to pull/manual refresh.
   * Gate any `subscribeChanges` call on this.
   */
  export function isWatchSupported(): boolean {
    return getDesktopBridge()?.caps.native.workspace_watch === true;
  }
  /**
   * Subscribe to external file-system changes under the workspace root.
   * `onChange` receives coalesced batches; the returned `subscriptionId`
   * tears the watch down via {@link unsubscribeChanges}. The handler is
   * registered before the OS watch starts, so no early event is dropped.
   */
  export async function subscribeChanges(
    workspaceId: string,
    onChange: (events: WorkspaceChangeEvent[]) => void
  ): Promise<{ subscriptionId: string }> {
    // Gate explicitly: on an old protocol-1 binary the bridge lacks this
    // method, so an ungated call would throw an opaque `TypeError`. Fail with
    // a clear, deterministic error instead. Callers should prefer
    // {@link isWatchSupported} before subscribing.
    if (!isWatchSupported()) {
      throw new Error(
        "workspaces.subscribe_changes: workspace watch is not supported by this desktop binary"
      );
    }
    const { subscription_id } =
      await bridgeOrThrow().workspaces.subscribe_changes(workspaceId, onChange);
    return { subscriptionId: subscription_id };
  }
  /** Stop a subscription started by {@link subscribeChanges}. */
  export async function unsubscribeChanges(
    subscriptionId: string
  ): Promise<void> {
    // No-op when unsupported: there can be no live subscription to tear down,
    // and teardown paths must not throw (they run in effect cleanups).
    if (!isWatchSupported()) return;
    await bridgeOrThrow().workspaces.unsubscribe_changes(subscriptionId);
  }
  /**
   * Move a workspace entry (file or folder) to the OS trash
   * (recoverable). GRIDA-SEC-004: routes through the desktop main
   * process, which re-validates that `relPath` resolves inside the
   * workspace root (and isn't the root itself) before the native trash.
   * Callers must confirm with the user first — see {@link
   * confirmTrashEntry}.
   */
  export async function trashEntry(
    workspaceId: string,
    relPath: string
  ): Promise<void> {
    await bridgeOrThrow().workspaces.trash_entry(workspaceId, relPath);
  }
  /**
   * Native confirm for the destructive "Move to Trash" action. Returns
   * `true` if the user chose to trash. The copy calls out that a folder
   * takes its contents with it. Lives here (next to {@link trashEntry})
   * rather than as a generic dialog helper so the raw GRIDA-SEC-004
   * bridge surface stays visible at one import site — same convention as
   * `secrets.confirmDeleteKey`.
   */
  export async function confirmTrashEntry(
    name: string,
    isDirectory: boolean
  ): Promise<boolean> {
    const choice = await bridgeOrThrow().dialog.confirm({
      message: isDirectory
        ? `Move "${name}" and its contents to the Trash?`
        : `Move "${name}" to the Trash?`,
      detail: "You can restore it from the Trash.",
      buttons: ["Move to Trash", "Cancel"],
      default_id: 1,
      cancel_id: 1,
    });
    return choice === 0;
  }
}

/* ─────────────────────── terminal namespace ─────────────────── */

/**
 * GRIDA-SEC-004 — human-interactive terminal (PTY) pane. A real,
 * unsandboxed shell running as the user (VSCode trust model) — NOT the
 * agent's sandboxed `exec_command`. The renderer only ever names a
 * workspace id; the desktop main process resolves the cwd and owns the
 * PTY. This namespace is the only surface in the editor tree that
 * touches `bridge.terminal`.
 *
 * The capability is additive on protocol 1 — older desktop binaries
 * don't have it, so UI must gate on {@link isSupported}.
 */
export namespace terminal {
  export function isSupported(): boolean {
    return getDesktopBridge()?.caps.native.terminal === true;
  }

  /**
   * Spawn a login-shell PTY rooted at the workspace root. Handlers are
   * registered before the shell spawns, so the first output frame is
   * never lost. Resolves with the terminal id used by the siblings.
   */
  export async function create(
    opts: { workspaceId: string; cols: number; rows: number },
    handlers: {
      onData: (data: string) => void;
      onExit: (info: { exitCode: number }) => void;
    }
  ): Promise<{ id: string }> {
    return await bridgeOrThrow().terminal.create(
      {
        workspace_id: opts.workspaceId,
        cols: opts.cols,
        rows: opts.rows,
      },
      {
        on_data: handlers.onData,
        on_exit: (info) => handlers.onExit({ exitCode: info.exit_code }),
      }
    );
  }

  export async function write(id: string, data: string): Promise<void> {
    await bridgeOrThrow().terminal.write(id, data);
  }

  export async function resize(
    id: string,
    cols: number,
    rows: number
  ): Promise<void> {
    await bridgeOrThrow().terminal.resize(id, cols, rows);
  }

  /** Kill the shell process. Idempotent from the renderer's view. */
  export async function kill(id: string): Promise<void> {
    await bridgeOrThrow().terminal.kill(id);
  }
}

/* ─────────────────────── hostApps namespace ─────────────────── */

/**
 * GRIDA-SEC-004 — curated "Open in…" host app integrations.
 * This is not a system inventory API. Callers provide closed app ids,
 * and the agent host returns whether those known integrations are usable
 * for the opened workspace.
 */
export namespace hostApps {
  export async function resolvePreferred(opts: {
    workspaceId: string;
    preferredApps?: HostAppId[];
  }): Promise<HostAppInfo[]> {
    const apps = await bridgeOrThrow().host_apps.resolve_preferred({
      workspace_id: opts.workspaceId,
      preferred_apps: opts.preferredApps,
    });
    return apps.filter(isHostAppInfo);
  }

  export async function openWorkspace(opts: {
    workspaceId: string;
    appId: HostAppId;
  }): Promise<void> {
    await bridgeOrThrow().host_apps.open_workspace({
      workspace_id: opts.workspaceId,
      app_id: opts.appId,
    });
  }
}

function isHostAppInfo(app: DesktopHostAppInfo): app is HostAppInfo {
  return (DESKTOP_HOST_APP_IDS as readonly string[]).includes(app.id);
}
