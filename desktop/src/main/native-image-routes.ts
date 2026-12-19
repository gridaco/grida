// GRIDA-SEC-004 / GRIDA-SEC-014 — Desktop owns independent image funding.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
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
  funding: readonly FxFunding[];
  videoFunding?: FxByokFunding;
  preferredProvider?: FxFunding["provider"];
  media: {
    video: boolean;
    image?: false;
    edit?: true;
    referenceWorkflow?: true;
  };
  editFunding?: FxSubscriptionFunding;
};

export type ImageRouteSettings = Readonly<{
  provider: () => DesktopChatImageGenerationPreference;
  catalogue: () => ModelCatalogueSnapshot;
  providerHome: string;
  directory: string;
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
  private closed = false;
  private salt?: Promise<Buffer>;

  constructor(private readonly settings: ImageRouteSettings) {
    this.store = new ProviderCredentialStore({ home: settings.providerHome });
  }

  static async availableProviders(settings: ImageRouteSettings) {
    const { media } = settings;
    if (!media || settings.chatOutputs === null) return [];
    const store = new ProviderCredentialStore({ home: settings.providerHome });
    const ready: ImageGenerationProvider[] = [];
    for (const provider of PROVIDERS) {
      const offer = media.offer(provider, media.commandAvailable);
      if (
        offer &&
        (media.commandAvailable || offer.video) &&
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
    const mediaHost = this.settings.media;
    if (!mediaHost || !hosted || selected === null) return null;

    const snapshot = this.settings.catalogue();
    const preferredProvider = selected === "auto" ? undefined : selected;
    const allowSubscription =
      commandHost && authored && this.settings.reviewChatGptImages;
    const [subscription, editFunding, captures] = await Promise.all([
      allowSubscription ? mediaHost.subscriptionFunding() : undefined,
      allowSubscription && edit
        ? mediaHost.subscriptionEditFunding()
        : undefined,
      Promise.all(
        PROVIDERS.map((provider) =>
          this.captureByok(
            sessionId,
            provider,
            snapshot,
            mediaHost.offer(provider, commandHost, snapshot),
            binding,
            commandHost
          )
        )
      ),
    ]);
    if (this.closed || this.settings.provider() !== selected) return null;

    const alternatives = captures.filter((route) => route !== undefined);
    const funding = [
      ...(subscription ? [subscription] : []),
      ...alternatives.map((route) => route.funding),
    ];
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          "desktop-fx-media-choice-v1",
          sessionId,
          funding,
          ...(editFunding ? [editFunding] : []),
          ...(preferredProvider ? [preferredProvider] : []),
        ])
      )
      .digest("hex");

    // Retained turns can still name a single captured provider binding.
    const single =
      binding && binding !== id
        ? alternatives.find((route) => route.id === binding)
        : undefined;
    if (binding && binding !== id && !single) return null;
    if (!funding.length && !editFunding) return null;
    const sources = single ? [single] : alternatives;
    const videoFunding = sources.find((route) => route.media.video)?.funding;
    const references = sources.some((route) => route.references);
    const hasEdit = !single && !!editFunding;
    const media = {
      video: !!videoFunding,
      ...(hasEdit && { edit: true as const }),
      ...(referenceWorkflow &&
        sources.some(
          (route) => route.references && route.funding.provider === "openrouter"
        ) && { referenceWorkflow: true as const }),
      ...((single || !subscription) &&
        !sources.some((route) => route.media.image !== false) && {
          image: false as const,
        }),
    };
    const resolvedBinding = binding ?? id;
    if (!this.routes.has(resolvedBinding) && this.routes.size >= MAX_ROUTES)
      this.routes.delete(this.routes.keys().next().value!);
    this.routes.set(resolvedBinding, {
      sessionId,
      videoFunding,
      editFunding: hasEdit ? editFunding : undefined,
      funding: single ? [single.funding] : funding,
      preferredProvider,
      media,
    });
    return {
      binding: resolvedBinding,
      references: references || hasEdit,
      media,
    };
  }

  private async captureByok(
    sessionId: string,
    provider: ImageGenerationProvider,
    snapshot: ModelCatalogueSnapshot,
    offer: ReturnType<FxChatMedia["offer"]>,
    binding: unknown,
    commandHost: boolean
  ) {
    if (!offer) return;
    const { references, ...media } = offer;
    const key = (await this.store.read(provider).catch(() => null))?.trim();
    if (!key) return;
    const salt = await (this.salt ??= imageFundingSalt(
      this.settings.directory
    ).catch((error) => {
      this.salt = undefined;
      throw error;
    }));
    const fundingId = FxChatProvider.fundingId(salt, provider, key);
    const owner = NativeImageGeneration.forByok(provider, snapshot, {
      sessionId,
      fundingId,
    });
    // Reopen exact command-only bindings created before the funding group.
    const commandBinding =
      binding && (commandHost || media.image === false)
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
    const commandOnly =
      commandBinding !== undefined && binding === commandBinding;
    return {
      id: commandOnly ? commandBinding : owner?.binding,
      references:
        !commandOnly &&
        media.image !== false &&
        (commandHost ? references : owner?.supportsReference === true),
      funding: { provider, fundingId },
      media: commandOnly
        ? { video: media.video, image: false as const }
        : media,
    };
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
    const generationEnabled = () => this.settings.provider() !== null;
    const funding = generationEnabled() ? (captured?.funding ?? []) : [];
    return await this.settings.media?.openCommand(
      scope,
      funding,
      { ...hooks, allowNewGeneration: generationEnabled },
      signal,
      authored && imageCall,
      authored && imageWorkflow,
      captured?.preferredProvider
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
        return capability === "video.generate"
          ? await media.recoverVideo(scope, callId, signal)
          : { kind: "unavailable" };
      if (this.settings.provider() === null)
        return method === FxChatMedia.routesMethod
          ? { routes: [] }
          : { kind: "unavailable" };
      let captured = this.routes.get(imageBinding);
      if (!captured) {
        await this.resolve({ sessionId, binding: imageBinding }, true);
        captured = this.routes.get(imageBinding);
      }
      if (!captured || captured.sessionId !== sessionId || signal.aborted)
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
        const views = await Promise.all(
          captured.funding
            .filter(
              (source): source is FxByokFunding =>
                source.provider !== "chatgpt-subscription"
            )
            .map((source) => media.routes(scope, source, capability))
        );
        return {
          routes: views.flatMap(({ routes }) =>
            routes.filter((route) => permits(route.capability))
          ),
        };
      }
      const funding = captured.videoFunding;
      if (method !== FxChatMedia.videoMethod || !admitted.video || !funding)
        return { kind: "unavailable" };
      return await media.startVideo(
        scope,
        funding,
        value,
        signal,
        () => !this.closed && this.settings.provider() !== null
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
    if (this.settings.provider() === null) return { kind: "unavailable" };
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
    const byok =
      !explicitlySubscription &&
      captured.funding.find(
        (entry): entry is FxByokFunding => entry.provider === "openrouter"
      );
    const workflow =
      byok && media.selectReferenceWorkflow({ prompt, model, background });
    const subscriptionCompatible =
      reference.originalPng !== false && background !== "transparent";
    const subscriptionSelected =
      subscriptionCompatible &&
      captured.editFunding &&
      this.settings.reviewChatGptImages &&
      (explicitlySubscription ||
        (model === undefined &&
          (!captured.preferredProvider ||
            captured.preferredProvider === "chatgpt-subscription" ||
            !workflow)));
    const current =
      subscriptionSelected && (await media.subscriptionEditFunding());
    const liveSubscription =
      current &&
      current.fundingId === captured.editFunding?.fundingId &&
      (await hooks.checkAuthoredImageTurn?.());
    if (signal.aborted) return { kind: "unavailable" };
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
    const preference = captured.preferredProvider ?? "auto";
    const recipientAuthorized =
      preference === "auto" || preference === selected.funding.provider;
    const preferenceStillCurrent = () =>
      !this.closed &&
      !signal.aborted &&
      this.settings.provider() === preference;
    const checkUserAuthorization = async () =>
      recipientAuthorized &&
      preferenceStillCurrent() &&
      (await authority.checkUserAuthorizedReference?.()) === true &&
      preferenceStillCurrent();
    let approval:
      | Extract<WorkspaceReviewReceipt, { kind: "approved" }>
      | undefined;
    try {
      const userAuthorized =
        source !== undefined && (await checkUserAuthorization());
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
        if (
          this.settings.provider() === null ||
          (userAuthorized && !preferenceStillCurrent())
        )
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

  cancel(id: unknown) {
    if (typeof id === "number" || typeof id === "string") {
      this.hostedCalls.get(id)?.abort();
    }
  }

  close() {
    this.closed = true;
    for (const controller of this.hostedCalls.values()) controller.abort();
    this.hostedCalls.clear();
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
