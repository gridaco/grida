import { bundledModelCatalogue } from "@grida/ai/catalogue";
import { expect, it } from "vitest";
import { NativeImageGeneration } from "./native-image-generation";

it("preserves the exact binding of a captured BYOK media route", () => {
  const route = NativeImageGeneration.forByok(
    "openrouter",
    bundledModelCatalogue(),
    {
      sessionId: "chat",
      fundingId: "captured-funding",
    }
  );
  expect(route).toMatchObject({
    binding: "f229d164f54e4996f50353b9a365a6f066664ebe912e05954ac09050165e18b8",
    supportsReference: true,
  });
});
