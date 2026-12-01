"use server";

import {
  streamText,
  Output,
  type DeepPartial,
  type UserModelMessage,
  type UserContent,
  type TextPart,
  type FilePart,
} from "ai";
import { createStreamableValue } from "@ai-sdk/rsc";
import { request_schema, type StreamingResponse } from "./schema";
import {
  grida,
  model as tieredModel,
  gridaProviderOptions,
} from "@/lib/ai/server";
import assert from "assert";

export type UserAttachment = {
  type: "file" | "image";
  filename?: string;
  mimeType: string;
  url: string;
};

export async function generate({
  organizationId,
  system,
  user,
  prompt,
  modelId,
  maxOutputTokens = undefined,
  temperature = undefined,
  topP = undefined,
}: {
  /**
   * Verified organizationId — billed for this call. Caller is
   * responsible for threading from a verified context (workspace
   * shell / route param). See GRIDA-SEC-003.
   *
   * Optional only to make the dev-tool harness compile without a
   * workspace; when omitted the billed-path seam middleware throws
   * `MissingOrgIdError` at the first AI call. See GRIDA-SEC-003.
   */
  organizationId?: number;
  system?: string;
  prompt?: string;
  user?: {
    text: string;
    attachments?: UserAttachment[];
  };
  modelId?: string;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
}) {
  // Dev tool: allow user-selected model override via the model selector UI;
  // fall back to the "mini" tier default.
  const model = modelId ? grida(modelId) : tieredModel("mini");
  const model_config = {
    maxOutputTokens: maxOutputTokens,
    temperature: temperature,
    topP: topP,
  };

  assert(prompt || user, "Prompt or user is required");

  let message: UserModelMessage | null = null;
  if (user) {
    const content: UserContent = [
      {
        type: "text",
        text: user.text,
      } satisfies TextPart,
    ];

    if (user.attachments) {
      const attachments = user.attachments.map(
        (file): FilePart => ({
          type: "file",
          data: file.url,
          filename: file.type === "file" ? file.filename : undefined,
          mediaType: file.mimeType,
        })
      );
      content.push(...attachments);
    }

    message = {
      role: "user",
      content: content,
    };
  }

  const stream = createStreamableValue<DeepPartial<StreamingResponse>, string>(
    {}
  );
  const errorMessage = "Could not generate a canvas.";
  void (async () => {
    let failed = false;
    const result = streamText({
      model,
      // `organizationId` is optional only for the dev-tool harness (see the
      // param doc); the real /canvas path always threads a verified id. When
      // present, build the payload type-safely; when the harness omits it,
      // preserve the documented behavior — the seam throws MissingOrgIdError.
      providerOptions:
        organizationId === undefined
          ? { grida: { feature: "canvas/generate" } }
          : gridaProviderOptions({
              organizationId,
              feature: "canvas/generate",
            }),
      ...model_config,
      instructions: system,
      ...(message
        ? { messages: [message] }
        : { prompt: prompt ?? "Generate content" }),
      output: Output.object({ schema: request_schema }),
      onError: () => {
        failed = true;
      },
    });

    for await (const partialObject of result.partialOutputStream) {
      stream.update(partialObject);
    }

    if (failed) {
      stream.error(errorMessage);
      return;
    }
    stream.done(await result.output);
  })().catch(() => {
    stream.error(errorMessage);
  });

  return { output: stream.value };
}
