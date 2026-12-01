"use server";

import { streamText, Output, type DeepPartial } from "ai";
import { createStreamableValue } from "@ai-sdk/rsc";
import type { z } from "zod/v3";
import { GENzJSONForm } from "@/grida-forms/schema/zod";
import { service_role } from "@/lib/supabase/server";
import { model } from "@/lib/ai/server";

export async function generate(
  /**
   * Verified org id; threaded from the workspace shell. Optional only
   * so the dev-mode playground compiles without a workspace context.
   */
  organizationId: number | undefined,
  input: string,
  gist?: string
) {
  const stream = createStreamableValue<
    DeepPartial<z.infer<typeof GENzJSONForm>>,
    string
  >({});
  const errorMessage = "Could not generate a form.";

  void (async () => {
    let failed = false;
    let final: z.infer<typeof GENzJSONForm>;
    try {
      const result = streamText({
        model: model("mini"),
        providerOptions: {
          grida: { organizationId, feature: "playground/forms/generate" },
        },
        prompt: input,
        output: Output.object({ schema: GENzJSONForm }),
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
      final = await result.output;
    } catch {
      stream.error(errorMessage);
      return;
    }

    stream.done(final);

    if (gist) {
      const { error, data } = await service_role.forms
        .from("gist")
        .update({
          slug: gist,
          data: {
            "form.json": JSON.stringify(final, null, 2),
          },
        })
        .eq("slug", gist)
        .select()
        .single();

      console.log("saved to gist", data?.id, error);
    }
  })();

  return { output: stream.value };
}
