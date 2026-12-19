// GRIDA-SEC-004 — exact native edit input and pre-dispatch witness.
import { createHash } from "node:crypto";
import type { FxCommandScope } from "./fx-chat-command";
import {
  isBoundedPng,
  isWorkspaceReferencePath,
} from "./native-image-generation";

const ID = /^[A-Za-z0-9_.:@/-]{1,256}$/;
const HASH = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

type ReferenceIdentity = {
  kind: "attachment" | "library" | "workspace";
  id: string;
  sha256: string;
  path?: string;
  originalPng?: false;
};

type EditSelection = {
  prompt: string;
  model?: string;
  background?: "auto" | "opaque" | "transparent";
};

export type EditImageRequest = Readonly<
  EditSelection & {
    scope: FxCommandScope;
    reference: Readonly<ReferenceIdentity & { png: string }>;
  }
>;

type EditWitness = Readonly<
  EditSelection & {
    scope: FxCommandScope;
    proof: string;
    reference: Readonly<ReferenceIdentity>;
  }
>;

export const NativeImageEditRequest = {
  capability: "co.grida/media/edit-image",
  referenceWorkflowCapability: "co.grida/media/reference-workflow",
  recoveryCapability: "co.grida/media/recover-image-edit",
  start: "_co.grida/media/edit-image",
  check: "_co.grida/media/check-image-edit",
  recover: "_co.grida/media/recover-image-edit",

  recovery(value: unknown): FxCommandScope | undefined {
    const input = record(value);
    if (input && Object.keys(input).length === 5) return scope(input);
  },

  parse(
    value: unknown
  ): { request: EditImageRequest; witness: EditWitness } | undefined {
    const input = record(value);
    if (!input) return;
    const captured = scope(input);
    const { proof, prompt, model, background } = input;
    const reference = record(input.reference);
    if (
      !captured ||
      Object.keys(input).length !==
        8 + Number(model !== undefined) + Number(background !== undefined) ||
      typeof proof !== "string" ||
      !UUID.test(proof) ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      Buffer.byteLength(prompt) > 8 * 1024 ||
      (model !== undefined &&
        (typeof model !== "string" ||
          !model.trim() ||
          Buffer.byteLength(model) > 256 ||
          /\p{Cc}/u.test(model))) ||
      (background !== undefined &&
        background !== "auto" &&
        background !== "opaque" &&
        background !== "transparent") ||
      !reference
    )
      return;
    const { kind, id, sha256, png, path, originalPng } = reference;
    if (
      (kind !== "attachment" && kind !== "library" && kind !== "workspace") ||
      typeof id !== "string" ||
      !ID.test(id) ||
      (kind === "attachment" && !id.startsWith("input/")) ||
      (kind === "library" && !UUID.test(id)) ||
      typeof sha256 !== "string" ||
      !HASH.test(sha256) ||
      Object.keys(reference).length !==
        (kind === "workspace" ? 5 : 4) + Number(originalPng !== undefined) ||
      (kind === "workspace"
        ? !isWorkspaceReferencePath(path)
        : path !== undefined) ||
      (originalPng !== undefined &&
        (kind !== "library" || originalPng !== false)) ||
      !isBoundedPng(png) ||
      createHash("sha256").update(Buffer.from(png, "base64")).digest("hex") !==
        sha256
    )
      return;
    const selection: EditSelection & { scope: FxCommandScope } = {
      scope: captured,
      prompt,
      model,
      background,
    };
    const identity: ReferenceIdentity = {
      kind,
      id,
      sha256,
      ...(typeof path === "string" && { path }),
      ...(originalPng === false && { originalPng: false as const }),
    };
    return {
      request: { ...selection, reference: { ...identity, png } },
      witness: { ...selection, proof, reference: identity },
    };
  },
};

function scope(input: Record<string, unknown>): FxCommandScope | undefined {
  const { sessionId, turnId, callId, toolCallId, imageBinding } = input;
  if (
    typeof sessionId !== "string" ||
    !ID.test(sessionId) ||
    typeof turnId !== "string" ||
    !ID.test(turnId) ||
    typeof callId !== "string" ||
    !ID.test(callId) ||
    typeof toolCallId !== "string" ||
    !ID.test(toolCallId) ||
    typeof imageBinding !== "string" ||
    !HASH.test(imageBinding)
  )
    return;
  return { sessionId, turnId, callId, toolCallId, imageBinding };
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}
