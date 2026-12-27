// GRIDA-SEC-004 / GRIDA-SEC-008 / GRIDA-SEC-014 — Main binds a catalog choice to an approved provider and model.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  byokProvidersFor,
  CHATGPT_PROVIDER_ID,
  GG_PROVIDER_ID,
  GG_PROVIDER_METADATA,
  isValidEndpointProviderId,
  resolveEndpointModel,
  type EndpointProviderConfig,
  type GGModelsView,
} from "@grida/ai-host";
import {
  catalog,
  isChatModelIdentifier,
  ChatModels,
} from "@grida/ai/catalogue";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import {
  DESKTOP_GG_API_KEY_PROVIDER_ID,
  OPENAI_PROJECT_PROVIDER_ID,
} from "@grida/ai/providers";
import type { NativeChatProfileChoice } from "@grida/desktop-bridge";
import type { NativeAgentLaunch } from "./native-agent-process";
import { NativeProviderSelection } from "./native-provider-selection";

const FILENAME = "chat-profiles.json";
const SUBSCRIPTION_PREFERENCES = "chat-subscription-preferences.json";
const SUBSCRIPTION_RECEIPTS = "chat-subscription-receipts.json";
const PROFILE_ID = /^[a-f0-9]{64}$/;
const MAX_PREFERENCES = 32;
const MAX_LINEAGES = 256;
const PREFERENCE_BYTES = 576 * 1024;
const MAX_SAVED = 24;
const MAX_BYTES = 24 * 1024;
const MAX_SUBSCRIPTION_RECEIPTS = 256;
const SUBSCRIPTION_RECEIPT_BYTES = MAX_SUBSCRIPTION_RECEIPTS * 1024;
const MAX_CHOICES = 256;
const MAX_ENDPOINTS = 16;
const GATEWAY_OUTPUT_LIMIT = 4_096;
/** The largest output allowance the native agent accepts. */
const AGENT_OUTPUT_LIMIT = 65_536;
type Launch = Awaited<
  ReturnType<typeof NativeProviderSelection.configuredEndpoint>
> &
  Pick<NativeAgentLaunch, "compatibleOutputLimitField">;
type Resolve = (
  providerId: string,
  modelId?: string,
  llamaCppInputCount?: true
) => Promise<Launch>;

export namespace NativeChatProfiles {
  export type Saved = NativeChatProfileChoice &
    Readonly<{ providerId: string; modelId: string }>;
  type SubscriptionPreference = {
    identity: string;
    lineages: string[];
  };
  type GatewayModel = GGModelsView["models"][number];

  export function validId(id: unknown): id is string {
    return typeof id === "string" && PROFILE_ID.test(id);
  }

  export function displayLabel(
    value: string | undefined,
    fallback: string
  ): string {
    return (
      (value ?? fallback)
        .replace(/\p{C}/gu, "")
        .trim()
        .slice(0, 128)
        .replace(/\p{Cs}$/u, "") || fallback
    );
  }

  export function binding(providerId: string, launch: Launch): string {
    const base = new URL(launch.endpoint);
    base.pathname = base.pathname.replace(/\/$/, "");
    const builtIn = NativeProviderSelection.isBuiltInByok(providerId);
    return createHash("sha256")
      .update(
        JSON.stringify([
          builtIn
            ? "desktop-builtin-byok-chat-v1"
            : launch.compatibleOutputLimitField === "max-tokens"
              ? "desktop-compatible-max-tokens-chat-v1"
              : "desktop-compatible-chat-v1",
          providerId,
          launch.provider,
          base.href,
          builtIn || launch.configuredEndpointKey ? "stored" : "anonymous",
          launch.model,
          ...(launch.llamaCppInputCount
            ? ["llama-cpp-chat-input-count-v1"]
            : []),
        ])
      )
      .digest("hex");
  }

  export function configuredLaunch(launch: Launch): Launch {
    return { ...launch, compatibleOutputLimitField: "max-tokens" };
  }

  export async function resolveConfigured(
    profile: Saved,
    resolve: Resolve,
    requireCurrent: () => void,
    llamaCppInputCount?: true
  ): Promise<Launch | undefined> {
    const launch = configuredLaunch(
      await resolve(profile.providerId, profile.modelId, llamaCppInputCount)
    );
    requireCurrent();
    if (
      launch.llamaCppInputCount === llamaCppInputCount &&
      binding(profile.providerId, launch) === profile.id
    )
      return launch;
  }

  export function gatewayBinding(scope: string, modelId: string): string {
    return createHash("sha256")
      .update(JSON.stringify(["desktop-gateway-model-chat-v1", scope, modelId]))
      .digest("hex");
  }

  /** Exact execution connection. A deliberate sign-in creates a new lineage. */
  export function subscriptionBinding(scope: string, modelId: string): string {
    return createHash("sha256")
      .update(JSON.stringify(["desktop-chatgpt-model-chat-v1", scope, modelId]))
      .digest("hex");
  }

  /** Durable app-wide subscription choice. Execution IDs still include scope. */
  export function subscriptionPreference(modelId: string): string {
    return createHash("sha256")
      .update(JSON.stringify(["desktop-chatgpt-preference-v1", modelId]))
      .digest("hex");
  }

  /** An owner-only account preference can prove the basis of an exact ID. */
  export function matchesSubscriptionPreference(
    preferences: readonly SubscriptionPreference[],
    identity: string,
    profileId: string,
    model: string
  ): boolean {
    return (
      preferences
        .find((preference) => preference.identity === identity)
        ?.lineages.some(
          (scope) => subscriptionBinding(scope, model) === profileId
        ) ?? false
    );
  }

  export function knownSubscriptionPreference(
    preferences: readonly SubscriptionPreference[],
    profileId: string,
    model: string
  ): boolean {
    return preferences.some(({ lineages }) =>
      lineages.some((scope) => subscriptionBinding(scope, model) === profileId)
    );
  }

  export async function readSubscriptionPreferences(
    directory: string
  ): Promise<SubscriptionPreference[]> {
    const data = await readPrivate(
      directory,
      SUBSCRIPTION_PREFERENCES,
      PREFERENCE_BYTES
    );
    if (data === undefined) return [];
    if (
      !data ||
      typeof data !== "object" ||
      Object.keys(data).length !== 2 ||
      !("version" in data) ||
      data.version !== 1 ||
      !("preferences" in data) ||
      !Array.isArray(data.preferences) ||
      data.preferences.length > MAX_PREFERENCES
    )
      throw invalid();
    const identities = new Set<string>();
    const scopes = new Set<string>();
    for (const entry of data.preferences) {
      if (
        !entry ||
        typeof entry !== "object" ||
        Object.keys(entry).length !== 2 ||
        !validId(entry.identity) ||
        identities.has(entry.identity) ||
        !Array.isArray(entry.lineages) ||
        !entry.lineages.length ||
        entry.lineages.length > MAX_LINEAGES
      )
        throw invalid();
      identities.add(entry.identity);
      for (const scope of entry.lineages) {
        if (!validId(scope) || scopes.has(scope)) throw invalid();
        scopes.add(scope);
      }
    }
    return data.preferences;
  }

  /** Only write this association while custody can still prove the exact lineage. */
  export async function rememberSubscriptionPreference(
    directory: string,
    { scope, identity }: Readonly<{ scope: string; identity: string }>,
    requireCurrent: () => void
  ) {
    if (!validId(scope) || !validId(identity)) throw invalid();
    const before = await privateDirectory(directory);
    if (!before) throw invalid();
    const entries = await readSubscriptionPreferences(directory);
    const existing = entries.find(({ lineages }) => lineages.includes(scope));
    if (existing) {
      if (existing.identity !== identity) throw invalid();
      return;
    }
    const current = entries.find((entry) => entry.identity === identity);
    const preferences = [
      ...entries.filter((entry) => entry !== current),
      {
        identity,
        lineages: [...(current?.lineages ?? []), scope].slice(-MAX_LINEAGES),
      },
    ].slice(-MAX_PREFERENCES);
    await writePrivate(
      directory,
      SUBSCRIPTION_PREFERENCES,
      before,
      Buffer.from(JSON.stringify({ version: 1, preferences })),
      requireCurrent
    );
  }

  export function subscriptionChoices(
    scope: string | undefined,
    models: readonly ChatModels.Binding[]
  ): Saved[] {
    return models.map((model) => ({
      ...displayFacts(model),
      id: scope
        ? subscriptionBinding(scope, model.modelId)
        : subscriptionPreference(model.modelId),
      providerId: CHATGPT_PROVIDER_ID,
      modelId: model.modelId,
      connection: "ChatGPT Subscription",
      model: displayLabel(model.label, model.modelId),
    }));
  }

  function displayFacts(model: ChatModels.Binding) {
    return {
      ...(model.contextWindow && { contextWindow: model.contextWindow }),
      ...(model.imageInput && { imageInput: true as const }),
      ...(model.reasoning && { reasoning: true as const }),
    };
  }

  export function gatewayOutputLimit(model: GatewayModel | undefined) {
    return model?.capabilities.tools === true
      ? gatewayChatOutputLimit(model)
      : undefined;
  }

  /** A text-only completion does not require a tool-capable foreground model. */
  export function gatewayChatOutputLimit(model: GatewayModel | undefined) {
    if (
      !model ||
      !/^[A-Za-z0-9_.:/@-]{1,128}$/.test(model.id) ||
      model.kind !== "text" ||
      !model.interfaces.includes("chat.completions")
    )
      return undefined;
    const { max_output_tokens: limit } = model.limits;
    return Number.isSafeInteger(limit) && limit > 0
      ? Math.min(limit, GATEWAY_OUTPUT_LIMIT)
      : undefined;
  }

  export function gatewayChoices(
    models: readonly GatewayModel[],
    scope: string,
    defaultModel: string
  ): Saved[] {
    return models
      .filter(
        (model) =>
          model.id !== defaultModel && gatewayOutputLimit(model) !== undefined
      )
      .slice(0, MAX_CHOICES)
      .map((model) => {
        const window = gatewayContextWindow(model);
        return {
          id: gatewayBinding(scope, model.id),
          providerId: GG_PROVIDER_ID,
          modelId: model.id,
          connection: GG_PROVIDER_METADATA.label,
          model: displayLabel(model.label, model.id),
          ...(window !== undefined && { contextWindow: window }),
        };
      });
  }

  export function gatewayContextWindow(model: GatewayModel | undefined) {
    const window = model?.limits.context_tokens;
    return positive(window) ? window : undefined;
  }

  /** The context window from the bundled model catalogue. */
  export function contextWindow(modelId: string): number | undefined {
    const window =
      catalog.text.catalog[modelId as keyof typeof catalog.text.catalog]
        ?.contextWindow;
    return positive(window) ? window : undefined;
  }

  /** The gateway adapter currently implements retained PNG input on this route. */
  export function gatewayImageInput(modelId: string): boolean {
    return modelId === "openai/gpt-5.6-sol";
  }

  /** Keep the catalogue allowance for long replies unless the configured
   * endpoint serves the model with a smaller window. */
  export function outputLimit(
    modelId: string,
    endpointWindow?: number
  ): number | undefined {
    const limit =
      catalog.text.catalog[modelId as keyof typeof catalog.text.catalog]
        ?.outputLimit;
    const allowance = positive(limit)
      ? Math.min(limit, AGENT_OUTPUT_LIMIT)
      : undefined;
    if (endpointWindow === undefined) return allowance;

    // The native agent reserves the entire reply allowance before dispatch.
    // Leave at least half the serving window for input, matching the split
    // in the custom model defaults. The wire limit must stay positive.
    return Math.min(
      allowance ?? catalog.text.registry.CUSTOM_MODEL_DEFAULTS.outputLimit,
      Math.max(1, Math.floor(endpointWindow / 2))
    );
  }

  /** Whether this provider's binding of the model accepts a reasoning level. */
  export function reasons(providerId: string, modelId: string): boolean {
    return (
      catalog.text.catalog[
        modelId as keyof typeof catalog.text.catalog
      ]?.reasoningProviders?.includes(providerId) === true
    );
  }

  export async function builtInChoices(
    snapshot: ModelCatalogueSnapshot,
    resolve: (
      providerId: string,
      modelId: string,
      binding: ChatModels.Binding
    ) => Promise<Launch>,
    openAiModels: readonly ChatModels.Binding[] = []
  ): Promise<Saved[]> {
    const choices: Saved[] = [];
    for (const { id, label: connection } of byokProvidersFor("text")) {
      if (!NativeProviderSelection.isBuiltInByok(id)) continue;
      const models =
        id === OPENAI_PROJECT_PROVIDER_ID
          ? openAiModels
          : ChatModels.list(snapshot, { provider: id });
      const sample = models[0];
      if (!sample) continue;
      // The credential owner is common to every binding on this provider.
      const eligible = await resolve(id, sample.modelId, sample).catch(
        () => null
      );
      if (!eligible) continue;
      for (const model of models) {
        choices.push({
          ...displayFacts(model),
          id: binding(id, { ...eligible, model: model.modelId }),
          providerId: id,
          modelId: model.modelId,
          connection,
          model: displayLabel(model.label, model.modelId),
        });
      }
    }
    return choices;
  }

  /** Model settings supply choices; the existing native resolver decides eligibility. */
  export async function configuredChoices(
    endpoints: readonly EndpointProviderConfig[],
    resolve: Resolve
  ): Promise<Saved[]> {
    const choices: Saved[] = [];
    for (const endpoint of endpoints.slice(0, MAX_ENDPOINTS)) {
      if (!isValidEndpointProviderId(endpoint.id)) continue;
      const eligible = await resolve(endpoint.id).catch(() => null);
      if (!eligible || eligible.endpoint !== endpoint.base_url) continue;
      for (const model of endpoint.models) {
        if (choices.length >= MAX_CHOICES) return choices;
        if (!modelId(model.id)) continue;
        const launch = { ...eligible, model: model.id };
        const window = resolveEndpointModel(model).contextWindow;
        choices.push({
          id: binding(endpoint.id, configuredLaunch(launch)),
          providerId: endpoint.id,
          modelId: model.id,
          connection: displayLabel(endpoint.label, endpoint.id),
          model: displayLabel(model.label, model.id),
          ...(positive(window) && { contextWindow: window }),
        });
      }
    }
    return choices;
  }

  export async function read(directory: string): Promise<Saved[]> {
    const [legacy, renewed] = await Promise.all([
      readSaved(directory),
      readSubscriptionReceipts(directory),
    ]);
    const entries = [...legacy, ...renewed];
    if (new Set(entries.map(({ id }) => id)).size !== entries.length)
      throw invalid();
    return entries;
  }

  /** Main serializes writes. No selected profile can change an existing receipt. */
  export async function remember(
    directory: string,
    profile: Saved,
    requireCurrent: () => void,
    verifiedSubscription = false
  ) {
    const before = await privateDirectory(directory);
    if (!before) throw invalid();
    const [entries, renewed] = await Promise.all([
      readSaved(directory),
      readSubscriptionReceipts(directory),
    ]);
    if (
      entries.some(({ id }) => id === profile.id) ||
      renewed.some(({ id }) => id === profile.id)
    )
      return;
    // The receipt keeps only its identity; display facts are derived again.
    const { id, providerId, modelId, connection, model } = profile;
    const receipt = { id, providerId, modelId, connection, model };
    if (!saved(receipt)) throw invalid();
    if (entries.length === MAX_SAVED) {
      // Verified renewals leave the legacy exact receipts intact. Captured work
      // and inactive chats can still name any of those exact connection IDs.
      if (
        !verifiedSubscription ||
        providerId !== CHATGPT_PROVIDER_ID ||
        renewed.length === MAX_SUBSCRIPTION_RECEIPTS
      )
        throw new Error("native_chat_profile_limit");
      const encoded = Buffer.from(
        JSON.stringify({ version: 1, receipts: [...renewed, receipt] })
      );
      if (encoded.length > SUBSCRIPTION_RECEIPT_BYTES) throw invalid();
      await writePrivate(
        directory,
        SUBSCRIPTION_RECEIPTS,
        before,
        encoded,
        requireCurrent
      );
      return;
    }
    const encoded = Buffer.from(JSON.stringify([...entries, receipt]));
    if (encoded.length > MAX_BYTES) throw invalid();
    await writePrivate(directory, FILENAME, before, encoded, requireCurrent);
  }
}

async function readSaved(
  directory: string
): Promise<NativeChatProfiles.Saved[]> {
  const entries = await readPrivate(directory, FILENAME, MAX_BYTES);
  if (entries === undefined) return [];
  if (
    !Array.isArray(entries) ||
    entries.length > MAX_SAVED ||
    !entries.every(saved) ||
    new Set(entries.map(({ id }) => id)).size !== entries.length
  )
    throw invalid();
  return entries;
}

async function readSubscriptionReceipts(
  directory: string
): Promise<NativeChatProfiles.Saved[]> {
  const data = await readPrivate(
    directory,
    SUBSCRIPTION_RECEIPTS,
    SUBSCRIPTION_RECEIPT_BYTES
  );
  if (data === undefined) return [];
  if (
    !data ||
    typeof data !== "object" ||
    Object.keys(data).length !== 2 ||
    !("version" in data) ||
    data.version !== 1 ||
    !("receipts" in data) ||
    !Array.isArray(data.receipts) ||
    data.receipts.length > MAX_SUBSCRIPTION_RECEIPTS ||
    !data.receipts.every(
      (receipt) => saved(receipt) && receipt.providerId === CHATGPT_PROVIDER_ID
    ) ||
    new Set(data.receipts.map(({ id }) => id)).size !== data.receipts.length
  )
    throw invalid();
  return data.receipts;
}

async function readPrivate(directory: string, name: string, maxBytes: number) {
  if (!(await privateDirectory(directory))) return undefined;
  const handle = await fs
    .open(
      path.join(directory, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    )
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  if (!handle) return undefined;
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.geteuid?.() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.size > maxBytes
    )
      throw invalid();
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw invalid();
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, bytesRead)
      )
    ) as unknown;
  } catch {
    throw invalid();
  } finally {
    await handle.close();
  }
}

async function writePrivate(
  directory: string,
  name: string,
  before: NonNullable<Awaited<ReturnType<typeof privateDirectory>>>,
  encoded: Buffer,
  requireCurrent: () => void
) {
  const target = path.join(directory, name);
  const stage = path.join(directory, `.${name}-${randomUUID()}.tmp`);
  try {
    const handle = await fs.open(stage, "wx", 0o600);
    try {
      await handle.writeFile(encoded);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const current = await privateDirectory(directory);
    if (current?.dev !== before.dev || current.ino !== before.ino)
      throw invalid();
    requireCurrent();
    await fs.rename(stage, target);
    const parent = await fs.open(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await fs.unlink(stage).catch(() => {});
  }
}

async function privateDirectory(directory: string) {
  const stat = await fs
    .lstat(directory)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  if (!stat) return undefined;
  if (
    !stat.isDirectory() ||
    stat.uid !== process.geteuid?.() ||
    (stat.mode & 0o7777) !== 0o700 ||
    (await fs.realpath(directory)) !== directory
  )
    throw invalid();
  return stat;
}

function modelId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !/\p{C}/u.test(value)
  );
}

function saved(value: unknown): value is NativeChatProfiles.Saved {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<NativeChatProfiles.Saved>;
  return (
    Object.keys(entry).length === 5 &&
    NativeChatProfiles.validId(entry.id) &&
    typeof entry.providerId === "string" &&
    (entry.providerId === GG_PROVIDER_ID ||
      entry.providerId === DESKTOP_GG_API_KEY_PROVIDER_ID ||
      (entry.providerId === CHATGPT_PROVIDER_ID &&
        isChatModelIdentifier(entry.modelId)) ||
      isValidEndpointProviderId(entry.providerId) ||
      NativeProviderSelection.isBuiltInByok(entry.providerId)) &&
    modelId(entry.modelId) &&
    modelId(entry.connection) &&
    modelId(entry.model)
  );
}

function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function invalid(): Error {
  return new Error("native_chat_profiles_invalid");
}
