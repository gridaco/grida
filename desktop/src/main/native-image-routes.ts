// GRIDA-SEC-004 / GRIDA-SEC-014 — Desktop owns independent image funding.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { catalog, VisualModels } from "@grida/ai/catalogue";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import { ProviderCredentialStore } from "@grida/auth/providers";
import type { DesktopChatImageGenerationPreference } from "@grida/desktop-bridge";
import type {
  FxByokFunding,
  FxCommandHooks,
  FxCommandScope,
  FxFunding,
  FxSubscriptionFunding,
} from "./fx-chat-command";
import { FxChatMedia, SUBSCRIPTION_EDIT_ROUTE } from "./fx-chat-media";
import { FxChatProvider } from "./fx-chat-provider";
import { requirePrivateDirectory } from "./native-agent-hooks";
import type { NativeChatOutputs } from "./native-chat-outputs";
import {
  NativeImageGeneration,
  type GenerationAuthority,
  type ImageGenerationProvider,
  type NativeImageReply,
} from "./native-image-generation";
import type { EditImageRequest } from "./native-image-edit-request";
import type { WorkspaceReviewReceipt } from "./native-workspace-review";

const PROVIDERS = ["openrouter", "vercel"] as const;
const MAX_ROUTES = 256;
type ImageRoute = {
  sessionId: string;
  funding?: FxByokFunding;
  commandFunding?: readonly FxFunding[];
  image?: NativeImageGeneration;
  media?: {
    video: boolean;
    image?: false;
    edit?: true;
    referenceWorkflow?: true;
  };
  editFunding?: FxSubscriptionFunding;
  referenceOwners?: readonly NativeImageGeneration[];
};

function imageOwners(route: ImageRoute): ReadonlySet<NativeImageGeneration> {
  const owners = new Set(route.referenceOwners);
  if (route.image) owners.add(route.image);
  return owners;
}

export type ImageRouteSettings = Readonly<{
  provider: () => DesktopChatImageGenerationPreference;
  catalogue: () => ModelCatalogueSnapshot;
  providerHome: string;
  directory: string;
  request: (init: RequestInit) => Promise<Response>;
  chatOutputs?: NativeChatOutputs | null;
  media?: FxChatMedia;
  reviewChatGptImages?: boolean;
  reviewCommand?: import("./native-workspace-review").NativeWorkspaceReview["confirm"];
}>;

/** A native worker's image bindings are scoped to its chats, independent of inference. */
export class NativeImageRoutes {
  static readonly capability = "co.grida/media/image-route";
  static readonly method = `_${this.capability}`;
  private readonly store: ProviderCredentialStore;
  private readonly routes = new Map<string, ImageRoute>();
  private readonly hostedCalls = new Map<number | string, AbortController>();
  private readonly resolving = new Map<number | string, symbol>();
  private closed = false;
  private salt?: Promise<Buffer>;

  constructor(private readonly settings: ImageRouteSettings) {
    this.store = new ProviderCredentialStore({ home: settings.providerHome });
  }

  static async availableProviders(settings: ImageRouteSettings) {
    if (settings.chatOutputs === null) return [];
    const snapshot = settings.catalogue();
    const store = new ProviderCredentialStore({ home: settings.providerHome });
    const ready: ImageGenerationProvider[] = [];
    for (const provider of PROVIDERS) {
      if (
        (settings.media?.offer(provider, true) ||
          VisualModels.image(
            snapshot,
            catalog.image.desktop_chat_default_id,
            provider
          )) &&
        (await store.read(provider).catch(() => null))?.trim()
      )
        ready.push(provider);
    }
    return ready;
  }

  static async chatgptSubscription(settings: ImageRouteSettings) {
    if (
      !settings.reviewChatGptImages ||
      !settings.chatOutputs ||
      !settings.media?.commandAvailable
    )
      return;
    return {
      ready: !!(await settings.media.subscriptionFunding().catch(() => null)),
    };
  }

  async resolve(
    value: unknown,
    hosted = false,
    commandHost = false,
    authored = false,
    edit = false,
    referenceWorkflow = false
  ): Promise<{
    binding: string;
    references: boolean;
    media?: ImageRoute["media"];
  } | null> {
    if (
      this.closed ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      return null;
    const { sessionId, binding } = value as Record<string, unknown>;
    if (
      typeof sessionId !== "string" ||
      !/^[A-Za-z0-9_.:@/-]{1,256}$/.test(sessionId) ||
      (binding !== undefined &&
        (typeof binding !== "string" || !/^[0-9a-f]{64}$/.test(binding))) ||
      Object.keys(value).length !== (binding === undefined ? 1 : 2)
    )
      return null;

    const selected = this.settings.provider();
    const snapshot = this.settings.catalogue();
    if (
      commandHost &&
      hosted &&
      authored &&
      this.settings.reviewChatGptImages &&
      (selected === "auto" || selected === "chatgpt-subscription")
    ) {
      const [subscription, editFunding] = await Promise.all([
        this.settings.media?.subscriptionFunding(),
        edit ? this.settings.media?.subscriptionEditFunding() : undefined,
      ]);
      const alternatives =
        selected === "auto"
          ? (
              await Promise.all(
                PROVIDERS.map((provider) =>
                  this.captureByok(
                    sessionId,
                    provider,
                    snapshot,
                    hosted,
                    commandHost
                  )
                )
              )
            ).filter((route) => route !== undefined)
          : [];
      const primary = alternatives[0];
      const commandFunding = [
        ...(subscription ? [subscription] : []),
        ...alternatives.map(({ route }) => route.funding),
      ];
      if (this.closed || this.settings.provider() !== selected) return null;
      const id = createHash("sha256")
        .update(
          JSON.stringify([
            "desktop-fx-media-choice-v1",
            sessionId,
            commandFunding,
            ...(editFunding ? [editFunding] : []),
          ])
        )
        .digest("hex");
      if (
        (commandFunding.length || editFunding) &&
        (!binding || binding === id)
      ) {
        const media = {
          video: alternatives.some(({ route }) => route.media?.video),
          ...(editFunding && { edit: true as const }),
          ...(referenceWorkflow &&
            alternatives.some(
              ({ route, references }) =>
                references && route.funding.provider === "openrouter"
            ) && { referenceWorkflow: true as const }),
          ...(!subscription &&
            !alternatives.some(
              ({ route }) => route.media && route.media.image !== false
            ) && { image: false as const }),
        };
        const referenceOwners = alternatives.flatMap(({ route, references }) =>
          references && route.image ? [route.image] : []
        );
        const reference = referenceOwners[0];
        return this.retain(id, {
          ...primary?.route,
          image: reference ?? primary?.route.image,
          sessionId,
          editFunding,
          referenceOwners,
          commandFunding,
          media,
        })
          ? { binding: id, references: !!reference || !!editFunding, media }
          : null;
      }
      if (!binding) return null;
    }
    const candidates =
      binding || selected === "auto"
        ? PROVIDERS
        : selected === "openrouter" || selected === "vercel"
          ? [selected]
          : [];
    for (const provider of candidates) {
      const captured = await this.captureByok(
        sessionId,
        provider,
        snapshot,
        hosted,
        commandHost,
        binding
      );
      if (!captured || (binding && captured.id !== binding)) continue;
      const route: ImageRoute = captured.route;
      if (
        referenceWorkflow &&
        captured.references &&
        route.media &&
        provider === "openrouter"
      ) {
        route.media = { ...route.media, referenceWorkflow: true };
      }
      if (this.closed || (!binding && this.settings.provider() !== selected))
        return null;
      if (!this.retain(captured.id, route)) return null;
      return {
        binding: captured.id,
        references: captured.references,
        ...(route.media && { media: route.media }),
      };
    }
    return null;
  }

  private async captureByok(
    sessionId: string,
    provider: ImageGenerationProvider,
    snapshot: ModelCatalogueSnapshot,
    hosted: boolean,
    commandHost: boolean,
    binding?: string
  ) {
    const media =
      hosted || commandHost
        ? this.settings.media?.offer(provider, commandHost)
        : undefined;
    if (
      !media &&
      !VisualModels.image(
        snapshot,
        catalog.image.desktop_chat_default_id,
        provider
      )
    )
      return;
    const key = (await this.store.read(provider).catch(() => null))?.trim();
    if (!key) return;
    const salt = await (this.salt ??= imageFundingSalt(
      this.settings.directory
    ).catch((error) => {
      this.salt = undefined;
      throw error;
    }));
    const identify = (key: string) =>
      FxChatProvider.fundingId(salt, provider, key);
    const fundingId = identify(key);
    const owner = NativeImageGeneration.forByok(
      provider,
      undefined,
      this.settings.request,
      snapshot,
      {
        sessionId,
        fundingId,
        prove: async () => {
          const current = (
            await this.store.read(provider).catch(() => null)
          )?.trim();
          if (!current || identify(current) !== fundingId) return;
          const nonce = randomBytes(16).toString("hex");
          return {
            nonce,
            proof: createHash("sha256")
              .update(`grida-desktop-image-key-v1\0${nonce}\0${current}`)
              .digest("hex"),
          };
        },
      }
    );
    // A command can be funded when only a different image model or video is available.
    const commandBinding =
      (commandHost || media?.image === false) && media
        ? createHash("sha256")
            .update(
              JSON.stringify([
                "desktop-fx-command-funding-v1",
                sessionId,
                provider,
                fundingId,
              ])
            )
            .digest("hex")
        : undefined;
    const commandOnly: boolean =
      commandBinding !== undefined &&
      (media?.image === false || binding === commandBinding);
    const id: string | undefined = commandOnly
      ? commandBinding
      : owner?.binding;
    if (!id) return;
    const admitted =
      commandOnly && media
        ? { video: media.video, image: false as const }
        : media;
    return {
      id,
      references: !commandOnly && owner?.supportsReference === true,
      route: {
        sessionId,
        funding: { provider, fundingId },
        image: commandOnly ? undefined : owner,
        media: admitted,
      },
    };
  }

  private retain(id: string, route: ImageRoute) {
    const existing = this.routes.get(id);
    if (existing) {
      if (route.media) existing.media = route.media;
      return true;
    }
    if (this.routes.size >= MAX_ROUTES) {
      const unused = [...this.routes].find(([, route]) =>
        [...imageOwners(route)].every((owner) => owner.unused)
      );
      if (!unused) return false;
      this.routes.delete(unused[0]);
      for (const owner of imageOwners(unused[1])) owner.close();
    }
    this.routes.set(id, route);
    return true;
  }

  get commandAvailable() {
    return !this.closed && this.settings.media?.commandAvailable === true;
  }

  async openCommand(
    scope: FxCommandScope,
    hooks: FxCommandHooks = {},
    signal = new AbortController().signal,
    authored = false,
    imageCall = false,
    imageWorkflow = false
  ) {
    if (!this.commandAvailable || signal.aborted) return;
    let captured = this.routes.get(scope.imageBinding);
    if (!captured) {
      await this.resolve(
        { sessionId: scope.sessionId, binding: scope.imageBinding },
        true,
        true,
        authored
      );
      if (authored && !this.routes.has(scope.imageBinding))
        await this.resolve(
          { sessionId: scope.sessionId, binding: scope.imageBinding },
          true,
          true,
          true,
          true
        );
      captured = this.routes.get(scope.imageBinding);
    }
    if (
      (captured && captured.sessionId !== scope.sessionId) ||
      this.closed ||
      signal.aborted
    )
      return;
    return await this.settings.media?.openCommand(
      scope,
      captured?.commandFunding ?? (captured?.funding ? [captured.funding] : []),
      hooks,
      signal,
      authored && imageCall,
      authored && imageWorkflow
    );
  }

  callScope(
    sessionId: string,
    turnId: string,
    toolCallId: string,
    operationId: string
  ) {
    if (this.closed) return;
    return this.settings.media?.callScope(
      sessionId,
      turnId,
      toolCallId,
      operationId
    );
  }

  recoverCommand(
    scope: FxCommandScope,
    mode: "status" | "collect",
    hooks?: FxCommandHooks,
    signal?: AbortSignal,
    operationId?: string
  ) {
    return (
      this.settings.media?.recoverCommand(
        scope,
        mode,
        hooks,
        signal,
        operationId
      ) ?? Promise.resolve([])
    );
  }

  async forgetCommandActivity(sessionId: string) {
    await this.settings.media?.forgetCommandActivity(sessionId);
  }

  commandActivity(sessionId: string, turnId: string, toolCallId: string) {
    return (
      this.settings.media?.commandActivity(sessionId, turnId, toolCallId) ?? []
    );
  }

  async openCommandViewer(
    sessionId: string,
    turnId: string,
    toolCallId: string,
    operationId: string,
    signal: AbortSignal
  ) {
    if (this.closed) return;
    return await this.settings.media?.openCommandViewer(
      sessionId,
      turnId,
      toolCallId,
      operationId,
      signal
    );
  }

  async hosted(
    method: string,
    id: number | string,
    value: Record<string, unknown>
  ) {
    const { media } = this.settings;
    const { imageBinding, sessionId, callId, capability } = value;
    if (
      !media ||
      this.closed ||
      this.hostedCalls.has(id) ||
      this.hostedCalls.size >= 16 ||
      typeof imageBinding !== "string" ||
      typeof sessionId !== "string"
    )
      return { kind: "unavailable" };
    const scope = { binding: imageBinding, sessionId };
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(90_000),
    ]);
    this.hostedCalls.set(id, controller);
    try {
      if (method === FxChatMedia.recoverMethod)
        return await media.recover(scope, capability, callId, signal);
      let captured = this.routes.get(imageBinding);
      if (!captured || (captured.sessionId === sessionId && !captured.media)) {
        await this.resolve({ sessionId, binding: imageBinding }, true);
        captured = this.routes.get(imageBinding);
      }
      if (
        !captured?.media ||
        !captured.funding ||
        captured.sessionId !== sessionId ||
        signal.aborted
      )
        return method === FxChatMedia.routesMethod
          ? { routes: [] }
          : { kind: "unavailable" };
      const admitted = captured.media;
      const permits = (capability: unknown) =>
        capability === "image.generate"
          ? admitted.image !== false
          : capability === "video.generate" && admitted.video;
      if (method === FxChatMedia.routesMethod) {
        if (capability !== undefined && !permits(capability))
          return { routes: [] };
        const { routes } = await media.routes(
          scope,
          captured.funding,
          capability
        );
        return { routes: routes.filter((route) => permits(route.capability)) };
      }
      const isImage = method === NativeImageGeneration.method;
      if (!isImage && method !== FxChatMedia.videoMethod)
        return { kind: "unavailable" };
      if (!permits(isImage ? "image.generate" : "video.generate"))
        return { kind: "unavailable" };
      if (
        isImage &&
        (value.chatOutput !== true ||
          value.referencePng !== undefined ||
          value.referenceOrigin !== undefined ||
          value.referencePath !== undefined)
      )
        return { kind: "unavailable" };
      return await media.start(
        scope,
        captured.funding,
        isImage ? "image.generate" : "video.generate",
        value,
        signal
      );
    } catch {
      return method === FxChatMedia.routesMethod
        ? { routes: [] }
        : { kind: "uncertain" };
    } finally {
      this.hostedCalls.delete(id);
    }
  }

  async edit(
    value: EditImageRequest,
    authority: GenerationAuthority,
    hooks: FxCommandHooks,
    signal: AbortSignal
  ): Promise<NativeImageReply> {
    const media = this.settings.media;
    if (this.closed || !media || signal.aborted) return { kind: "unavailable" };
    const { scope, reference, prompt, model, background } = value;
    const recovered = await media.recoverEdit(scope, hooks, signal);
    if (recovered) return recovered;
    let captured = this.routes.get(scope.imageBinding);
    if (!captured) {
      await this.resolve(
        { sessionId: scope.sessionId, binding: scope.imageBinding },
        true,
        true,
        true,
        true,
        true
      );
      captured = this.routes.get(scope.imageBinding);
    }
    if (captured?.sessionId !== scope.sessionId || signal.aborted)
      return { kind: "unavailable" };

    const explicitlySubscription =
      model === "chatgpt-subscription" ||
      model === "gpt-image-2" ||
      model === SUBSCRIPTION_EDIT_ROUTE;
    const subscriptionCompatible =
      reference.originalPng !== false && background !== "transparent";
    const subscriptionSelected =
      subscriptionCompatible &&
      captured.editFunding &&
      this.settings.reviewChatGptImages &&
      (model === undefined || explicitlySubscription);
    const current =
      subscriptionSelected && (await media.subscriptionEditFunding());
    const liveSubscription =
      current &&
      current.fundingId === captured.editFunding?.fundingId &&
      (await hooks.checkAuthoredImageTurn?.());
    if (signal.aborted) return { kind: "unavailable" };
    const byok =
      !liveSubscription &&
      !explicitlySubscription &&
      (
        captured.commandFunding ?? (captured.funding ? [captured.funding] : [])
      ).find(
        (entry): entry is FxByokFunding => entry.provider === "openrouter"
      );
    const workflow =
      byok && media.selectReferenceWorkflow({ prompt, model, background });
    const selected = liveSubscription
      ? { funding: current, model: "gpt-image-2", workflow: undefined }
      : byok &&
        workflow && { funding: byok, model: workflow.route.model, workflow };
    if (!selected) return { kind: "unavailable" };
    const checkReference = async () =>
      !this.closed &&
      !signal.aborted &&
      (await authority.checkReference?.()) === true &&
      !this.closed &&
      !signal.aborted;
    if (selected.workflow && !(await checkReference()))
      return { kind: "unavailable" };

    const source =
      reference.kind === "attachment"
        ? { kind: "attachment" as const }
        : reference.kind === "workspace" && reference.path
          ? { kind: "workspace" as const, path: reference.path }
          : undefined;
    const review =
      source?.kind === "attachment"
        ? authority.reviewAttachment
        : source?.kind === "workspace"
          ? authority.reviewWorkspace
          : undefined;
    const preference = this.settings.provider();
    const preferenceStillCurrent = () =>
      !this.closed &&
      !signal.aborted &&
      this.settings.provider() === preference;
    const checkUserAuthorization = async () =>
      preferenceStillCurrent() &&
      (await authority.checkUserAuthorizedReference?.()) === true &&
      preferenceStillCurrent();
    let approval:
      | Extract<WorkspaceReviewReceipt, { kind: "approved" }>
      | undefined;
    try {
      const userAuthorized =
        source !== undefined &&
        (preference === "auto" || preference === selected.funding.provider) &&
        (await checkUserAuthorization());
      if (
        this.closed ||
        signal.aborted ||
        (reference.kind === "library"
          ? !authority.libraryReference
          : !source || (!userAuthorized && !review)) ||
        !media.reserveEditIntent(scope, selected.workflow !== undefined)
      )
        return { kind: "unavailable" };

      if (review && source && !userAuthorized) {
        const receipt = await review({
          model: selected.model,
          provider: selected.funding.provider,
          signal,
          source,
        });
        if (receipt.kind === "declined") {
          media.declineEditIntent(scope);
          return { kind: "reference_declined" };
        }
        if (receipt.kind !== "approved") return { kind: "unavailable" };
        approval = receipt;
        signal = AbortSignal.any([signal, receipt.signal]);
      }
      const checkApproval = () => {
        approval?.check();
        // The dispatch claim checks again after the asynchronous witness.
        if (userAuthorized && !preferenceStillCurrent())
          throw new Error("fx_image_reference_preference_changed");
      };
      const checkTransfer = async (
        check: () => Promise<boolean> | undefined
      ) => {
        if (
          signal.aborted ||
          !(await check()) ||
          (userAuthorized && !(await checkUserAuthorization()))
        )
          return false;
        checkApproval();
        return !signal.aborted;
      };
      const input = {
        prompt,
        reference: Buffer.from(reference.png, "base64"),
        digest: reference.sha256,
      };
      if (selected.workflow)
        return await media.startReferenceWorkflow(
          scope,
          selected.funding,
          { ...input, background },
          selected.workflow,
          {
            ...hooks,
            checkReference: () => checkTransfer(checkReference),
            checkApproval,
          },
          signal
        );

      return await media.startEdit(
        scope,
        selected.funding,
        input,
        {
          ...hooks,
          checkAuthoredImageTurn: () =>
            checkTransfer(() => hooks.checkAuthoredImageTurn?.()),
        },
        signal
      );
    } catch {
      return { kind: "unavailable" };
    } finally {
      approval?.close();
    }
  }

  async recoverEdit(
    scope: FxCommandScope,
    hooks: FxCommandHooks,
    signal: AbortSignal
  ): Promise<NativeImageReply> {
    if (this.closed || signal.aborted) return { kind: "unavailable" };
    return (
      (await this.settings.media?.recoverEdit(scope, hooks, signal)) ?? {
        kind: "unavailable",
      }
    );
  }

  async generate(
    binding: unknown,
    id: number | string,
    params: Record<string, unknown>,
    authority: GenerationAuthority
  ) {
    if (
      this.closed ||
      typeof binding !== "string" ||
      !/^[0-9a-f]{64}$/.test(binding)
    )
      return { kind: "unavailable" as const };
    const retained = this.routes.get(binding)?.image;
    if (retained) return await retained.generate(id, params, authority);
    if (this.resolving.has(id) || this.resolving.size >= MAX_ROUTES)
      return { kind: "unavailable" as const };
    const lookup = Symbol();
    this.resolving.set(id, lookup);
    try {
      const resolved = await this.resolve({
        sessionId: params.sessionId,
        binding,
      }).catch(() => null);
      if (!resolved || this.resolving.get(id) !== lookup)
        return { kind: "unavailable" as const };
      const route = this.routes.get(binding)?.image;
      return route
        ? await route.generate(id, params, authority)
        : { kind: "unavailable" as const };
    } finally {
      if (this.resolving.get(id) === lookup) this.resolving.delete(id);
    }
  }

  cancel(id: unknown) {
    if (typeof id === "number" || typeof id === "string") {
      this.resolving.delete(id);
      this.hostedCalls.get(id)?.abort();
    }
    for (const route of this.routes.values()) {
      for (const owner of imageOwners(route)) owner.cancel(id);
    }
  }

  close() {
    this.closed = true;
    this.resolving.clear();
    for (const controller of this.hostedCalls.values()) controller.abort();
    this.hostedCalls.clear();
    for (const route of this.routes.values()) {
      for (const owner of imageOwners(route)) owner.close();
    }
    this.routes.clear();
  }
}

/** The protected host salt makes retained funding bindings stable across restart. */
export async function imageFundingSalt(directory: string): Promise<Buffer> {
  await fs
    .mkdir(directory, { mode: 0o700 })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  await requirePrivateDirectory(directory);
  const filename = path.join(directory, "funding-salt");
  try {
    await fs.lstat(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Sidecar startup and chat admission may race to create the first salt.
    const staged = path.join(
      directory,
      `.funding-salt-${randomBytes(16).toString("hex")}`
    );
    await fs.writeFile(staged, randomBytes(32), { flag: "wx", mode: 0o600 });
    try {
      await fs.link(staged, filename).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    } finally {
      await fs.unlink(staged);
    }
  }
  const file = await fs.open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.geteuid?.() ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.size !== 32
    )
      throw new Error("native_image_funding_scope_invalid");
    const salt = await file.readFile();
    if (salt.length !== 32)
      throw new Error("native_image_funding_scope_invalid");
    return salt;
  } finally {
    await file.close();
  }
}
