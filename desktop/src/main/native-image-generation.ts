// GRIDA-SEC-004 / GRIDA-SEC-014 — bounded media requests from a supervised agent.
import { createHash } from "node:crypto";
import type { ImageGenerateRequest } from "@grida/ai-host";
import {
  ChatImageOutput,
  RetainedImageOperation,
} from "@grida/ai-host/media-transport";
import {
  bundledModelCatalogue,
  catalog,
  VisualModels,
} from "@grida/ai/catalogue";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import type { WorkspaceReviewReceipt } from "./native-workspace-review";
import type { NativeChatOutputs } from "./native-chat-outputs";

export type ImageGenerationProvider = "openrouter" | "vercel";
type Request = (init: RequestInit) => Promise<Response>;
type CredentialProof = { nonce: string; proof: string };
type CapturedAuthority = Readonly<{
  sessionId: string;
  fundingId: string;
  prove: () => Promise<CredentialProof | undefined>;
}>;
type LocalReference =
  | { kind: "attachment" }
  | { kind: "workspace"; path: string };
export type ImageReferenceReview = (input: {
  model: string;
  provider: ImageGenerationProvider | "chatgpt-subscription";
  signal: AbortSignal;
  source: LocalReference;
}) => Promise<WorkspaceReviewReceipt>;
export type GenerationAuthority = {
  chatOutputs?: NativeChatOutputs;
  libraryReference?: boolean;
  placement?: boolean;
  reviewAttachment?: ImageReferenceReview;
  reviewWorkspace?: ImageReferenceReview;
  signal?: AbortSignal;
  checkReference?: () => Promise<boolean>;
};
export type NativeImageReply =
  | {
      kind: "retained";
      id: string;
      mediaType: string;
      bytes: number;
      sha256?: string;
      path?: string;
    }
  | {
      kind:
        | "unavailable"
        | "generated_unretained"
        | "reference_declined"
        | "uncertain";
    };

const ID = /^[A-Za-z0-9_.:@/-]{1,256}$/;
const MEDIA_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RECEIPT_TYPE = "application/vnd.grida.retained-image+json";
const MAX_RESPONSE_BYTES = 16 * 1024;
const MAX_IMAGE_BYTES = RetainedImageOperation.maxImageBytes;
const MAX_PROMPT_BYTES = 8 * 1024;
const MAX_REFERENCE_BYTES = 256 * 1024;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const MAX_CALLS = 1024;
const DEADLINE_MS = 120_000;
// This model is part of the v1 binding retained by accepted Desktop input.
const LEGACY_INFERENCE_IMAGE_MODEL = "openai/gpt-image-2.5-flare";

const mediaNames = {
  "image/png": "image-1.png",
  "image/jpeg": "image-1.jpg",
  "image/webp": "image-1.webp",
  "image/gif": "image-1.gif",
} as const;

/** One captured media route and one outstanding generation per native worker. */
export class NativeImageGeneration {
  static readonly capability = "co.grida/media/generate-image";
  static readonly method = `_${this.capability}`;
  static readonly referenceCapability = "co.grida/media/image-reference";
  static readonly attachmentCapability = "co.grida/media/attachment-reference";
  static readonly workspaceReferenceCapability =
    "co.grida/media/workspace-reference";
  readonly binding: string;
  private readonly calls = new Set<string>();
  private readonly lifetime = new AbortController();
  private active?: { id: number | string; abort: AbortController };

  private constructor(
    readonly endpoint: string | undefined,
    private readonly provider: ImageGenerationProvider,
    private readonly model: string,
    private readonly mediaBinding: string,
    private readonly supportsBackground: boolean,
    readonly supportsReference: boolean,
    private readonly request: Request,
    private readonly authority?: CapturedAuthority
  ) {
    this.binding = createHash("sha256")
      .update(
        JSON.stringify([
          authority
            ? "desktop-image-generation-v2"
            : "desktop-image-generation-v1",
          provider,
          model,
          mediaBinding,
          supportsBackground,
          ...(authority
            ? [supportsReference, authority.sessionId, authority.fundingId]
            : []),
        ])
      )
      .digest("hex");
  }

  static forByok(
    provider: ImageGenerationProvider,
    endpoint: string | undefined,
    request: Request,
    snapshot: ModelCatalogueSnapshot = bundledModelCatalogue(),
    authority?: CapturedAuthority
  ) {
    const model = authority
      ? catalog.image.desktop_chat_default_id
      : LEGACY_INFERENCE_IMAGE_MODEL;
    const route = VisualModels.image(snapshot, model, provider);
    if (!route) return undefined;
    const reference = VisualModels.image(snapshot, model, provider, true);
    return new NativeImageGeneration(
      endpoint,
      provider,
      model,
      route.binding_id,
      route.native_background === true,
      // A reference may only reuse the exact paid route captured at admission.
      reference?.binding_id === route.binding_id,
      request,
      authority
    );
  }

  supportsReferenceModel(
    model: string | undefined,
    provider: ImageGenerationProvider
  ) {
    return (
      this.supportsReference &&
      this.provider === provider &&
      (model === undefined ||
        model === this.provider ||
        model === this.model ||
        model === `${this.model}@${this.provider}` ||
        model === `${this.mediaBinding}@${this.provider}`)
    );
  }

  outputId(sessionId: string, callId: string) {
    return createHash("sha256")
      .update(JSON.stringify([this.binding, sessionId, callId]))
      .digest("hex")
      .slice(0, 32);
  }

  close(): void {
    this.lifetime.abort();
  }

  get unused(): boolean {
    return this.calls.size === 0;
  }

  cancel(id: unknown): void {
    const active = this.active;
    if (active && active.id === id) active.abort.abort();
  }

  async generate(
    id: number | string,
    value: unknown,
    authority: GenerationAuthority = {}
  ): Promise<NativeImageReply> {
    const params = record(value);
    if (!params) return { kind: "unavailable" };
    const {
      sessionId,
      callId,
      prompt,
      chatOutput,
      background,
      referencePng,
      referenceOrigin,
      referencePath,
    } = params;
    let source: LocalReference | undefined;
    if (referenceOrigin === "attachment" && referencePath === undefined)
      source = { kind: "attachment" };
    else if (
      referenceOrigin === "workspace" &&
      isWorkspaceReferencePath(referencePath)
    )
      source = { kind: "workspace", path: referencePath };
    const review =
      source?.kind === "attachment"
        ? authority.reviewAttachment
        : authority.reviewWorkspace;
    const chatOutputs = chatOutput === true ? authority.chatOutputs : undefined;
    const placement = !chatOutputs && authority.placement === true;
    const legacyProof = this.authority
      ? undefined
      : credentialProof(params.credential);
    if (
      this.lifetime.signal.aborted ||
      this.active ||
      this.calls.size >= MAX_CALLS ||
      (chatOutput !== undefined && (chatOutput !== true || !chatOutputs)) ||
      (this.authority
        ? sessionId !== this.authority.sessionId
        : !legacyProof) ||
      Object.keys(params).length !==
        (this.authority ? 3 : 4) +
          Number(chatOutput !== undefined) +
          Number(background !== undefined) +
          Number(referencePng !== undefined) +
          Number(referenceOrigin !== undefined) +
          Number(referencePath !== undefined) ||
      typeof sessionId !== "string" ||
      !ID.test(sessionId) ||
      typeof callId !== "string" ||
      !ID.test(callId) ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      Buffer.byteLength(prompt) > MAX_PROMPT_BYTES ||
      ((referenceOrigin !== undefined || referencePath !== undefined) &&
        (!source || !review || referencePng === undefined)) ||
      (referencePng !== undefined &&
        ((!source && !authority.libraryReference) ||
          !this.supportsReference ||
          !isBoundedPng(referencePng))) ||
      (background !== undefined &&
        background !== "auto" &&
        !(
          this.supportsBackground &&
          (background === "opaque" || background === "transparent")
        ))
    )
      return { kind: "unavailable" };
    const identity = JSON.stringify([sessionId, callId]);
    if (this.calls.has(identity)) return { kind: "uncertain" };

    const abort = new AbortController();
    this.active = { id, abort };
    this.calls.add(identity);
    const requestSignal = AbortSignal.any([
      this.lifetime.signal,
      abort.signal,
      AbortSignal.timeout(DEADLINE_MS),
      ...(authority.signal ? [authority.signal] : []),
    ]);
    let approval:
      | Extract<WorkspaceReviewReceipt, { kind: "approved" }>
      | undefined;
    let dispatched = false;
    try {
      requestSignal.throwIfAborted();
      const operationId = this.outputId(sessionId, callId);
      const preparedOutput = chatOutputs
        ? await chatOutputs.prepare(sessionId)
        : undefined;
      if (preparedOutput && chatOutputs) {
        const existing = await chatOutputs.find(preparedOutput, operationId);
        requestSignal.throwIfAborted();
        if (existing) return { kind: "retained", ...existing };
        await chatOutputs.checkCapacity(preparedOutput);
        requestSignal.throwIfAborted();
      }
      if (source && review) {
        const reviewed = await review({
          model: this.model,
          provider: this.provider,
          signal: requestSignal,
          source,
        });
        if (reviewed.kind === "approved") approval = reviewed;
        requestSignal.throwIfAborted();
        if (reviewed.kind === "declined") return { kind: "reference_declined" };
        if (reviewed.kind !== "approved") return { kind: "unavailable" };
        reviewed.check();
      }
      const signal = approval
        ? AbortSignal.any([requestSignal, approval.signal])
        : requestSignal;
      const credential = this.authority
        ? await this.authority.prove()
        : legacyProof;
      if (!credential) return { kind: "unavailable" };
      const body: ImageGenerateRequest & {
        binding_id: string;
        credential: CredentialProof;
        reference_png?: string;
        receipt_sha256?: true;
      } = {
        model_id: this.model,
        binding_id: this.mediaBinding,
        provider: this.provider,
        prompt,
        n: 1,
        credential,
        ...(background && { background }),
        ...(typeof referencePng === "string" && {
          reference_png: referencePng,
        }),
        ...(placement && { receipt_sha256: true }),
      };
      if (authority.checkReference && !(await authority.checkReference()))
        return { kind: "unavailable" };
      approval?.check();
      signal.throwIfAborted();
      dispatched = true;
      const response = await this.request({
        method: "POST",
        headers: {
          accept: chatOutputs ? ChatImageOutput.accept : RECEIPT_TYPE,
          "content-type": "application/json",
          [RetainedImageOperation.header]: operationId,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
      signal.throwIfAborted();
      if (response.status !== 200) {
        await response.body?.cancel();
        return { kind: response.status === 400 ? "unavailable" : "uncertain" };
      }
      if (preparedOutput && chatOutputs) {
        const contentType = response.headers.get("content-type");
        const length = response.headers.get("content-length");
        if (
          response.headers.get(ChatImageOutput.modelHeader) !== this.model ||
          response.headers.get(ChatImageOutput.providerHeader) !==
            this.provider ||
          response.headers.get(RetainedImageOperation.header) !== operationId ||
          !contentType ||
          !Object.hasOwn(mediaNames, contentType) ||
          !length ||
          !/^[1-9][0-9]{0,7}$/.test(length) ||
          Number(length) > MAX_IMAGE_BYTES
        ) {
          await response.body?.cancel();
          return { kind: "uncertain" };
        }
        const bytes = await readImageBytes(response, Number(length), signal);
        if (!bytes) return { kind: "uncertain" };
        try {
          return {
            kind: "retained",
            ...(await chatOutputs.publish(
              preparedOutput,
              operationId,
              contentType,
              bytes,
              signal
            )),
          };
        } catch {
          return { kind: "generated_unretained" };
        }
      }
      const result = await readReceipt(response);
      signal.throwIfAborted();
      if (
        result?.model_id !== this.model ||
        result.provider_id !== this.provider
      )
        return { kind: "uncertain" };
      if (result.stored_media === null && Object.keys(result).length === 3)
        return { kind: "generated_unretained" };
      if (Object.keys(result).length !== (placement ? 4 : 3))
        return { kind: "uncertain" };
      const item = retained(result.stored_media);
      if (
        !item ||
        (placement &&
          (typeof result.sha256 !== "string" ||
            !/^[a-f0-9]{64}$/.test(result.sha256)))
      )
        return { kind: "uncertain" };
      return {
        ...item,
        ...(placement &&
          typeof result.sha256 === "string" && { sha256: result.sha256 }),
      };
    } catch {
      return { kind: dispatched ? "uncertain" : "unavailable" };
    } finally {
      approval?.close();
      this.active = undefined;
    }
  }
}

export function isWorkspaceReferencePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Buffer.byteLength(value) <= 1024 &&
    !/[\\\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(value) &&
    value.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

export function isBoundedPng(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > Math.ceil(MAX_REFERENCE_BYTES / 3) * 4
  )
    return false;
  const bytes = Buffer.from(value, "base64");
  return (
    bytes.length >= 45 &&
    bytes.length <= MAX_REFERENCE_BYTES &&
    bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) &&
    bytes.toString("base64") === value
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function credentialProof(value: unknown): CredentialProof | undefined {
  const witness = record(value);
  if (
    !witness ||
    Object.keys(witness).length !== 2 ||
    typeof witness.nonce !== "string" ||
    !/^[a-f0-9]{32}$/.test(witness.nonce) ||
    typeof witness.proof !== "string" ||
    !/^[a-f0-9]{64}$/.test(witness.proof)
  )
    return undefined;
  return { nonce: witness.nonce, proof: witness.proof };
}

async function readReceipt(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const json = new TextDecoder("utf-8", { fatal: true }).decode(
    Buffer.concat(chunks, bytes)
  );
  return record(JSON.parse(json));
}

async function readImageBytes(
  response: Response,
  length: number,
  signal: AbortSignal
): Promise<Uint8Array | undefined> {
  signal.throwIfAborted();
  const reader = response.body?.getReader();
  if (!reader) return;
  const bytes = new Uint8Array(length);
  const cancel = () => void reader.cancel(signal.reason).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let offset = 0;
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      if (offset + chunk.value.byteLength > length) {
        await reader.cancel();
        return;
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
    signal.throwIfAborted();
    if (offset === length) return bytes;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function retained(
  value: unknown
): Extract<NativeImageReply, { kind: "retained" }> | undefined {
  const item = record(value);
  if (!item) return undefined;
  const { id, file_name, media_type, byte_size, created_at } = item;
  if (
    Object.keys(item).length !== 5 ||
    typeof id !== "string" ||
    !MEDIA_ID.test(id) ||
    typeof media_type !== "string" ||
    !Object.hasOwn(mediaNames, media_type) ||
    file_name !== mediaNames[media_type as keyof typeof mediaNames] ||
    typeof byte_size !== "number" ||
    !Number.isSafeInteger(byte_size) ||
    byte_size < 1 ||
    byte_size > MAX_IMAGE_BYTES ||
    typeof created_at !== "number" ||
    !Number.isSafeInteger(created_at) ||
    created_at < 0
  )
    return undefined;
  return { kind: "retained", id, mediaType: media_type, bytes: byte_size };
}
