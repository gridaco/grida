// GRIDA-SEC-008 — native Desktop subscription authority and private launch.
import { bundledModelCatalogue, codexClientVersion } from "@grida/ai/catalogue";
import type { ModelCatalogueStore } from "@grida/ai-host/model-catalogue";
import {
  ChatGptSubscriptionHost,
  type ChatGptImageResult,
  type ChatGptModelBinding,
} from "@grida/ai-host/chatgpt-host";
import {
  CHATGPT_RESPONSES_URL,
  chatGptModelsUrl,
  CHATGPT_SUBSCRIPTION_CONFIG,
  CHATGPT_TOKEN_URL,
} from "../chatgpt-configuration";
import type { NativeAgentLaunch } from "./native-agent-process";
import type { NativeProviderNetwork } from "./native-provider-egress";

export class NativeChatGptHost {
  private readonly owner: ChatGptSubscriptionHost;
  private onCredentialRejected?: () => void;
  private lastDiscoveryReport?: string;

  constructor(
    userDataPath: string,
    network: NativeProviderNetwork,
    turnPreferences?: ConstructorParameters<
      typeof ChatGptSubscriptionHost
    >[0]["turnPreferences"],
    private readonly modelCatalogue?: Pick<ModelCatalogueStore, "view">,
    beforePreferenceRetirement?: ConstructorParameters<
      typeof ChatGptSubscriptionHost
    >[0]["beforePreferenceRetirement"],
    enableImages = false
  ) {
    const catalogClientVersion = () =>
      codexClientVersion(modelCatalogue?.view());
    this.owner = new ChatGptSubscriptionHost({
      userDataPath,
      turnPreferences,
      configuration: CHATGPT_SUBSCRIPTION_CONFIG,
      catalogClientVersion,
      beforePreferenceRetirement,
      prepareImage: enableImages ? network.prepareSubscriptionImage : undefined,
      prepareImageEdit: enableImages
        ? network.prepareSubscriptionImageEdit
        : undefined,
      onCredentialRejected: () => this.onCredentialRejected?.(),
      getModels: async (target, headers, signal) => {
        const version = catalogClientVersion();
        if (signal.aborted || target !== chatGptModelsUrl(version)) return null;
        return (
          (await network.getSubscriptionModels?.(headers, signal, version)) ??
          null
        );
      },
      post: async (target, headers, body, signal) => {
        if (
          signal.aborted ||
          (target !== CHATGPT_TOKEN_URL && target !== CHATGPT_RESPONSES_URL)
        )
          return null;
        const dispatch = network.prepare(target, headers);
        return dispatch ? await dispatch(body, signal) : null;
      },
    });
  }

  watchCredentialRejection(listener: () => void) {
    this.onCredentialRejected = listener;
  }

  start(redirectUri: string) {
    return this.owner.start(redirectUri);
  }

  complete(input: { attempt_id: string; code: string; state: string }) {
    return this.owner.complete(input);
  }

  cancel(attemptId: string) {
    return this.owner.cancel(attemptId);
  }

  status() {
    return this.owner.status();
  }

  signOut() {
    return this.owner.signOut();
  }

  drain(): Promise<void> {
    return this.owner.drain();
  }

  close(): Promise<void> {
    return this.owner.close();
  }

  scope() {
    return this.owner.scope();
  }

  imageScope() {
    return this.owner.imageScope();
  }

  imageEditScope() {
    return this.owner.imageEditScope();
  }

  generateImage(
    scope: string,
    prompt: string,
    signal: AbortSignal,
    check?: () => void | Promise<void>,
    current?: () => boolean
  ): Promise<ChatGptImageResult> {
    return this.owner.generateImage(scope, prompt, signal, check, current);
  }

  editImage(
    scope: string,
    prompt: string,
    reference: Uint8Array,
    signal: AbortSignal,
    check?: () => void | Promise<void>,
    current?: () => boolean
  ): Promise<ChatGptImageResult> {
    return this.owner.editImage(
      scope,
      prompt,
      reference,
      signal,
      check,
      current
    );
  }

  preference() {
    return this.owner.preference();
  }

  async inventory() {
    const snapshot = this.modelCatalogue?.view();
    const offer = await this.owner.inventory();
    if (!snapshot || this.modelCatalogue?.view() !== snapshot) return offer;

    // Selector minima explain discovery gaps but never authorize model access.
    const clientVersion = codexClientVersion(snapshot);
    const aboveVersion = Object.entries(snapshot.agents["openai-codex"] ?? {})
      .filter(
        ([, { minimalClientVersion }]) =>
          minimalClientVersion &&
          minimalClientVersion.localeCompare(clientVersion, "en", {
            numeric: true,
          }) > 0
      )
      .map(([selector]) => selector);
    const details = JSON.stringify({
      clientVersion,
      catalogue: snapshot.version,
      source:
        snapshot.codexClientVersion &&
        snapshot.version !== bundledModelCatalogue().version
          ? "catalogue"
          : "bundled",
      accountDiscovery: offer.status,
      aboveVersion,
    });
    if (details !== this.lastDiscoveryReport) {
      this.lastDiscoveryReport = details;
      console.info("[grida] ChatGPT model discovery", details);
    }
    return offer;
  }

  async launch(
    modelId: string,
    lifetime?: AbortSignal,
    binding?: ChatGptModelBinding
  ): Promise<
    Pick<
      NativeAgentLaunch,
      "provider" | "endpoint" | "model" | "wireModel" | "providerNetwork"
    > &
      Required<
        Pick<
          NativeAgentLaunch,
          "subscriptionScope" | "subscriptionCapabilities"
        >
      >
  > {
    const connection = await this.owner.capture(modelId, binding);
    return {
      provider: "responses",
      endpoint: CHATGPT_RESPONSES_URL.slice(0, -"/responses".length),
      model: connection.model,
      ...(binding && { wireModel: connection.wireModel }),
      subscriptionScope: connection.scope,
      subscriptionCapabilities: connection.capabilities,
      providerNetwork: {
        isCurrent: connection.isCurrent,
        prepare: (target, headers) =>
          target === connection.target &&
          headers.get("content-type") === "application/json" &&
          headers.get("accept") === "text/event-stream" &&
          [...headers.keys()].length === 2 &&
          !lifetime?.aborted
            ? (body, signal) =>
                connection.request(
                  body,
                  lifetime ? AbortSignal.any([signal, lifetime]) : signal
                )
            : null,
      },
    };
  }
}
