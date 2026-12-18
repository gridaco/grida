// GRIDA-SEC-004 / GRIDA-SEC-008 — only Main can resolve a catalog selection to provider authority.
import { isChatModelIdentifier, type ChatModels } from "@grida/ai/catalogue";
import type { ChatGptTurnCapabilities } from "@grida/ai-host";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { NativeAgentLaunch } from "./native-agent-process";
import { NativeProviderEgress } from "./native-provider-egress";

export type NativeProviderRouteLaunch = Pick<
  NativeAgentLaunch,
  | "provider"
  | "endpoint"
  | "wireModel"
  | "imageInput"
  | "model"
  | "providerNetwork"
  | "contextWindowTokens"
  | "maxOutputTokens"
  | "compatibleOutputLimitField"
  | "reasoning"
  | "llamaCppInputCount"
  | "credentialHome"
  | "configuredEndpointKey"
  | "configuredEndpointId"
  | "gatewayScope"
  | "gatewayJobBilling"
  | "subscriptionScope"
  | "subscriptionSpeeds"
  | "subscriptionCapabilities"
  | "imageGeneration"
>;
export type PreparedProviderRoute = {
  launch: NativeProviderRouteLaunch;
  release?: () => void;
};
type Route = PreparedProviderRoute & {
  routeId: string;
  selection?: string;
  egress: NativeProviderEgress;
};
const MAX_ROUTES = 256;

export class NativeProviderRoutes {
  static readonly capability = "co.grida/provider/routes";
  static readonly predictionCapability = "co.grida/provider/prediction-route";
  static readonly turnCapability = "co.grida/provider/turn-capabilities";
  static readonly turnMethod = "_co.grida/provider/turnCapabilities";
  static readonly resolveMethod = "_co.grida/provider/resolve";
  private readonly lifetime = new AbortController();
  private readonly launchId = randomUUID();
  private readonly bySelection = new Map<string, Promise<Route>>();
  private readonly resolved = new Map<string, Route>();
  private predictionRoute?: {
    key: string;
    permission: AbortSignal;
    route: Route;
  };

  constructor(
    private readonly connectionId: string | null,
    private readonly launch: NativeProviderRouteLaunch,
    private readonly lookup?: NativeProviderRoutes.Lookup,
    private readonly predict?: NativeProviderRoutes.PredictionLookup
  ) {}

  /** Exactly the same custody and limits apply at process launch and per-input selection. */
  static egress(options: NativeProviderRouteLaunch, permission?: AbortSignal) {
    const { imageGeneration } = options;
    if (
      imageGeneration &&
      (options.provider !== "openai-compatible" ||
        options.endpoint !== imageGeneration.endpoint ||
        !options.credentialHome ||
        !options.providerNetwork ||
        options.configuredEndpointKey !== undefined ||
        options.gatewayScope !== undefined ||
        options.subscriptionScope !== undefined)
    )
      throw new Error("native_agent_image_generation_profile_invalid");
    if (
      options.maxOutputTokens !== undefined &&
      (!Number.isSafeInteger(options.maxOutputTokens) ||
        options.maxOutputTokens < 1 ||
        options.maxOutputTokens > 65_536)
    )
      throw new Error("native_agent_output_limit_invalid");
    if (
      options.contextWindowTokens !== undefined &&
      (!Number.isSafeInteger(options.contextWindowTokens) ||
        options.contextWindowTokens < 1)
    )
      throw new Error("native_agent_context_window_invalid");
    if (
      options.compatibleOutputLimitField !== undefined &&
      (options.compatibleOutputLimitField !== "max-tokens" ||
        options.provider !== "openai-compatible" ||
        !options.providerNetwork ||
        (options.credentialHome !== undefined &&
          options.configuredEndpointKey === undefined) ||
        options.gatewayScope !== undefined ||
        options.subscriptionScope !== undefined)
    )
      throw new Error("native_agent_compatible_output_limit_invalid");
    if (
      options.configuredEndpointKey !== undefined &&
      (!options.credentialHome ||
        !options.providerNetwork ||
        options.provider !== "openai-compatible" ||
        options.gatewayScope !== undefined ||
        options.subscriptionScope !== undefined)
    )
      throw new Error("native_agent_configured_endpoint_profile_invalid");
    if (
      options.subscriptionScope !== undefined &&
      (!/^[a-f0-9]{64}$/.test(options.subscriptionScope) ||
        options.provider !== "responses" ||
        !options.providerNetwork ||
        options.credentialHome !== undefined ||
        options.gatewayScope !== undefined)
    )
      throw new Error("native_agent_subscription_profile_invalid");
    if (
      options.gatewayScope !== undefined &&
      (!/^[a-f0-9]{64}$/.test(options.gatewayScope) ||
        options.provider !== "openai-compatible" ||
        !options.providerNetwork ||
        options.credentialHome)
    )
      throw new Error("native_agent_gateway_profile_invalid");
    if (options.gatewayJobBilling && !options.gatewayScope)
      throw new Error("native_agent_gateway_profile_invalid");
    if (options.llamaCppInputCount && !options.providerNetwork)
      throw new Error("native_provider_input_count_unavailable");
    if (
      options.credentialHome !== undefined &&
      !path.isAbsolute(options.credentialHome)
    )
      throw new Error("native_agent_absolute_directory_required");
    return options.providerNetwork
      ? new NativeProviderEgress(
          options.providerNetwork,
          options.subscriptionScope ? "chatgpt-subscription" : options.provider,
          options.endpoint,
          options.model,
          options.llamaCppInputCount,
          options.gatewayScope && options.gatewayJobBilling ? true : undefined,
          permission,
          options.subscriptionScope ? undefined : options.wireModel
        )
      : undefined;
  }

  async resolve(value: unknown, permission?: AbortSignal) {
    const params = record(value);
    const model = params?.model;
    const connectionId = params?.connectionId;
    const prediction = params?.purpose === "composerPrediction";
    const sourceRouteId = params?.sourceRouteId;
    const wireModel = params?.retainedWireModel;
    const imageInput = params?.retainedImageInput;
    const speed = params?.retainedSpeed;
    const allowed = prediction
      ? ["model", "connectionId", "purpose", "sourceRouteId"]
      : [
          "model",
          "connectionId",
          "retainedWireModel",
          "retainedImageInput",
          "retainedSpeed",
        ];
    if (
      this.lifetime.signal.aborted ||
      !params ||
      Object.keys(params).some((key) => !allowed.includes(key)) ||
      (wireModel !== undefined && !isChatModelIdentifier(wireModel)) ||
      (imageInput !== undefined &&
        (wireModel === undefined || typeof imageInput !== "boolean")) ||
      (speed !== undefined &&
        (wireModel === undefined ||
          (speed !== "fast" && speed !== "ultrafast"))) ||
      (sourceRouteId !== undefined &&
        (typeof sourceRouteId !== "string" || sourceRouteId.length !== 36)) ||
      typeof model !== "string" ||
      !/^[A-Za-z0-9_.:@/-]{1,256}$/.test(model) ||
      (connectionId !== null &&
        (typeof connectionId !== "string" ||
          !/^[a-f0-9]{64}$/.test(connectionId)))
    )
      throw new Error("native_chat_profile_unavailable");
    const key = JSON.stringify([connectionId, model]);
    if (prediction) {
      if (!permission || permission.aborted)
        throw new Error("native_chat_profile_unavailable");
      return await this.prediction(
        key,
        connectionId,
        model,
        sourceRouteId,
        permission
      );
    }
    if (!this.lookup) throw new Error("native_chat_profile_unavailable");
    // A saved receipt identifies a choice. The live catalog must still admit
    // it, even when the same endpoint or network grant remains available.
    const profile = await this.lookup(
      connectionId,
      model,
      this.lifetime.signal,
      ...(wireModel !== undefined
        ? ([{ wireModel, imageInput, speed }] as const)
        : [])
    );
    this.lifetime.signal.throwIfAborted();
    if (
      !profile.capturedConnectionId &&
      this.connectionId === connectionId &&
      model === this.launch.model &&
      (!profile.binding ||
        routeFacts(profile.binding) === routeFacts(this.launch)) &&
      (await this.launch.providerNetwork?.isCurrent?.()) !== false
    )
      return { kind: "launch", model, routeId: this.launchId };

    const exact = profile.capturedConnectionId;
    const route = await this.acquire(
      exact ? JSON.stringify([exact, model]) : key,
      model,
      profile
    );
    return {
      ...this.describe(route),
      ...(exact && { capturedConnectionId: exact }),
    };
  }

  /** Preview/admission on the exact private foreground handle. A prediction
   * handle or a renderer-supplied account or endpoint cannot supply this offer. */
  async turnCapabilities(value: unknown): Promise<ChatGptTurnCapabilities> {
    const params = record(value);
    const id = params?.routeId;
    if (
      !params ||
      this.lifetime.signal.aborted ||
      typeof params.model !== "string" ||
      (id !== undefined && (typeof id !== "string" || id.length !== 36)) ||
      Object.keys(params).length !== (id === undefined ? 1 : 2)
    )
      throw new Error("native_chat_profile_unavailable");
    const launch =
      id === undefined || id === this.launchId
        ? this.launch
        : this.resolved.get(id)?.launch;
    if (!launch || launch.model !== params.model)
      throw new Error("native_chat_profile_unavailable");
    if (!launch.subscriptionScope)
      return { status: "unsupported", speeds: [], webSearch: false };
    if (!launch.subscriptionCapabilities)
      return { status: "unavailable", speeds: [], webSearch: false };
    const result = await launch.subscriptionCapabilities();
    this.lifetime.signal.throwIfAborted();
    return result;
  }

  private async prediction(
    key: string,
    connectionId: string | null,
    model: string,
    sourceRouteId: string | undefined,
    permission: AbortSignal
  ) {
    // Only an issued foreground route can authorize its own auxiliary model.
    // A receipt for a different choice cannot open it through prediction.
    const source = sourceRouteId ? this.resolved.get(sourceRouteId) : undefined;
    if (sourceRouteId && (!source || source.selection !== key))
      throw new Error("native_chat_profile_unavailable");
    // An implicit initial selection on a named worker uses its launch. A
    // later explicit Default selection can share that model on another account.
    const launch = source
      ? source.launch
      : (connectionId === null || connectionId === this.connectionId) &&
          model === this.launch.model
        ? this.launch
        : undefined;
    if (
      !launch ||
      !this.predict ||
      (await launch.providerNetwork?.isCurrent?.()) === false
    )
      throw new Error("native_chat_profile_unavailable");
    const signal = AbortSignal.any([this.lifetime.signal, permission]);
    signal.throwIfAborted();
    const target = await this.predict(launch, signal);
    if (!target || (await launch.providerNetwork?.isCurrent?.()) === false)
      throw new Error("native_chat_profile_unavailable");
    signal.throwIfAborted();
    const derived = JSON.stringify([
      "composerPrediction",
      source?.routeId ?? this.launchId,
      target.model,
      target.maxOutputTokens,
      routeFacts(target),
    ]);
    // The host runs one prediction at a time. Its handle consumes no ordinary
    // selection slots, and an open exchange stays on the authority that began it.
    if (
      this.predictionRoute?.key === derived &&
      this.predictionRoute.permission === permission
    )
      return this.describe(this.predictionRoute.route);
    if (this.predictionRoute?.permission.aborted)
      this.predictionRoute.route.egress.close();
    if (this.predictionRoute?.route.egress.openExchangeCount)
      throw new Error("native_chat_profile_unavailable");
    // Even an unchanged model gets a separate handle so revoking a prediction
    // during upload or credential admission never cancels foreground inference.
    const egress = NativeProviderRoutes.egress(target, signal);
    if (!egress) throw new Error("native_chat_profile_unavailable");
    this.predictionRoute?.route.egress.close();
    const route = { launch: target, routeId: randomUUID(), egress };
    this.predictionRoute = { key: derived, route, permission };
    return this.describe(route);
  }

  private async acquire(
    selection: string,
    model: string,
    profile: NativeProviderRoutes.Profile
  ) {
    const key = JSON.stringify([
      selection,
      profile.binding && routeFacts(profile.binding),
    ]);
    const previous = this.bySelection.get(key);
    if (previous) {
      const captured = await previous;
      // Keep open HTTP exchanges on their original authority. A newly approved
      // endpoint or rotated key receives a distinct handle for later work.
      if (
        (await captured.launch.providerNetwork?.isCurrent?.()) === false &&
        this.bySelection.get(key) === previous
      )
        this.bySelection.delete(key);
    }
    this.lifetime.signal.throwIfAborted();
    let opening = this.bySelection.get(key);
    if (!opening) {
      if (Math.max(this.bySelection.size, this.resolved.size) >= MAX_ROUTES)
        throw new Error("native_chat_profile_unavailable");
      opening = this.open(selection, model, profile);
      this.bySelection.set(key, opening);
      void opening.catch(() => this.bySelection.delete(key));
    }
    return await opening;
  }

  private describe({ launch, routeId }: Route) {
    return {
      routeId,
      model: launch.model,
      wireModel: launch.wireModel,
      imageInput: launch.imageInput,
      protocol: launch.provider,
      endpoint: launch.endpoint,
      kind: launch.gatewayScope
        ? "gateway"
        : launch.subscriptionScope
          ? "chatgpt"
          : "http",
      scope: launch.gatewayScope ?? launch.subscriptionScope,
      contextWindowTokens: launch.contextWindowTokens,
      maxOutputTokens: launch.maxOutputTokens,
      compatibleOutputLimitField: launch.compatibleOutputLimitField,
      reasoning: launch.reasoning,
      llamaCppInputCount: launch.llamaCppInputCount,
      credentialHome: launch.credentialHome,
      configuredEndpointKey: launch.configuredEndpointKey,
      imageGenerationBinding: launch.imageGeneration?.binding,
      gatewayBilling: launch.gatewayJobBilling ? true : undefined,
    };
  }

  get(id: unknown) {
    if (typeof id !== "string") return;
    return id === this.predictionRoute?.route.routeId
      ? this.predictionRoute.route
      : this.resolved.get(id);
  }

  get openExchangeCount(): number {
    let count = this.predictionRoute?.route.egress.openExchangeCount ?? 0;
    for (const route of this.resolved.values())
      count += route.egress.openExchangeCount;
    return count;
  }

  cancelImage(id: number | string) {
    for (const route of this.resolved.values())
      route.launch.imageGeneration?.cancel(id);
  }

  private async open(
    selection: string,
    model: string,
    profile: NativeProviderRoutes.Profile
  ): Promise<Route> {
    const prepared = await profile.prepare();
    try {
      this.lifetime.signal.throwIfAborted();
      const { launch } = prepared;
      if (
        launch.model !== model ||
        (profile.binding && routeFacts(launch) !== routeFacts(profile.binding))
      )
        throw new Error("native_chat_profile_unavailable");
      const egress = NativeProviderRoutes.egress(launch);
      if (!egress) throw new Error("native_chat_profile_unavailable");
      const route = { ...prepared, selection, routeId: randomUUID(), egress };
      this.resolved.set(route.routeId, route);
      return route;
    } catch (error) {
      prepared.release?.();
      throw error;
    }
  }

  close(): void {
    this.lifetime.abort();
    this.predictionRoute?.route.egress.close();
    this.predictionRoute = undefined;
    for (const route of this.resolved.values()) {
      route.egress.close();
      route.launch.imageGeneration?.close();
      route.release?.();
    }
    this.resolved.clear();
    this.bySelection.clear();
  }
}
export namespace NativeProviderRoutes {
  export type PredictionLookup = (
    source: NativeProviderRouteLaunch,
    signal: AbortSignal
  ) => Promise<NativeProviderRouteLaunch | undefined>;
  export type Profile = {
    binding?: NativeProviderRouteLaunch;
    capturedConnectionId?: string;
    prepare(): Promise<PreparedProviderRoute>;
  };
  export type Lookup = (
    connectionId: string | null,
    model: string,
    signal: AbortSignal,
    retained?: ChatModels.Retained
  ) => Promise<Profile>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Facts that are frozen into the native route. A refreshed selector or
 * capability must get its own handle while previous exchanges finish. */
function routeFacts(launch: NativeProviderRouteLaunch): string | undefined {
  if (launch.wireModel === undefined) return undefined;
  return JSON.stringify([
    launch.wireModel,
    launch.imageInput,
    launch.reasoning,
    launch.maxOutputTokens,
    launch.subscriptionSpeeds,
  ]);
}
