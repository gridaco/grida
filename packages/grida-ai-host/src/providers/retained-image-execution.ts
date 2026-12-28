import type { ImageClient } from "@grida/ai";

export type RetainedImageRequest = Readonly<{
  operationId: string;
  modelId: string;
  /** Null requests receipt recovery only. It never authorizes a new call. */
  bindingId: string | null;
  provider: "openrouter";
  prompt: string;
  size?: string;
  quality?: string;
  background?: ImageClient.Background;
  credential: Readonly<{ nonce: string; proof: string }>;
  signal: AbortSignal;
}>;

export type RetainedImageResult =
  | { kind: "complete"; image: ImageClient.Result["images"][number] }
  | { kind: "unsupported" }
  | {
      kind: "refused";
      code: "provider_unavailable" | "invalid_input";
    }
  | { kind: "uncertain" };

export type RetainedImageExecution = Readonly<{
  generate: (request: RetainedImageRequest) => Promise<RetainedImageResult>;
  allowsFallback: (
    operationId: string,
    signal: AbortSignal
  ) => Promise<boolean>;
}>;

export namespace RetainedImageOperation {
  /** Set only by a trusted host submitting a stable image operation. */
  export const header = "x-grida-image-operation-id";
  export const maxPromptBytes = 8 * 1024;
  export const maxImageBytes = 64 * 1024 * 1024;

  export function isId(value: unknown): value is string {
    return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
  }
}
