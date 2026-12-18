// GRIDA-SEC-004 / GRIDA-SEC-014 — a native invocation can recover only its original FX request.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { catalog, VisualModels } from "@grida/ai/catalogue";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import { ProviderCredentialStore } from "@grida/auth/providers";
import type {
  AdapterCall,
  FxHostDelivery,
  FxHostFileTransfer,
  SendOutcome,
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
  EDIT_STAGE,
  type FxByokFunding,
  type FxCommandPolicy,
  type FxCommandHooks,
  type FxCommandScope,
  type FxFunding,
  type FxMediaCapability,
  type FxSubscriptionFunding,
} from "./fx-chat-command";
import { FxChatProvider } from "./fx-chat-provider";
import { boundedFile } from "./native-agent-files";
import { requirePrivateDirectory } from "./native-agent-hooks";
import type { NativeChatOutputs } from "./native-chat-outputs";
import type {
  ImageGenerationProvider,
  NativeImageReply,
} from "./native-image-generation";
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
const VIDEO_MODEL = catalog.video.desktop_chat_default_id;
// Preserve the existing Sunburst per-image ceiling. GIF requests use four frames.
const STILL_IMAGE_MAX_USD = 0.76;
const GIF_IMAGE_MAX_USD = STILL_IMAGE_MAX_USD * 4;

type SessionBinding = Readonly<{ sessionId: string; binding: string }>;
type Funding = FxByokFunding;
type ReferenceInput = { prompt: string; reference: Buffer; digest: string };
type ReferenceSelection = {
  route: FxChatRoute;
  request: HostedCapabilityRequest;
  snapshot: ModelCatalogueSnapshot;
};
type ReferenceTransfer = Pick<
  FxHostFileTransfer,
  "files" | "callKey" | "route"
>;
type Operation = Readonly<{ requestId: string }>;
type Journal = Funding &
  Readonly<{
    route: HostedRouteEntry;
    mediaType: "video/mp4";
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
    | (Pick<NativeChatGptHost, "imageScope" | "generateImage"> &
        Partial<Pick<NativeChatGptHost, "imageEditScope" | "editImage">>)
    | undefined;
}>;

const SUBSCRIPTION_IMAGE: HostedRouteEntry = {
  capability: "image.generate",
  route: "gpt-image-2@chatgpt-subscription",
  model_id: "gpt-image-2",
  price: { usd: 0 },
  features: ["png_output", "text_to_image", "opaque_background"],
};
export const SUBSCRIPTION_EDIT_ROUTE = "gpt-image-2@chatgpt-subscription";
const SUBSCRIPTION_EDIT: HostedRouteEntry<"image.edit"> = {
  capability: "image.edit",
  route: SUBSCRIPTION_EDIT_ROUTE,
  model_id: "gpt-image-2",
  price: { usd: 0 },
  features: ["image_input", "opaque_background", "png_output"],
  max_input_pictures: 1,
};
const EDIT_REFUSED = {
  outcome: "refused",
  reason: "ChatGPT subscription image edit was not submitted.",
} as const;
const EDIT_WORKFLOW = JSON.stringify({
  fx: "workflow/v1",
  id: "chat-image-edit",
  title: "Edit one image",
  inputs: {
    reference: { type: "file", kind: "image" },
    prompt: { type: "string" },
  },
  steps: {
    edit: {
      uses: "fx/image.edit@1",
      route: SUBSCRIPTION_EDIT_ROUTE,
      with: {
        image: "${{ inputs.reference }}",
        prompt: "${{ inputs.prompt }}",
        background: "opaque",
      },
    },
  },
  outputs: { edited: "${{ steps.edit.outputs.image }}" },
});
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
    const commands = await FxChatJournal.open(journal);
    try {
      await removeAbandonedEditStages(
        journal,
        undefined,
        commands.editStages(undefined, true)
      );
    } catch (error) {
      commands.db.close();
      throw error;
    }
    return new FxChatMedia(
      options,
      sdk,
      program.path,
      directory,
      journal,
      salt,
      commands
    );
  }

  get commandAvailable() {
    return !this.closing;
  }

  async subscriptionFunding(): Promise<FxSubscriptionFunding | undefined> {
    const fundingId = await this.options.chatgptImages?.()?.imageScope();
    if (fundingId) return { provider: "chatgpt-subscription", fundingId };
  }

  async subscriptionEditFunding(): Promise<FxSubscriptionFunding | undefined> {
    const host = this.options.chatgptImages?.();
    const fundingId = host?.editImage && (await host.imageEditScope?.());
    if (fundingId) return { provider: "chatgpt-subscription", fundingId };
  }

  reserveEditIntent(scope: FxCommandScope, byok = false) {
    if (!this.commandAvailable || this.deleting.has(scope.sessionId))
      return false;
    return new FxChatCommand(
      this.commands,
      scope,
      this.options.outputs
    ).reserveEditIntent(byok);
  }

  declineEditIntent(scope: FxCommandScope) {
    if (!this.commandAvailable || this.deleting.has(scope.sessionId)) return;
    new FxChatCommand(
      this.commands,
      scope,
      this.options.outputs
    ).declineEditIntent();
  }

  async startEdit(
    scope: FxCommandScope,
    funding: FxSubscriptionFunding,
    input: ReferenceInput,
    hooks: FxCommandHooks,
    signal: AbortSignal
  ): Promise<NativeImageReply> {
    const command = new FxChatCommand(
      this.commands,
      scope,
      this.options.outputs
    );
    const lease = this.begin(command);
    if (!lease) return UNCERTAIN;
    signal = AbortSignal.any([signal, lease.abort.signal]);
    let stage: string | undefined;
    try {
      if (command.editOperation())
        return await this.editResult(command, hooks, signal);
      const check = async () => {
        signal.throwIfAborted();
        if (!(await hooks.checkAuthoredImageTurn?.()))
          throw new Error("fx_image_edit_turn_unavailable");
        signal.throwIfAborted();
      };
      const { prompt, reference, digest } = input;
      const host = this.options.chatgptImages?.();
      if (
        !host?.editImage ||
        (await host.imageEditScope?.()) !== funding.fundingId ||
        createHash("sha256").update(reference).digest("hex") !== digest
      )
        return UNAVAILABLE;
      await check();
      await this.options.outputs.prepare(scope.sessionId);
      stage = await fs.mkdtemp(
        path.join(
          this.journalDirectory,
          `image-edit-${process.pid}-${sessionDigest(scope.sessionId)}-`
        )
      );
      const source = path.join(stage, "reference.png");
      const target = path.join(stage, "edit.yaml");
      const options = { mode: 0o600, flag: "wx" } as const;
      await Promise.all([
        fs.writeFile(path.join(stage, "fx.yaml"), "fx: project/v1\n", options),
        fs.writeFile(source, reference, options),
        fs.writeFile(target, EDIT_WORKFLOW, options),
      ]);
      const client = this.client(
        funding,
        [
          this.editBinding(async (call) => {
            const file = call.files.get(digest);
            if (
              call.route.id !== SUBSCRIPTION_EDIT_ROUTE ||
              call.attempt !== 1 ||
              call.request.prompt !== prompt ||
              call.files.size !== 1 ||
              !file ||
              file.kind !== "image/png" ||
              file.size !== reference.length ||
              call.request.image !== file
            )
              return EDIT_REFUSED;
            const requestSignal = AbortSignal.any([signal, call.signal]);
            try {
              const bytes = await boundedFile(file.path, file.size, false);
              if (!bytes.equals(reference)) return EDIT_REFUSED;
              requestSignal.throwIfAborted();
              await check();
              requestSignal.throwIfAborted();
              if (!command.claimEditDispatch(call.key, digest, bytes.length))
                return EDIT_REFUSED;
              const result = await host.editImage!(
                funding.fundingId,
                prompt,
                bytes,
                requestSignal,
                check
              ).catch(() => ({ status: "uncertain" as const }));
              if (result.status === "unavailable") {
                command.clearUnsentSubscriptionDispatch();
                return EDIT_REFUSED;
              }
              if (result.status === "uncertain")
                return {
                  outcome: "failed",
                  retryable: false,
                  reason:
                    "ChatGPT did not confirm whether the image was edited.",
                };
              return {
                outcome: "answered",
                files: { image: { bytes: result.bytes, kind: "image/png" } },
              };
            } catch {
              return EDIT_REFUSED;
            }
          }),
        ],
        { authority: command.authority, defaults: {} }
      );
      const plan = await client.workflows.prepare(target, {
        cwd: stage,
        inputs: { reference: source, prompt },
        maxUsd: 0,
        signal,
      });
      const planId = plan.hostPlanId;
      if (
        !plan.ok ||
        !planId ||
        plan.forecast.highUsd !== 0 ||
        plan.forecast.unpricedCalls !== 0
      )
        return UNAVAILABLE;
      const policy: FxCommandPolicy = {
        ...funding,
        routes: [{ entry: SUBSCRIPTION_EDIT, maxUsd: 0, funding }],
        defaults: {},
      };
      await client.workflows
        .run(plan, {
          live: true,
          maxUsd: 0,
          signal,
          onAuthorize: (operation) =>
            command.authorizeEdit(
              operation,
              planId,
              policy,
              { digest, size: reference.length, prompt },
              hooks,
              signal
            ),
          onAccepted: (receipt) => command.accept(receipt, hooks, signal),
          authorizeFiles: async (transfer) => {
            const file = transfer.files[0];
            if (
              transfer.capability !== "image.edit" ||
              transfer.route !== SUBSCRIPTION_EDIT_ROUTE ||
              transfer.files.length !== 1 ||
              !file ||
              file.kind !== "image/png" ||
              file.digest !== digest ||
              file.size !== reference.length
            )
              return false;
            try {
              await check();
              return command.authorizeEditFile(
                transfer.id,
                transfer.callKey,
                digest,
                file.size
              );
            } catch {
              return false;
            }
          },
          onDelivery: (delivery) =>
            this.publishEdit(command, delivery, hooks, signal),
        })
        .catch(() => undefined);
      return await this.editResult(command, hooks, signal);
    } catch {
      command.settleUnpublishedEdit(hooks);
      return command.editOperation()?.dispatched ? UNCERTAIN : UNAVAILABLE;
    } finally {
      try {
        if (stage) await fs.rm(stage, { recursive: true, force: true });
      } finally {
        lease.finish();
      }
    }
  }

  selectReferenceWorkflow(input: {
    prompt: string;
    model?: string;
    background?: "auto" | "opaque" | "transparent";
  }): ReferenceSelection | undefined {
    const provider = "openrouter";
    const snapshot = this.options.catalogue();
    const selection = this.select(
      provider,
      "image.generate",
      { ...input, model: input.model === provider ? undefined : input.model },
      snapshot
    );
    if (
      "kind" in selection ||
      VisualModels.image(snapshot, selection.route.model, provider, true)
        ?.binding_id !== selection.route.model
    )
      return;
    return { ...selection, snapshot };
  }

  async startReferenceWorkflow(
    scope: FxCommandScope,
    funding: FxByokFunding,
    input: ReferenceInput & { background?: "auto" | "opaque" | "transparent" },
    { route, request, snapshot }: ReferenceSelection,
    hooks: FxCommandHooks & {
      checkReference: () => Promise<boolean>;
      checkApproval: () => void;
    },
    signal: AbortSignal
  ): Promise<NativeImageReply> {
    const command = new FxChatCommand(
      this.commands,
      scope,
      this.options.outputs
    );
    const lease = this.begin(command);
    if (!lease) return UNCERTAIN;
    signal = AbortSignal.any([signal, lease.abort.signal]);
    let stage: string | undefined;
    try {
      const { prompt, reference, digest, background } = input;
      const capability = "image.generate";
      if (
        funding.provider !== "openrouter" ||
        createHash("sha256").update(reference).digest("hex") !== digest
      )
        return UNAVAILABLE;
      const entry: HostedRouteEntry = {
        ...route.entry,
        price: { usd: STILL_IMAGE_MAX_USD },
        features: [
          ...(route.entry.features ?? []).filter(
            (feature) => feature !== "gif_output"
          ),
          "image_input",
        ],
        max_input_pictures: 1,
      };
      const key = await this.credential(funding);
      if (!key || !(await hooks.checkReference()) || signal.aborted)
        return UNAVAILABLE;
      await this.options.outputs.prepare(scope.sessionId);
      stage = await fs.mkdtemp(
        path.join(
          this.journalDirectory,
          `image-edit-${process.pid}-${sessionDigest(scope.sessionId)}-`
        )
      );
      const source = path.join(stage, "reference.png");
      const target = path.join(stage, "generate.yaml");
      const stageMatches = async () =>
        (
          await boundedFile(source, reference.length, true).catch(
            () => undefined
          )
        )?.equals(reference) === true;
      const options = { mode: 0o600, flag: "wx" } as const;
      await Promise.all([
        fs.writeFile(path.join(stage, "fx.yaml"), "fx: project/v1\n", options),
        fs.writeFile(source, reference, options),
        fs.writeFile(
          target,
          JSON.stringify({
            fx: "workflow/v1",
            id: "chat-image-reference",
            title: "Generate one image with a reference",
            inputs: {
              reference: { type: "file", kind: "image" },
              prompt: { type: "string" },
            },
            steps: {
              generate: {
                uses: "fx/image.generate@1",
                route: entry.route,
                with: {
                  prompt: "${{ inputs.prompt }}",
                  references: ["${{ inputs.reference }}"],
                  ...(background && { background }),
                },
              },
            },
            outputs: { edited: "${{ steps.generate.outputs.image }}" },
          }),
          options
        ),
      ]);
      let confirmed: FxHostFileTransfer | undefined;
      let claim: (() => boolean) | undefined;
      const client = this.client(
        funding,
        [
          this.binding(
            entry,
            funding.provider,
            {
              key,
              signal,
              request: async (call) => {
                const transfer = confirmed;
                const references = call.request.references;
                confirmed = undefined;
                if (
                  !transfer ||
                  call.key !== transfer.callKey ||
                  call.route.id !== entry.route ||
                  call.request.prompt !== prompt ||
                  (call.request.output_format ?? "png") !== "png" ||
                  call.request.background !== (background ?? "auto") ||
                  !Array.isArray(references) ||
                  references.length !== 1 ||
                  references[0] !== call.files.get(digest)
                )
                  return;
                const data = await this.approvedReference(call, transfer);
                if (!data?.equals(reference)) return;
                claim = () => {
                  hooks.checkApproval();
                  return command.claimEditDispatch(
                    call.key,
                    digest,
                    data.length
                  );
                };
                return {
                  request,
                  references: [
                    "data:image/png;base64," + data.toString("base64"),
                  ],
                };
              },
              admitPost: async () =>
                (await stageMatches()) &&
                (await hooks.checkReference()) &&
                !signal.aborted
                  ? claim
                  : undefined,
            },
            snapshot
          ),
        ],
        { authority: command.authority, defaults: {} }
      );
      const plan = await client.workflows.prepare(target, {
        cwd: stage,
        inputs: { reference: source, prompt },
        maxUsd: STILL_IMAGE_MAX_USD,
        signal,
      });
      const planId = plan.hostPlanId;
      if (
        !plan.ok ||
        !planId ||
        plan.forecast.unpricedCalls !== 0 ||
        plan.forecast.highUsd !== STILL_IMAGE_MAX_USD
      )
        return UNAVAILABLE;
      const policy: FxCommandPolicy = {
        ...funding,
        routes: [{ entry, maxUsd: STILL_IMAGE_MAX_USD, funding }],
        defaults: {},
      };
      const stageName = path.basename(stage);
      await client.workflows
        .run(plan, {
          live: true,
          maxUsd: STILL_IMAGE_MAX_USD,
          signal,
          onAuthorize: (operation) =>
            command.authorizeEdit(
              operation,
              planId,
              policy,
              { digest, size: reference.length, prompt, stage: stageName },
              hooks,
              signal
            ),
          onAccepted: (receipt) => command.accept(receipt, hooks, signal),
          authorizeFiles: async (transfer) => {
            const [file] = transfer.files;
            if (
              transfer.capability !== capability ||
              transfer.route !== entry.route ||
              transfer.files.length !== 1 ||
              !file ||
              file.kind !== "image/png" ||
              file.digest !== digest ||
              file.size !== reference.length ||
              !(await stageMatches()) ||
              !(await hooks.checkReference()) ||
              signal.aborted ||
              !command.authorizeEditFile(
                transfer.id,
                transfer.callKey,
                digest,
                file.size
              )
            )
              return false;
            confirmed = transfer;
            return true;
          },
          onDelivery: (delivery) =>
            this.publishEdit(command, delivery, hooks, signal),
        })
        .catch(() => undefined);
      return await this.editResult(command, hooks, signal);
    } catch {
      command.settleUnpublishedEdit(hooks);
      return command.editOperation()?.dispatched ? UNCERTAIN : UNAVAILABLE;
    } finally {
      try {
        if (stage) {
          if (command.editOperation()?.stage === path.basename(stage))
            await this.removeFinishedEditStage(command);
          else await fs.rm(stage, { recursive: true, force: true });
        }
      } finally {
        lease.finish();
      }
    }
  }

  private editBinding(
    send?: (call: AdapterCall<"image.edit", undefined>) => Promise<SendOutcome>
  ): HostedRouteBinding<"image.edit"> {
    return {
      route: SUBSCRIPTION_EDIT,
      adapter: this.sdk.adapter<"image.edit", never>({
        version: 1,
        requests: ["image.edit"],
        send: send ?? (() => EDIT_REFUSED),
      }),
    };
  }

  private publishEdit(
    command: FxChatCommand,
    delivery: FxHostDelivery,
    hooks: FxCommandHooks,
    signal: AbortSignal
  ) {
    const [file] = delivery.outputs;
    if (
      command.editOperation()?.id !== delivery.id ||
      delivery.outputs.length !== 1 ||
      file?.name !== "edited" ||
      file.requestedPath !== undefined ||
      file.reference.artifact.kind !== "image/png"
    )
      throw new Error("fx_image_edit_output_invalid");
    return command.publish(delivery, hooks, signal);
  }

  async recoverEdit(
    scope: FxCommandScope,
    hooks: FxCommandHooks,
    signal: AbortSignal,
    mode: "status" | "collect" = "collect"
  ) {
    const command = new FxChatCommand(
      this.commands,
      scope,
      this.options.outputs
    );
    const legacy = command.nativeReference();
    if (legacy) return await this.nativeReferenceResult(scope, legacy);
    if (!command.editOperation()) {
      const intent = command.editIntent();
      if (intent)
        return intent.declined === 1
          ? { kind: "reference_declined" as const }
          : UNAVAILABLE;
      return;
    }
    const lease = this.begin(command);
    if (!lease) return UNCERTAIN;
    try {
      return await this.editResult(
        command,
        hooks,
        AbortSignal.any([signal, lease.abort.signal]),
        mode
      );
    } finally {
      lease.finish();
    }
  }

  private async editResult(
    command: FxChatCommand,
    hooks: FxCommandHooks,
    signal: AbortSignal,
    mode: "status" | "collect" = "collect"
  ): Promise<NativeImageReply> {
    const entry = command.editOperation();
    const policy = command.policy();
    if (!entry || !policy) return UNAVAILABLE;
    if (signal.aborted) {
      command.settleUnpublishedEdit(hooks);
      await this.removeFinishedEditStage(command);
      return entry.dispatched ? UNCERTAIN : UNAVAILABLE;
    }
    signal = AbortSignal.any([
      signal,
      AbortSignal.timeout(mode === "collect" ? 310_000 : 10_000),
    ]);
    const binding =
      policy.provider === "chatgpt-subscription"
        ? this.editBinding()
        : this.binding(
            policy.routes[0]!.entry as HostedRouteEntry,
            policy.provider
          );
    const client = this.client(policy, [binding], {
      authority: command.authority,
      defaults: {},
    });
    let session: Awaited<ReturnType<typeof client.listen>> | undefined;
    try {
      session = await client.listen({
        authorize: () => null,
        deliver: (delivery) =>
          this.publishEdit(command, delivery, hooks, signal),
      });
      const [result] = await command.recover(
        session,
        mode,
        hooks,
        signal,
        () => entry.prepared,
        entry.id
      );
      if (result?.status === "ok" && result.outputs?.length === 1) {
        const { name: _name, ...file } = result.outputs[0]!;
        await this.options.outputs.read(command.scope.sessionId, file);
        return { kind: "retained", ...file };
      }
    } catch {
      // The app's dispatch journal still governs an interrupted receipt read.
    } finally {
      await session?.close().catch(() => undefined);
      if (mode === "collect") command.settleUnpublishedEdit(hooks);
      await this.removeFinishedEditStage(command);
    }
    return entry.dispatched ? UNCERTAIN : UNAVAILABLE;
  }

  private async removeFinishedEditStage(command: FxChatCommand) {
    const operation = command.editOperation();
    if (!operation?.stage || !operation.terminal) return;
    try {
      await fs.rm(path.join(this.journalDirectory, operation.stage), {
        recursive: true,
        force: true,
      });
    } catch {
      // The saved stage can be cleaned up on a later open.
      return;
    }
    command.clearEditStage(operation.stage);
  }

  private async nativeReferenceResult(
    scope: FxCommandScope,
    record: { outputId: string; outcome: string }
  ): Promise<NativeImageReply> {
    const existing = await this.options.outputs
      .existing(scope.sessionId)
      .then((output) => this.options.outputs.find(output, record.outputId))
      .catch(() => undefined);
    if (existing) return { kind: "retained", ...existing };
    switch (record.outcome) {
      case "unavailable":
        return UNAVAILABLE;
      case "reference_declined":
        return { kind: "reference_declined" };
      case "generated_unretained":
        return UNRETAINED;
      default:
        return UNCERTAIN;
    }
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
      for (const stage of this.commands.editStages(sessionId)) {
        await fs.rm(path.join(this.journalDirectory, stage), {
          recursive: true,
          force: true,
        });
      }
      await removeAbandonedEditStages(this.journalDirectory, sessionId);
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
    funding: readonly FxFunding[],
    hooks: FxCommandHooks,
    signal: AbortSignal,
    imageCall: boolean,
    imageWorkflow: boolean,
    preferredProvider?: FxFunding["provider"]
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
      await this.options.outputs.prepare(scope.sessionId);
      if (lifetime.signal.aborted || signal.aborted) {
        lease.finish();
        return;
      }
      // Keep an attached, empty broker if the captured funding is unavailable.
      const session = await this.commandSession(
        command,
        funding,
        hooks,
        AbortSignal.any([signal, lifetime.signal]),
        imageCall,
        imageWorkflow,
        preferredProvider
      );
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
    const edit = command.editOperation();
    if (edit) {
      if (operationId !== undefined && operationId !== edit.id) return [];
      await this.recoverEdit(scope, hooks, signal, mode);
      return this.commands.activity(
        scope.sessionId,
        scope.turnId,
        scope.toolCallId,
        { authority: command.authority, id: edit.id }
      );
    }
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
      const keys = new Map<ImageGenerationProvider, string>();
      const bindings = await Promise.all(
        policy.routes.map(async ({ entry, funding = policy }) => {
          if (entry.capability === "image.edit") return this.editBinding();
          if (funding.provider === "chatgpt-subscription")
            return this.subscriptionBinding(entry as HostedRouteEntry);
          const key =
            mode === "collect" ? await this.credential(funding) : undefined;
          if (key) keys.set(funding.provider, key);
          return this.binding(
            entry as HostedRouteEntry,
            funding.provider,
            key ? { key, signal } : undefined
          );
        })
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
          (provider) => {
            const original = provider ?? policy.provider;
            return original !== "chatgpt-subscription" && keys.has(original);
          },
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
          if (signal.aborted || !host || !hooks.checkAuthoredImageTurn)
            return SUBSCRIPTION_REFUSED;
          attempted = true;
          if ((await host.imageScope()) !== funding.fundingId || signal.aborted)
            return SUBSCRIPTION_REFUSED;
          command.notePrompt("image.generate", prompt, hooks);
          const check = async () => {
            if (signal.aborted || !(await hooks.checkAuthoredImageTurn?.()))
              throw new Error("fx_subscription_image_turn_unavailable");
          };
          try {
            await check();
          } catch {
            return SUBSCRIPTION_REFUSED;
          }
          if (!command.claimSubscriptionDispatch()) return SUBSCRIPTION_REFUSED;
          const result = await host
            .generateImage(funding.fundingId, prompt, signal, check)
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
        },
      }),
    };
  }

  private async commandSession(
    command: FxChatCommand,
    funding: readonly FxFunding[],
    hooks: FxCommandHooks,
    signal: AbortSignal,
    imageCall: boolean,
    imageWorkflow: boolean,
    preferredProvider?: FxFunding["provider"]
  ) {
    const snapshot = this.options.catalogue();
    const confirmed = new Set<FxHostFileTransfer>();
    const entries: FxCommandPolicy["routes"][number][] = [];
    const defaults: Record<string, HostedRouteEntry["route"]> = {};
    const bindings: HostedRouteBinding[] = [];
    const setDefault = (
      capability: HostedCapability,
      route: HostedRouteEntry["route"],
      provider: FxFunding["provider"]
    ) => {
      if (provider === preferredProvider || defaults[capability] === undefined)
        defaults[capability] = route;
    };
    const hasSubscription = funding.some(
      (source) => source.provider === "chatgpt-subscription"
    );
    const prefersByok =
      preferredProvider !== undefined &&
      preferredProvider !== "chatgpt-subscription";
    for (const source of funding) {
      if (source.provider === "chatgpt-subscription") {
        if (!imageCall || !hooks.checkAuthoredImageTurn) continue;
        entries.push({ entry: SUBSCRIPTION_IMAGE, maxUsd: 0, funding: source });
        bindings.push(
          this.subscriptionBinding(SUBSCRIPTION_IMAGE, {
            command,
            funding: source,
            hooks,
            signal,
          })
        );
        setDefault("image.generate", SUBSCRIPTION_IMAGE.route, source.provider);
        continue;
      }
      const key = await this.credential(source);
      for (const capability of ["image.generate", "video.generate"] as const) {
        const routes = this.eligible(capability, source.provider, snapshot);
        const route =
          routes.find(
            ({ model }) =>
              model ===
              (capability === "video.generate" ? VIDEO_MODEL : IMAGE_MODEL)
          ) ?? routes[0];
        if (
          route &&
          (capability === "video.generate" ||
            !hasSubscription ||
            imageWorkflow ||
            prefersByok ||
            (imageCall && preferredProvider !== undefined))
        )
          setDefault(capability, route.entry.route, source.provider);
        for (const candidate of routes) {
          const binding = this.commandByokRoute(
            candidate,
            source,
            key,
            snapshot,
            confirmed,
            command,
            hooks,
            signal
          );
          entries.push(binding.policy);
          bindings.push(binding.binding);
        }
      }
    }
    const client = this.client({ fundingId: command.authority }, bindings, {
      authority: command.authority,
      defaults,
    });
    const first = entries[0]?.funding;
    if (!first) return await client.listen({ authorize: async () => null });
    // Making alternate providers selectable cannot increase the amount a
    // workflow may spend without the existing review.
    const workflowProvider =
      preferredProvider ??
      funding.find(({ provider }) => provider !== "chatgpt-subscription")
        ?.provider;
    const workflowLimit = Math.max(
      0,
      ...entries
        .filter(({ funding }) => funding?.provider === workflowProvider)
        .map(({ maxUsd }) => maxUsd)
    );
    return await command.listen(
      client,
      { ...first, routes: entries, defaults },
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
      "launch",
      workflowLimit
    );
  }

  private commandByokRoute(
    route: FxChatRoute,
    funding: FxByokFunding,
    key: string | undefined,
    snapshot: ModelCatalogueSnapshot,
    confirmed: Set<FxHostFileTransfer>,
    command: FxChatCommand,
    hooks: FxCommandHooks,
    signal: AbortSignal
  ) {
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
      if ("kind" in selection)
        return { outcome: "refused", reason: selection.reason };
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
      if (
        !reference ||
        !transfer ||
        transfer?.route !== entry.route ||
        request.inputs.output_format === "gif"
      )
        return;
      const data = await this.approvedReference(call, transfer);
      if (!data) return;
      return {
        request,
        references: ["data:image/png;base64," + data.toString("base64")],
      };
    };
    const binding = this.binding(
      entry,
      funding.provider,
      key
        ? {
            key,
            signal,
            request: async (call) => {
              const inputs = await request(call);
              if (inputs && "request" in inputs)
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
    return {
      binding,
      policy: {
        entry,
        funding,
        maxUsd: gif ? GIF_IMAGE_MAX_USD : route.maxUsd,
      },
    };
  }

  private async approvedReference(
    call: Parameters<FxChatProvider.Inputs>[0],
    transfer: ReferenceTransfer
  ) {
    const [file] = transfer.files;
    const dispatched = file && call.files.get(file.digest);
    if (
      !file ||
      transfer.callKey !== call.key ||
      transfer.route !== call.route.id ||
      transfer.files.length !== 1 ||
      call.files.size !== 1 ||
      dispatched?.digest !== file.digest ||
      dispatched.size !== file.size ||
      dispatched.kind !== file.kind
    )
      return;
    const data = await boundedFile(file.localPath, file.size, false);
    if (
      data.length === file.size &&
      data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
      createHash("sha256").update(data).digest("hex") === file.digest
    )
      return data;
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

  async startVideo(
    scope: SessionBinding,
    funding: Funding,
    params: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<Reply> {
    const operation = this.videoOperation(scope, params.callId);
    if (!operation || signal.aborted) return UNAVAILABLE;
    return this.exclusive(operation, async () => {
      const before = await this.read(operation);
      if (before) return this.resume(scope, operation, before, signal);
      const snapshot = this.options.catalogue();
      const selection = this.select(
        funding.provider,
        "video.generate",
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
      const retained: Journal = {
        ...funding,
        route: route.entry,
        mediaType: "video/mp4",
      };
      const binding = this.binding(
        route.entry,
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
          maxUsd: route.maxUsd,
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

  async recoverVideo(
    scope: SessionBinding,
    callId: unknown,
    signal: AbortSignal
  ): Promise<Reply> {
    const operation = this.videoOperation(scope, callId);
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
      result.capability !== "video.generate"
    )
      return UNCERTAIN;
    try {
      signal.throwIfAborted();
      const location = await this.client(retained).calls.resolveFile(
        operation.requestId,
        result.outputs.video,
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
      admitPost?: () => Promise<(() => boolean) | undefined>;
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
          const claim = await live.admitPost?.();
          if (live.admitPost && !claim) return null;
          let pending: Promise<Response | null> | undefined;
          const allowed = await this.keys.admit(provider, rawKey, () => {
            if (signal.aborted) return false;
            if (method === "POST" && body) {
              const send = network.prepare(url, outbound);
              if (send && (!claim || claim())) pending = send(body, signal);
            } else if (method === "GET" && provider === "openrouter")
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
    bindings?: readonly HostedRouteBinding<FxMediaCapability>[],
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
    const routes: FxChatRoute[] = candidates.flatMap(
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
    if (routes.some(({ model }) => model === VIDEO_MODEL)) return routes;

    const model = snapshot.visual?.video[VIDEO_MODEL];
    const binding = VisualModels.video(snapshot, VIDEO_MODEL, provider);
    const rate = model?.bindings[provider]?.videoUsdPerSecond;
    const min = model?.options?.min_duration;
    const max = model?.options?.max_duration;
    const { duration, resolution } = catalog.video.request_defaults;
    if (
      !model ||
      !binding ||
      binding.binding_id !== model.id ||
      !rate ||
      min === undefined ||
      max === undefined ||
      duration < min ||
      duration > max ||
      (resolution !== "720p" && resolution !== "1080p")
    )
      return routes;
    const tiers = (["720p", "1080p"] as const).flatMap((tier) => {
      const amounts = [rate[tier]?.audio, rate[tier]?.silent].filter(
        (amount): amount is number => amount !== undefined
      );
      if (
        !amounts.length ||
        amounts.some((amount) => Number(amount.toFixed(6)) !== amount)
      )
        return [];
      return [
        [
          tier,
          { low_usd: Math.min(...amounts), high_usd: Math.max(...amounts) },
        ] as const,
      ];
    });
    if (tiers.length !== 2) return routes;
    const low = Math.min(...tiers.map(([, tier]) => tier.low_usd));
    const high = Math.max(...tiers.map(([, tier]) => tier.high_usd));
    routes.push({
      entry: {
        capability,
        route: `${binding.binding_id}@${provider}`,
        model_id: model.id,
        features: ["text_to_video"],
        price: {
          low_usd: low,
          high_usd: high,
          unit: "second",
          max_units: max,
          by: "resolution",
          tiers: Object.fromEntries(tiers),
        },
      },
      model: model.id,
      label: model.label,
      maxUsd: Number((max * high).toFixed(6)),
      formats: ["mp4"],
      video: { min, max, duration, resolution },
    });
    return routes;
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
      : [
          routes.find(
            (route) =>
              route.model ===
              (capability === "image.generate" ? IMAGE_MODEL : VIDEO_MODEL)
          ) ?? routes[0],
        ].filter((route) => route !== undefined);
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
        seconds > route.video.max
      )
        return failure(
          `${route.label} supports durations from ${route.video.min} to ${route.video.max} seconds.`
        );
      if (route.model === VEO && seconds % 2 !== 0)
        return failure(`${route.label} requires an even number of seconds.`);
      if (size !== "720p" && size !== "1080p")
        return failure(
          `${route.label} supports 720p or 1080p in Desktop chat.`
        );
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

  private videoOperation(
    scope: SessionBinding,
    callId: unknown
  ): Operation | undefined {
    if (
      !this.validScope(scope) ||
      typeof callId !== "string" ||
      !ID.test(callId)
    )
      return;
    return {
      requestId: createHash("sha256")
        .update(
          JSON.stringify([
            "desktop-fx-chat-v1",
            scope.sessionId,
            scope.binding,
            callId,
            "video.generate",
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
      return this.parseVideoJournal(String(claimed.details));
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
      return this.parseVideoJournal(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
  }

  private parseVideoJournal(details: string): Journal {
    const entry = JSON.parse(details) as Journal;
    if (
      (entry.provider !== "vercel" && entry.provider !== "openrouter") ||
      !HASH.test(entry.fundingId) ||
      entry.route?.capability !== "video.generate" ||
      typeof entry.route.route !== "string" ||
      !entry.route.route.endsWith(`@${entry.provider}`) ||
      entry.mediaType !== "video/mp4"
    )
      throw new Error("fx_chat_journal_invalid");
    return entry;
  }
}

function failure(reason: string) {
  return { kind: "failed" as const, reason };
}

function sessionDigest(sessionId: string) {
  return createHash("sha256").update(sessionId).digest("hex");
}

async function removeAbandonedEditStages(
  directory: string,
  sessionId?: string,
  retained: readonly string[] = []
) {
  const entries = await fs.opendir(directory);
  for await (const entry of entries) {
    const match = EDIT_STAGE.exec(entry.name);
    if (
      !entry.isDirectory() ||
      !match ||
      retained.includes(entry.name) ||
      (sessionId && match[2] !== sessionDigest(sessionId))
    )
      continue;
    const pid = Number(match[1]);
    if (pid > 0x7fffffff || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
      continue;
    } catch (error) {
      // EPERM may be a live owner. Remove only a stage whose process is gone.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
    }
    const stage = path.join(directory, entry.name);
    const stat = await fs.lstat(stage).catch(() => undefined);
    if (
      stat?.isDirectory() &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o077) === 0
    )
      await fs.rm(stage, { recursive: true, force: true });
  }
}
