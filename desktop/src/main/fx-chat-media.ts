// GRIDA-SEC-004 / GRIDA-SEC-014 — a native invocation can recover only its original FX request.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { catalog, VisualModels } from "@grida/ai/catalogue";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import { ProviderCredentialStore } from "@grida/auth/providers";
import type {
  FxHostFileTransfer,
  HostedCapability,
  HostedCapabilityRequest,
  HostedCapabilityResult,
  HostedRouteBinding,
  HostedRouteEntry,
} from "@grida/fx";
import { FxExtension, type FxMediaSdk } from "./fx-extension";
import {
  FxChatCommand,
  FxChatJournal,
  FxReconciliationBusy,
  type FxByokFunding,
  type FxCommandPolicy,
  type FxCommandHooks,
  type FxCommandScope,
  type FxFunding,
  type FxSubscriptionFunding,
} from "./fx-chat-command";
import { FxChatProvider } from "./fx-chat-provider";
import { boundedFile } from "./native-agent-files";
import { requirePrivateDirectory } from "./native-agent-hooks";
import type { NativeChatOutputs } from "./native-chat-outputs";
import type { ImageGenerationProvider } from "./native-image-generation";
import { imageFundingSalt } from "./native-image-routes";
import type { NativeProviderNetwork } from "./native-provider-egress";
import type { NativeChatGptHost } from "./native-chatgpt-host";

const ID = /^[A-Za-z0-9_.:@/-]{1,256}$/;
const HASH = /^[0-9a-f]{64}$/;
const JOURNAL_MAX_BYTES = 1024;
const UNAVAILABLE = { kind: "unavailable" } as const;
const CHAT_OUTPUT_UNAVAILABLE = { kind: "chat_output_unavailable" } as const;
const UNCERTAIN = { kind: "uncertain" } as const;
const UNRETAINED = { kind: "generated_unretained" } as const;
const IMAGE_MODEL = catalog.image.desktop_chat_default_id;
const SUNBURST = "openai/gpt-image-2.6-sunburst";
const FLARE = "openai/gpt-image-2.6-flare";
const VEO = "google/veo-3.1";
const VIDEO_MODEL = catalog.video.default_id ?? VEO;
// Preserve the existing Sunburst per-image ceiling. GIF requests use four frames.
const STILL_IMAGE_MAX_USD = 0.76;
const GIF_IMAGE_MAX_USD = STILL_IMAGE_MAX_USD * 4;

type SessionBinding = Readonly<{ sessionId: string; binding: string }>;
type Funding = FxByokFunding;
type Operation = Readonly<{ capability: HostedCapability; requestId: string }>;
type MediaType = "image/png" | "image/gif" | "video/mp4";
type Journal = Funding &
  Readonly<{
    route: HostedRouteEntry;
    mediaType: MediaType;
  }>;
type DirectClaim = Journal | typeof CHAT_OUTPUT_UNAVAILABLE;
type FxChatRoute = Readonly<{
  entry: HostedRouteEntry;
  model: string;
  label: string;
  maxUsd: number;
  formats: readonly ("png" | "gif" | "mp4")[];
  video?: Readonly<{
    min: number;
    max: number;
    duration: number;
    resolution: "720p" | "1080p";
  }>;
}>;
type Reply =
  | typeof UNAVAILABLE
  | typeof CHAT_OUTPUT_UNAVAILABLE
  | typeof UNCERTAIN
  | typeof UNRETAINED
  | { kind: "pending"; reason?: string }
  | { kind: "failed"; reason: string }
  | {
      kind: "retained";
      id: string;
      mediaType: string;
      bytes: number;
      sha256: string;
      path: string;
    };

type Options = Readonly<{
  resourcesPath: string;
  directory: string;
  providerHome: string;
  catalogue: () => ModelCatalogueSnapshot;
  network: () => Promise<NativeProviderNetwork>;
  outputs: NativeChatOutputs;
  chatgptImages?: () =>
    | Pick<NativeChatGptHost, "imageScope" | "generateImage">
    | undefined;
}>;

const SUBSCRIPTION_IMAGE: HostedRouteEntry = {
  capability: "image.generate",
  route: "gpt-image-2@chatgpt-subscription",
  model_id: "gpt-image-2",
  price: { usd: 0 },
  features: ["png_output", "text_to_image", "opaque_background"],
};
const SUBSCRIPTION_REFUSED = {
  outcome: "refused",
  reason: "ChatGPT subscription image generation was not submitted.",
} as const;

export class FxChatMedia {
  static readonly capability = "co.grida/media/hosted-calls";
  static readonly videoMethod = "_co.grida/media/generate-video";
  static readonly recoverMethod = "_co.grida/media/recover-generation";
  static readonly routesMethod = "_co.grida/media/routes";
  private readonly keys: ProviderCredentialStore;
  private readonly working = new Set<string>();
  private readonly activeCommands = new Map<
    string | symbol,
    {
      session: string;
      abort: AbortController;
      done: Promise<void>;
      finish: () => void;
    }
  >();
  private readonly deleting = new Set<string>();
  private closing?: Promise<void>;

  private constructor(
    private readonly options: Options,
    private readonly sdk: FxMediaSdk,
    private readonly executable: string,
    private readonly directory: string,
    private readonly journalDirectory: string,
    private readonly salt: Buffer,
    private readonly commands: FxChatJournal
  ) {
    this.keys = new ProviderCredentialStore({ home: options.providerHome });
  }

  static async open(options: Options): Promise<FxChatMedia | undefined> {
    const program = await FxExtension.command(options.resourcesPath);
    if (!program) return;
    const sdk = await FxExtension.sdk(program);
    const salt = await imageFundingSalt(options.directory);
    const directory = await fs.realpath(options.directory);
    const journal = path.join(directory, "chat-media");
    await fs.mkdir(journal, { recursive: true, mode: 0o700 });
    await requirePrivateDirectory(journal);
    return new FxChatMedia(
      options,
      sdk,
      program.path,
      directory,
      journal,
      salt,
      await FxChatJournal.open(journal)
    );
  }

  get commandAvailable() {
    return !this.closing;
  }

  async subscriptionFunding(): Promise<FxSubscriptionFunding | undefined> {
    const fundingId = await this.options.chatgptImages?.()?.imageScope();
    if (fundingId) return { provider: "chatgpt-subscription", fundingId };
  }

  close() {
    return (this.closing ??= (async () => {
      const leases = [...this.activeCommands.values()];
      for (const lease of leases) lease.abort.abort();
      await Promise.all(leases.map((lease) => lease.done));
      this.commands.db.close();
    })());
  }

  private begin(
    command: FxChatCommand,
    key: string | symbol = command.authority
  ) {
    if (
      this.closing ||
      this.activeCommands.size >= 32 ||
      this.activeCommands.has(key) ||
      this.deleting.has(command.scope.sessionId)
    )
      return;
    const abort = new AbortController();
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const lease = {
      session: command.scope.sessionId,
      abort,
      done,
      finish: () => {
        if (this.activeCommands.get(key) === lease)
          this.activeCommands.delete(key);
        resolve();
      },
    };
    this.activeCommands.set(key, lease);
    return lease;
  }

  async forgetCommandActivity(sessionId: string) {
    if (this.closing || this.deleting.has(sessionId))
      throw new Error("fx_chat_cleanup_busy");
    this.deleting.add(sessionId);
    try {
      const active = [...this.activeCommands.values()].filter(
        (lease) => lease.session === sessionId
      );
      for (const lease of active) lease.abort.abort();
      await Promise.all(active.map((lease) => lease.done));
      this.commands.forget(sessionId);
    } finally {
      this.deleting.delete(sessionId);
    }
  }

  commandActivity(sessionId: string, turnId: string, toolCallId: string) {
    return this.closing
      ? []
      : this.commands.activity(sessionId, turnId, toolCallId);
  }

  callScope(
    sessionId: string,
    turnId: string,
    toolCallId: string,
    operationId: string
  ) {
    if (!this.commandAvailable) return;
    return this.commands.scope(
      sessionId,
      turnId,
      toolCallId,
      operationId,
      "call"
    );
  }

  async openCommandViewer(
    sessionId: string,
    turnId: string,
    toolCallId: string,
    operationId: string,
    signal: AbortSignal
  ) {
    if (this.closing || this.deleting.has(sessionId) || signal.aborted) return;
    const scope = this.commands.scope(
      sessionId,
      turnId,
      toolCallId,
      operationId,
      "workflow"
    );
    if (!scope) return;
    const command = new FxChatCommand(
      this.commands,
      scope,
      this.options.outputs
    );
    const policy = command.policy();
    if (!policy) return;
    const lease = this.begin(command, Symbol("viewer"));
    if (!lease) return;
    signal = AbortSignal.any([signal, lease.abort.signal]);
    try {
      const client = this.client(policy, [], {
        authority: command.authority,
        defaults: {},
      });
      const session = await client.listen({ authorize: async () => null });
      try {
        await this.commands.operation(
          session,
          "status",
          operationId,
          AbortSignal.any([signal, AbortSignal.timeout(10_000)])
        );
        signal.throwIfAborted();
        const viewer = await FxExtension.viewOperation(
          this.executable,
          this.options.outputs.directory(sessionId),
          session,
          operationId,
          signal
        );
        const close = async () => {
          signal.removeEventListener("abort", cancel);
          try {
            await viewer.close();
          } finally {
            lease.finish();
          }
        };
        const cancel = () => {
          void close().catch(() => undefined);
        };
        signal.addEventListener("abort", cancel, { once: true });
        void viewer.stopped.then(cancel);
        if (signal.aborted) {
          await close();
          return;
        }
        return { url: viewer.url, close };
      } catch (error) {
        await session.close();
        throw error;
      }
    } catch (error) {
      lease.finish();
      throw error;
    }
  }

  async openCommand(
    scope: FxCommandScope,
    funding: FxFunding | undefined,
    hooks: FxCommandHooks,
    signal: AbortSignal
  ) {
    if (signal.aborted) return;
    const command = new FxChatCommand(
      this.commands,
      scope,
      this.options.outputs
    );
    const lease = this.begin(command);
    if (!lease) return;
    const lifetime = lease.abort;
    try {
      // Retrying an exec with a paid receipt may only collect its original operations.
      if (command.policy()) {
        lease.finish();
        return;
      }
      const key =
        funding && funding.provider !== "chatgpt-subscription"
          ? await this.credential(funding)
          : undefined;
      if (signal.aborted || lifetime.signal.aborted) {
        lease.finish();
        return;
      }
      await this.options.outputs.prepare(scope.sessionId);
      if (lifetime.signal.aborted || signal.aborted) {
        lease.finish();
        return;
      }
      // A shell may still work with rotated funding. Its FX connection must
      // remain attached so it cannot fall back to standalone credentials.
      const session =
        funding?.provider === "chatgpt-subscription"
          ? await this.subscriptionSession(
              command,
              funding,
              hooks,
              AbortSignal.any([signal, lifetime.signal])
            )
          : funding && key
            ? await this.commandSession(
                command,
                funding,
                key,
                hooks,
                AbortSignal.any([signal, lifetime.signal])
              )
            : await this.client({ fundingId: command.authority }, [], {
                authority: command.authority,
                defaults: {},
              }).listen({ authorize: async () => null });
      try {
        const connection = await session.connect();
        signal.throwIfAborted();
        let closing: Promise<void> | undefined;
        const close = () =>
          (closing ??= (async () => {
            lifetime.signal.removeEventListener("abort", cancel);
            signal.removeEventListener("abort", cancel);
            lifetime.abort();
            connection.close();
            try {
              if (!this.deleting.has(scope.sessionId))
                await command.recover(
                  session,
                  "status",
                  hooks,
                  AbortSignal.timeout(10_000)
                );
            } finally {
              try {
                await session.close();
              } finally {
                lease.finish();
              }
            }
          })());
        const cancel = () => {
          void close().catch(() => undefined);
        };
        signal.addEventListener("abort", cancel, { once: true });
        lifetime.signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted || lifetime.signal.aborted) {
          await close();
          return;
        }
        return { connection, close };
      } catch (error) {
        await session.close();
        throw error;
      }
    } catch (error) {
      lease.finish();
      throw error;
    }
  }

  async recoverCommand(
    scope: FxCommandScope,
    mode: "status" | "collect",
    hooks: FxCommandHooks = {},
    signal = new AbortController().signal,
    operationId?: string
  ) {
    if (this.closing || signal.aborted || this.deleting.has(scope.sessionId))
      return [];
    const command = new FxChatCommand(
      this.commands,
      scope,
      this.options.outputs
    );
    // Native pages the committed receipts of a command-wide collection by ID.
    if (mode === "status" && operationId !== undefined)
      return this.commands.activity(
        scope.sessionId,
        scope.turnId,
        scope.toolCallId,
        { authority: command.authority, id: operationId }
      );
    const lease = this.begin(command);
    if (!lease) throw new FxReconciliationBusy();
    signal = AbortSignal.any([
      signal,
      lease.abort.signal,
      AbortSignal.timeout(mode === "collect" ? 310_000 : 10_000),
    ]);
    try {
      const policy = command.policy();
      if (!policy) return [];
      const key =
        mode === "collect" && policy.provider !== "chatgpt-subscription"
          ? await this.credential(policy)
          : undefined;
      const bindings =
        policy.provider === "chatgpt-subscription"
          ? policy.routes.map(({ entry }) => this.subscriptionBinding(entry))
          : policy.routes.map(({ entry }) =>
              this.binding(
                entry,
                policy.provider,
                key ? { key, signal } : undefined
              )
            );
      const client = this.client(policy, bindings, {
        authority: command.authority,
        defaults: policy.defaults,
      });
      const session = await command.listen(client, policy, hooks, signal, mode);
      const cancel = () => {
        void session.close().catch(() => undefined);
      };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        signal.throwIfAborted();
        return await command.recover(
          session,
          mode,
          hooks,
          signal,
          !!key,
          operationId
        );
      } finally {
        signal.removeEventListener("abort", cancel);
        await session.close();
      }
    } finally {
      lease.finish();
    }
  }

  private async subscriptionSession(
    command: FxChatCommand,
    funding: FxSubscriptionFunding,
    hooks: FxCommandHooks,
    signal: AbortSignal
  ) {
    const defaults = { "image.generate": SUBSCRIPTION_IMAGE.route };
    const binding = this.subscriptionBinding(SUBSCRIPTION_IMAGE, {
      command,
      funding,
      hooks,
      signal,
    });
    const client = this.client(funding, [binding], {
      authority: command.authority,
      defaults,
    });
    return await command.listen(
      client,
      {
        ...funding,
        routes: [{ entry: SUBSCRIPTION_IMAGE, maxUsd: 0 }],
        defaults,
      },
      hooks,
      signal,
      "launch"
    );
  }

  private subscriptionBinding(
    route: HostedRouteEntry,
    live?: {
      command: FxChatCommand;
      funding: FxSubscriptionFunding;
      hooks: FxCommandHooks;
      signal: AbortSignal;
    }
  ): HostedRouteBinding {
    let attempted = false;
    return {
      route,
      adapter: this.sdk.adapter<"image.generate", never>({
        version: 1,
        requests: ["image.generate"],
        send: async (call) => {
          const raw = call.request;
          const prompt = raw.prompt;
          if (
            !live ||
            attempted ||
            call.attempt !== 1 ||
            call.route.id !== route.route ||
            call.files.size ||
            typeof prompt !== "string" ||
            !prompt.trim() ||
            Buffer.byteLength(prompt) > 24 * 1024 ||
            /\p{Cc}/u.test(prompt.replace(/[\r\n\t]/g, "")) ||
            (raw.output_format != null && raw.output_format !== "png") ||
            (raw.background != null &&
              raw.background !== "auto" &&
              raw.background !== "opaque") ||
            (raw.size != null && raw.size !== "auto") ||
            (raw.quality != null && raw.quality !== "auto") ||
            (raw.n != null && raw.n !== 1) ||
            (raw.provider_options && Object.keys(raw.provider_options).length)
          )
            return SUBSCRIPTION_REFUSED;
          const { command, funding, hooks } = live;
          const host = this.options.chatgptImages?.();
          const signal = AbortSignal.any([call.signal, live.signal]);
          if (signal.aborted || !host || !hooks.authorizeSubscriptionImage)
            return SUBSCRIPTION_REFUSED;
          attempted = true;
          if ((await host.imageScope()) !== funding.fundingId || signal.aborted)
            return SUBSCRIPTION_REFUSED;
          command.notePrompt("image.generate", prompt, hooks);
          const review = await hooks.authorizeSubscriptionImage(prompt, signal);
          if (review.kind !== "approved") return SUBSCRIPTION_REFUSED;
          try {
            try {
              review.check();
            } catch {
              return SUBSCRIPTION_REFUSED;
            }
            if (!command.claimSubscriptionDispatch())
              return SUBSCRIPTION_REFUSED;
            const result = await host
              .generateImage(
                funding.fundingId,
                prompt,
                AbortSignal.any([signal, review.signal]),
                review.check
              )
              .catch(() => ({ status: "uncertain" as const }));
            if (result.status === "unavailable") {
              command.clearUnsentSubscriptionDispatch();
              return SUBSCRIPTION_REFUSED;
            }
            // FX's request adapter has no uncertain answer. The dispatch
            // journal preserves that distinction when reconciling this result.
            if (result.status === "uncertain")
              return {
                outcome: "failed",
                retryable: false,
                reason:
                  "ChatGPT did not confirm whether the image was generated.",
              };
            return {
              outcome: "answered",
              files: { image: { bytes: result.bytes, kind: "image/png" } },
            };
          } finally {
            review.close();
          }
        },
      }),
    };
  }

  private async commandSession(
    command: FxChatCommand,
    funding: Funding,
    key: string | undefined,
    hooks: FxCommandHooks,
    signal: AbortSignal
  ) {
    const snapshot = this.options.catalogue();
    const routes = (["image.generate", "video.generate"] as const).flatMap(
      (capability) => this.eligible(capability, funding.provider, snapshot)
    );
    const confirmed = new Set<FxHostFileTransfer>();
    const entries: FxCommandPolicy["routes"][number][] = [];
    const bindings = routes.map((route) => {
      const gif = route.formats.includes("gif");
      const reference =
        route.entry.capability === "image.generate" &&
        VisualModels.image(snapshot, route.model, funding.provider, true)
          ?.binding_id === route.model;
      const entry: HostedRouteEntry = {
        ...route.entry,
        ...(route.entry.capability === "image.generate" && {
          price: gif
            ? {
                low_usd: STILL_IMAGE_MAX_USD,
                high_usd: GIF_IMAGE_MAX_USD,
                by: "output_format",
                tiers: {
                  png: {
                    low_usd: STILL_IMAGE_MAX_USD,
                    high_usd: STILL_IMAGE_MAX_USD,
                  },
                  gif: {
                    low_usd: GIF_IMAGE_MAX_USD,
                    high_usd: GIF_IMAGE_MAX_USD,
                  },
                },
              }
            : { usd: STILL_IMAGE_MAX_USD },
          features: [
            ...(route.entry.features ?? []),
            "text_to_image",
            ...(reference ? ["image_input"] : []),
          ],
          ...(reference && { max_input_pictures: 1 }),
        }),
      };
      entries.push({ entry, maxUsd: gif ? GIF_IMAGE_MAX_USD : route.maxUsd });
      const request: FxChatProvider.Inputs = async (call) => {
        if (signal.aborted || call.route.id !== entry.route) return;
        const raw = call.request;
        if (raw.provider_options && Object.keys(raw.provider_options).length)
          return;
        const selection = this.select(
          funding.provider,
          entry.capability,
          {
            model: entry.route,
            prompt: raw.prompt,
            outputFormat: raw.output_format ?? undefined,
            background: raw.background ?? undefined,
            duration: raw.duration ?? undefined,
            resolution: raw.resolution ?? undefined,
          },
          snapshot
        );
        if ("kind" in selection) return;
        if (selection.request.capability === "video.generate") {
          if (
            call.files.size ||
            (raw.aspect_ratio != null &&
              raw.aspect_ratio !== "16:9" &&
              raw.aspect_ratio !== "9:16")
          )
            return;
          return {
            request: {
              ...selection.request,
              inputs: {
                ...selection.request.inputs,
                ...(typeof raw.aspect_ratio === "string" && {
                  aspect_ratio: raw.aspect_ratio,
                }),
              },
            },
          };
        }
        const size = raw.size;
        if (
          size != null &&
          size !== "auto" &&
          (typeof size !== "string" || !/^\d{2,5}x\d{2,5}$/.test(size))
        )
          return;
        const request = {
          ...selection.request,
          inputs: {
            ...selection.request.inputs,
            ...(typeof size === "string" && { size }),
          },
        };
        if (!call.files.size) return { request };
        const transfer = [...confirmed].find(
          (approved) =>
            approved.callKey === call.key &&
            approved.route === entry.route &&
            call.files.has(approved.files[0]!.digest)
        );
        if (transfer) confirmed.delete(transfer);
        const file = transfer?.files[0];
        const dispatched = file && call.files.get(file.digest);
        if (
          !reference ||
          !file ||
          transfer?.route !== entry.route ||
          call.files.size !== 1 ||
          dispatched?.digest !== file.digest ||
          dispatched.size !== file.size ||
          dispatched.kind !== file.kind ||
          request.inputs.output_format === "gif"
        )
          return;
        const data = await boundedFile(file.localPath, file.size, false);
        if (
          data.length !== file.size ||
          !data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
          createHash("sha256").update(data).digest("hex") !== file.digest
        )
          return;
        return {
          request,
          references: ["data:image/png;base64," + data.toString("base64")],
        };
      };
      return this.binding(
        entry,
        funding.provider,
        key
          ? {
              key,
              signal,
              request: async (call) => {
                const inputs = await request(call);
                if (inputs)
                  command.notePrompt(
                    inputs.request.capability,
                    inputs.request.inputs.prompt,
                    hooks
                  );
                return inputs;
              },
            }
          : undefined,
        snapshot
      );
    });
    const defaults = Object.fromEntries(
      routes
        .filter((r) => r.model === IMAGE_MODEL || r.model === VIDEO_MODEL)
        .map((r) => [r.entry.capability, r.entry.route])
    );
    const client = this.client(funding, bindings, {
      authority: command.authority,
      defaults,
    });
    return await command.listen(
      client,
      { ...funding, routes: entries, defaults },
      {
        ...hooks,
        authorizeFiles: async (transfer, route) => {
          const file = transfer.files[0];
          if (
            !file ||
            confirmed.size >= 32 ||
            Buffer.byteLength(file.name) > 255 ||
            /\p{Cc}/u.test(file.name) ||
            transfer.capability !== "image.generate" ||
            transfer.files.length !== 1 ||
            file.kind !== "image/png" ||
            file.size < 1 ||
            file.size > 256 * 1024 ||
            !(await hooks.authorizeFiles?.(transfer, route)) ||
            signal.aborted
          )
            return false;
          confirmed.add(transfer);
          return true;
        },
      },
      signal,
      "launch"
    );
  }

  offer(provider: ImageGenerationProvider, commandHost: boolean) {
    const images = this.eligible("image.generate", provider);
    const image = images.some((route) => route.model === IMAGE_MODEL);
    const video = this.eligible("video.generate", provider).length > 0;
    if (image) return { video };
    if (video || (commandHost && this.commandAvailable && images.length))
      return { video, image: false as const };
  }

  async routes(scope: SessionBinding, funding: Funding, capability: unknown) {
    if (!this.validScope(scope) || !(await this.credential(funding)))
      return { routes: [] };
    const modalities: readonly HostedCapability[] =
      capability === undefined
        ? ["image.generate", "video.generate"]
        : capability === "image.generate" || capability === "video.generate"
          ? [capability]
          : [];
    const groups = await Promise.all(
      modalities.map(async (item) => {
        const eligible = this.eligible(item, funding.provider);
        const bindings = eligible.map((route) =>
          this.binding(route.entry, funding.provider)
        );
        const client = this.client(funding, bindings);
        const routes = await client.routes.list(item, {
          signal: AbortSignal.timeout(15_000),
        });
        return routes.flatMap((route) => {
          const candidate = eligible.find(
            ({ entry }) => entry.route === route.route
          );
          if (!candidate) return [];
          return [
            {
              capability: item,
              model: candidate.label,
              route: route.route,
              formats: candidate.formats.filter(
                (format) =>
                  format !== "gif" || route.features.includes("gif_output")
              ),
            },
          ];
        });
      })
    );
    return { routes: groups.flat() };
  }

  async start(
    scope: SessionBinding,
    funding: Funding,
    capability: HostedCapability,
    params: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<Reply> {
    const operation = this.operation(scope, params.callId, capability);
    if (!operation || signal.aborted) return UNAVAILABLE;
    return this.exclusive(operation, async () => {
      const before = await this.read(operation);
      if (before) return this.resume(scope, operation, before, signal);
      const snapshot = this.options.catalogue();
      const selection = this.select(
        funding.provider,
        capability,
        params,
        snapshot
      );
      if ("kind" in selection) return selection;
      const { route, request } = selection;
      const key = await this.credential(funding);
      if (!key)
        return failure(
          "The media funding selected for this chat is unavailable."
        );
      const mediaType =
        request.capability === "video.generate"
          ? "video/mp4"
          : request.inputs.output_format === "gif"
            ? "image/gif"
            : "image/png";
      const gif = mediaType === "image/gif";
      const entry = gif
        ? { ...route.entry, price: { cap_usd: GIF_IMAGE_MAX_USD } }
        : route.entry;
      const retained: Journal = { ...funding, route: entry, mediaType };
      const binding = this.binding(
        entry,
        funding.provider,
        { key, request },
        snapshot
      );
      const client = this.client(funding, [binding]);
      let claim: DirectClaim = retained;
      try {
        const outputs = await this.options.outputs.prepare(scope.sessionId);
        await this.options.outputs.checkCapacity(outputs);
      } catch {
        claim = CHAT_OUTPUT_UNAVAILABLE;
      }
      signal.throwIfAborted();
      // The synchronous durable claim and FX entry share one event-loop turn.
      // Cancellation during preparation leaves no claim, and competing hosts
      // can only inspect the operation claimed for this request ID.
      const serialized = JSON.stringify(claim);
      if (Buffer.byteLength(serialized) > JOURNAL_MAX_BYTES)
        throw new Error("fx_chat_journal_invalid");
      const claimed = this.commands.db
        .prepare(
          "INSERT INTO direct_calls(id,session,details) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING"
        )
        .run(operation.requestId, scope.sessionId, serialized);
      if (!claimed.changes) {
        const original = await this.read(operation);
        return original
          ? this.resume(scope, operation, original, signal)
          : UNCERTAIN;
      }
      if ("kind" in claim) return claim;
      let result: HostedCapabilityResult;
      try {
        result = await client.calls.start(request, {
          requestId: operation.requestId,
          maxUsd: gif ? GIF_IMAGE_MAX_USD : route.maxUsd,
          signal,
        });
      } catch {
        result = await this.client(funding).calls.status(operation.requestId, {
          signal: AbortSignal.timeout(15_000),
        });
      }
      return this.output(scope, operation, retained, result, signal);
    });
  }

  async recover(
    scope: SessionBinding,
    capability: unknown,
    callId: unknown,
    signal: AbortSignal
  ): Promise<Reply> {
    if (capability !== "image.generate" && capability !== "video.generate")
      return UNAVAILABLE;
    const operation = this.operation(scope, callId, capability);
    if (!operation || signal.aborted) return UNAVAILABLE;
    return this.exclusive(operation, async () => {
      const retained = await this.read(operation);
      if (!retained) return UNAVAILABLE;
      return this.resume(scope, operation, retained, signal);
    });
  }

  private async resume(
    scope: SessionBinding,
    operation: Operation,
    retained: DirectClaim,
    signal: AbortSignal
  ): Promise<Reply> {
    if ("kind" in retained) return retained;
    const offline = this.client(retained);
    const original = await offline.calls.status(operation.requestId, {
      signal,
    });
    if (original.status !== "recoverable")
      return this.output(scope, operation, retained, original, signal);
    const key = await this.credential(retained);
    if (!key)
      return {
        kind: "pending",
        reason:
          "Restore the original media funding to collect the accepted job.",
      };
    const client = this.client(retained, [
      this.binding(retained.route, retained.provider, { key }),
    ]);
    const collected = await client.calls.collect(operation.requestId, {
      signal,
    });
    return this.output(scope, operation, retained, collected, signal);
  }

  private async output(
    scope: SessionBinding,
    operation: Operation,
    retained: Journal,
    result: HostedCapabilityResult,
    signal: AbortSignal
  ): Promise<Reply> {
    if (result.requestId !== operation.requestId) return UNCERTAIN;
    if (result.dispatch === "not_dispatched")
      return failure(
        "FX refused the selected route or inputs before dispatch."
      );
    if (result.status === "pending" || result.status === "recoverable")
      return { kind: "pending" };
    if (result.status === "failed" && result.dispatch === "dispatched")
      return failure(
        "The selected provider could not complete the generation."
      );
    if (result.status !== "ok") return UNCERTAIN;
    if (
      result.route !== retained.route.route ||
      result.capability !== operation.capability
    )
      return UNCERTAIN;
    try {
      signal.throwIfAborted();
      const output =
        result.capability === "image.generate"
          ? result.outputs.image
          : result.outputs.video;
      const location = await this.client(retained).calls.resolveFile(
        operation.requestId,
        output,
        { signal }
      );
      if (location.status !== "ok" || !location.localPath)
        return {
          kind: "pending",
          reason: "The result is recorded. Continue to retry chat publication.",
        };
      const artifact = location.target.artifact;
      if (artifact.kind !== retained.mediaType || !HASH.test(artifact.digest))
        return UNRETAINED;
      const outputs = await this.options.outputs.prepare(scope.sessionId);
      return {
        kind: "retained",
        ...(await this.options.outputs.publishFile(
          outputs,
          operation.requestId,
          {
            path: location.localPath,
            mediaType: artifact.kind,
            bytes: artifact.size,
            sha256: artifact.digest,
          },
          signal
        )),
      };
    } catch {
      return {
        kind: "pending",
        reason: "The result is recorded. Continue to retry chat publication.",
      };
    }
  }

  private binding(
    route: HostedRouteEntry,
    provider: ImageGenerationProvider,
    live?: {
      key: string;
      request?: HostedCapabilityRequest | FxChatProvider.Inputs;
      signal?: AbortSignal;
    },
    snapshot?: ModelCatalogueSnapshot
  ): HostedRouteBinding {
    return {
      route,
      adapter: FxChatProvider.bind(
        this.sdk,
        route,
        provider,
        live?.request,
        async (url, method, callSignal, body, headers) => {
          const signal = live?.signal
            ? AbortSignal.any([callSignal, live.signal])
            : callSignal;
          if (
            !live ||
            signal.aborted ||
            (body &&
              body.length >
                (typeof live.request === "function" ? 512 : 32) * 1024)
          )
            return null;
          const rawKey = live.key;
          const outbound = new Headers(headers);
          outbound.set("authorization", `Bearer ${rawKey.trim()}`);
          if (body) outbound.set("content-type", "application/json");
          const network = await this.options.network();
          let pending: Promise<Response | null> | undefined;
          const allowed = await this.keys.admit(provider, rawKey, () => {
            if (signal.aborted) return false;
            if (method === "POST" && body)
              pending = network.prepare(url, outbound)?.(body, signal);
            else if (method === "GET" && provider === "openrouter")
              pending = network.getOpenRouterVideo?.(url, outbound, signal);
            void pending?.catch(() => {});
            return !!pending;
          });
          return allowed && pending ? await pending : null;
        },
        live?.key.trim() ?? "",
        snapshot
      ),
    };
  }

  private client(
    funding: Pick<Funding, "fundingId">,
    bindings?: readonly HostedRouteBinding[],
    command?: {
      authority: string;
      defaults: Readonly<Record<string, HostedRouteEntry["route"]>>;
    }
  ) {
    return new this.sdk.Fx({
      host: {
        directory: this.directory,
        authority: command?.authority ?? funding.fundingId,
        ...(command && { defaults: command.defaults }),
        bindings,
        // The application adapters use Main's authorized transport.
        env: { GRIDA_FX_BIN: this.executable, GRIDA_FX_NETWORK: "off" },
      },
    });
  }

  private async credential(funding: Funding) {
    const key = await this.keys.read(funding.provider).catch(() => null);
    if (
      key?.trim() &&
      FxChatProvider.fundingId(this.salt, funding.provider, key.trim()) ===
        funding.fundingId
    )
      return key;
  }

  private eligible(
    capability: HostedCapability,
    provider: ImageGenerationProvider,
    snapshot = this.options.catalogue()
  ): FxChatRoute[] {
    if (capability === "image.generate") {
      return [SUNBURST, FLARE].flatMap((model) => {
        const candidate = VisualModels.image(snapshot, model, provider);
        if (!candidate || candidate.binding_id !== model) return [];
        const gif = provider === "openrouter";
        const alpha = candidate.native_background === true;
        const maxUsd = STILL_IMAGE_MAX_USD;
        const formats = gif ? (["png", "gif"] as const) : (["png"] as const);
        return [
          {
            entry: {
              capability,
              route: `${model}@${provider}`,
              model_id: model,
              price: { cap_usd: maxUsd },
              features: [
                "png_output",
                ...(gif ? ["gif_output"] : []),
                ...(alpha ? ["alpha", "opaque_background"] : []),
              ],
            },
            model,
            label:
              model === SUNBURST
                ? "GPT Image 2.6 Sunburst"
                : "GPT Image 2.6 Flare",
            maxUsd,
            formats,
          },
        ];
      });
    }
    if (provider !== "openrouter") return [];
    const candidates = [
      {
        model: VEO,
        label: "Veo 3.1",
        min: 4,
        max: 8,
        duration: 8,
        perSecond: 0.4,
      },
      {
        model: "alibaba/wan-3.0",
        label: "Wan 3.0",
        min: 2,
        max: 10,
        duration: 5,
        perSecond: 0.2,
      },
    ] as const;
    return candidates.flatMap(
      ({ model, label, min, max, duration, perSecond }) => {
        const candidate = VisualModels.video(snapshot, model, provider);
        if (!candidate || candidate.binding_id !== model) return [];
        return [
          {
            entry: {
              capability,
              route: `${model}@${provider}`,
              model_id: model,
              features: ["text_to_video"],
              price: { usd: perSecond, unit: "second", max_units: max },
            },
            model,
            label,
            maxUsd: perSecond * max,
            formats: ["mp4"] as const,
            video: { min, max, duration, resolution: "720p" as const },
          },
        ];
      }
    );
  }

  private select(
    provider: ImageGenerationProvider,
    capability: HostedCapability,
    params: Record<string, unknown>,
    snapshot: ModelCatalogueSnapshot
  ) {
    const { prompt, model, outputFormat, background, duration, resolution } =
      params;
    if (
      typeof prompt !== "string" ||
      !prompt.isWellFormed() ||
      !prompt.trim() ||
      Buffer.byteLength(prompt) > 8192 ||
      (model !== undefined &&
        (typeof model !== "string" || !model.trim() || model.length > 256))
    )
      return failure("Provide a prompt and an available model.");
    const routes = this.eligible(capability, provider, snapshot);
    const selector =
      typeof model === "string" ? model.trim().toLowerCase() : undefined;
    const matches = selector
      ? routes.filter(
          (route) =>
            [route.model, route.entry.route, route.label].some(
              (name) => name.toLowerCase() === selector
            ) || route.label.toLowerCase().startsWith(`${selector} `)
        )
      : routes.filter(
          (route) =>
            route.model ===
            (capability === "image.generate" ? IMAGE_MODEL : VIDEO_MODEL)
        );
    if (matches.length > 1)
      return failure("Choose an exact route from list_media_routes.");
    const [route] = matches;
    if (!route)
      return failure(
        "That model is unavailable with the chat’s captured media provider."
      );
    let request: HostedCapabilityRequest;
    if (capability === "image.generate") {
      const format = outputFormat ?? "png";
      if (
        (format !== "gif" && format !== "png") ||
        !route.formats.includes(format)
      )
        return failure(
          "That image format is unavailable on the selected route."
        );
      if (
        (background !== undefined &&
          background !== "auto" &&
          background !== "opaque" &&
          background !== "transparent") ||
        (background !== undefined &&
          background !== "auto" &&
          (format === "gif" || !route.entry.features?.includes("alpha")))
      )
        return failure("That background is unavailable on the selected route.");
      request = {
        capability,
        route: route.entry.route,
        inputs: {
          prompt,
          output_format: format,
          ...(background && { background }),
        },
      };
    } else {
      if (!route.video) return failure("That route does not support video.");
      const seconds = duration ?? route.video.duration;
      const size = resolution ?? route.video.resolution;
      if (
        typeof seconds !== "number" ||
        !Number.isSafeInteger(seconds) ||
        seconds < route.video.min ||
        seconds > route.video.max ||
        (route.model === VEO && seconds % 2 !== 0) ||
        (size !== "720p" && size !== "1080p")
      )
        return failure("Choose a supported duration and either 720p or 1080p.");
      request = {
        capability,
        route: route.entry.route,
        inputs: { prompt, duration: seconds, resolution: size },
      };
    }
    return { request, route };
  }

  private validScope(scope: SessionBinding) {
    return (
      typeof scope.sessionId === "string" &&
      ID.test(scope.sessionId) &&
      typeof scope.binding === "string" &&
      HASH.test(scope.binding)
    );
  }

  private operation(
    scope: SessionBinding,
    callId: unknown,
    capability: HostedCapability
  ): Operation | undefined {
    if (
      !this.validScope(scope) ||
      typeof callId !== "string" ||
      !ID.test(callId)
    )
      return;
    return {
      capability,
      requestId: createHash("sha256")
        .update(
          JSON.stringify([
            "desktop-fx-chat-v1",
            scope.sessionId,
            scope.binding,
            callId,
            capability,
          ])
        )
        .digest("hex")
        .slice(0, 32),
    };
  }

  private async exclusive(
    operation: Operation,
    action: () => Promise<Reply>
  ): Promise<Reply> {
    const id = operation.requestId;
    if (this.working.has(id) || this.working.size >= 16) return UNCERTAIN;
    this.working.add(id);
    try {
      return await action();
    } catch {
      return UNCERTAIN;
    } finally {
      this.working.delete(id);
    }
  }

  private async read(operation: Operation): Promise<DirectClaim | undefined> {
    const claimed = this.commands.db
      .prepare("SELECT details FROM direct_calls WHERE id=?")
      .get(operation.requestId);
    if (claimed) {
      if (claimed.details === JSON.stringify(CHAT_OUTPUT_UNAVAILABLE))
        return CHAT_OUTPUT_UNAVAILABLE;
      return this.parse(operation, String(claimed.details));
    }
    // Operations recorded by the file-based journal can still be collected.
    let file;
    try {
      file = await fs.open(
        path.join(this.journalDirectory, `${operation.requestId}.json`),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.uid !== process.geteuid?.() ||
        (stat.mode & 0o777) !== 0o600 ||
        stat.size < 1 ||
        stat.size > JOURNAL_MAX_BYTES
      )
        throw new Error("fx_chat_journal_invalid");
      return this.parse(operation, await file.readFile("utf8"));
    } finally {
      await file.close();
    }
  }

  private parse(operation: Operation, details: string): Journal {
    const entry = JSON.parse(details) as Journal;
    if (
      (entry.provider !== "vercel" && entry.provider !== "openrouter") ||
      !HASH.test(entry.fundingId) ||
      entry.route?.capability !== operation.capability ||
      typeof entry.route.route !== "string" ||
      !entry.route.route.endsWith(`@${entry.provider}`) ||
      (operation.capability === "video.generate"
        ? entry.mediaType !== "video/mp4"
        : entry.mediaType !== "image/png" && entry.mediaType !== "image/gif")
    )
      throw new Error("fx_chat_journal_invalid");
    return entry;
  }
}

function failure(reason: string) {
  return { kind: "failed" as const, reason };
}
