// GRIDA-SEC-004 / GRIDA-SEC-014 — captured image route metadata and scoped reference inputs.
import { createHash } from "node:crypto";
import { catalog, VisualModels } from "@grida/ai/catalogue";
import type { ModelCatalogueSnapshot } from "@grida/ai/model-catalogue";
import type { WorkspaceReviewReceipt } from "./native-workspace-review";

export type ImageGenerationProvider = "openrouter" | "vercel";
type CapturedAuthority = Readonly<{
  sessionId: string;
  fundingId: string;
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
  libraryReference?: boolean;
  reviewAttachment?: ImageReferenceReview;
  reviewWorkspace?: ImageReferenceReview;
  checkReference?: () => Promise<boolean>;
  checkUserAuthorizedReference?: () => Promise<boolean>;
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

const MAX_REFERENCE_BYTES = 256 * 1024;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
/** Identity of the image route captured when accepting a native turn. */
export namespace NativeImageGeneration {
  export const capability = "co.grida/media/generate-image";
  export const referenceCapability = "co.grida/media/image-reference";
  export const attachmentCapability = "co.grida/media/attachment-reference";
  export const workspaceReferenceCapability =
    "co.grida/media/workspace-reference";

  export function forByok(
    provider: ImageGenerationProvider,
    snapshot: ModelCatalogueSnapshot,
    { sessionId, fundingId }: CapturedAuthority
  ) {
    const model = catalog.image.desktop_chat_default_id;
    const route = VisualModels.image(snapshot, model, provider);
    if (!route) return undefined;
    const reference = VisualModels.image(snapshot, model, provider, true);
    // A reference may only reuse the exact paid route captured at admission.
    const supportsReference = reference?.binding_id === route.binding_id;
    return {
      binding: createHash("sha256")
        .update(
          JSON.stringify([
            "desktop-image-generation-v2",
            provider,
            model,
            route.binding_id,
            route.native_background === true,
            supportsReference,
            sessionId,
            fundingId,
          ])
        )
        .digest("hex"),
      supportsReference,
    };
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
