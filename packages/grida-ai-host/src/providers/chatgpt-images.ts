// GRIDA-SEC-008 — fixed single-image request and bounded, inline result.
import { createHash } from "node:crypto";

const MAX_PROMPT_BYTES = 32 * 1024;
const MAX_PNG_BYTES = 16 * 1024 * 1024;
const MAX_BASE64_BYTES = Math.ceil(MAX_PNG_BYTES / 3) * 4;
const MAX_RESPONSE_BYTES = MAX_BASE64_BYTES + 64 * 1024;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");
const MAX_PNG_DIMENSION = 4096;

export type ChatGptImageResult =
  | { status: "unavailable" }
  | { status: "uncertain" }
  | { status: "complete"; bytes: Uint8Array };

export namespace ChatGptImages {
  /** Refresh preserves the binding, while a new sign-in changes it. */
  export function scope(connectionScope: string, originator: string): string {
    return createHash("sha256")
      .update(
        JSON.stringify(["grida-chatgpt-images-v1", connectionScope, originator])
      )
      .digest("hex");
  }

  export function request(prompt: string): Buffer | null {
    if (
      typeof prompt !== "string" ||
      !prompt.trim() ||
      Buffer.byteLength(prompt) > MAX_PROMPT_BYTES
    )
      return null;
    return Buffer.from(
      JSON.stringify({
        model: "gpt-image-2",
        prompt,
        n: 1,
        quality: "auto",
        size: "auto",
        background: "opaque",
      })
    );
  }

  export async function read(
    response: Response,
    signal: AbortSignal
  ): Promise<Buffer | null> {
    const reader = response.body?.getReader();
    if (!reader) return null;
    const abort = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (
        signal.aborted ||
        !response.ok ||
        response.redirected ||
        !/^application\/json(?:\s*;|$)/i.test(
          response.headers.get("content-type") ?? ""
        ) ||
        Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES
      )
        return null;
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const next = await reader.read();
        if (signal.aborted) return null;
        if (next.done) break;
        total += next.value.byteLength;
        if (total > MAX_RESPONSE_BYTES) return null;
        chunks.push(next.value);
      }
      const payload: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.concat(chunks, total)
        )
      );
      const data = (payload as { data?: unknown } | null)?.data;
      if (!Array.isArray(data) || data.length !== 1) return null;
      const encoded: unknown = data[0]?.b64_json;
      if (typeof encoded !== "string" || encoded.length > MAX_BASE64_BYTES)
        return null;
      const bytes = Buffer.from(encoded, "base64");
      if (
        bytes.length < 45 ||
        bytes.length > MAX_PNG_BYTES ||
        !bytes.subarray(0, PNG_HEADER.length).equals(PNG_HEADER) ||
        !bytes.subarray(-PNG_END.length).equals(PNG_END) ||
        bytes.toString("base64") !== encoded
      )
        return null;
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      return width > 0 &&
        width <= MAX_PNG_DIMENSION &&
        height > 0 &&
        height <= MAX_PNG_DIMENSION
        ? bytes
        : null;
    } finally {
      signal.removeEventListener("abort", abort);
      abort();
      reader.releaseLock();
    }
  }
}
