import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  bundledModelCatalogue,
  catalog,
  ChatModels,
} from "@grida/ai/catalogue";
import { CHATGPT_SUBSCRIPTION_RETIRED_MODEL_IDS } from "@grida/ai-host";
import { NativeChatProfiles } from "./native-chat-profiles";

const seed = bundledModelCatalogue();
const selectors = Object.keys(seed.agents["openai-codex"] ?? {});
const offered = ChatModels.list(seed, { provider: "chatgpt", selectors });

describe("NativeChatProfiles image eligibility", () => {
  it("keeps the gateway adapter on its supported image route", () => {
    expect(NativeChatProfiles.gatewayImageInput("openai/gpt-5.6-sol")).toBe(
      true
    );
    expect(NativeChatProfiles.gatewayImageInput("openai/gpt-6.1-sol")).toBe(
      false
    );
  });
});

describe("NativeChatProfiles subscription identity", () => {
  it.runIf(process.platform !== "win32")(
    "records renewable account preferences separately from immutable exact receipts",
    async () => {
      const directory = await fs.mkdtemp(
        path.join(
          await fs.realpath(os.tmpdir()),
          "grida-subscription-preference-"
        )
      );
      const filename = path.join(directory, "chat-profiles.json");
      const preferencesFile = path.join(
        directory,
        "chat-subscription-preferences.json"
      );
      const model = offered[0];
      const exacts = Array.from({ length: 25 }, (_, index) => {
        const scope = String(index).padStart(64, "0");
        return {
          scope,
          choice: NativeChatProfiles.subscriptionChoices(scope, [model])[0],
        };
      });
      const identity = "a".repeat(64);
      const requireCurrent = () => {};
      try {
        for (const { scope, choice } of exacts.slice(0, 24)) {
          await NativeChatProfiles.rememberSubscriptionPreference(
            directory,
            { scope, identity },
            requireCurrent
          );
          await NativeChatProfiles.remember(directory, choice, requireCurrent);
        }
        const legacy = await fs.readFile(filename, "utf8");
        const { scope, choice } = exacts[24];
        await NativeChatProfiles.rememberSubscriptionPreference(
          directory,
          { scope, identity },
          requireCurrent
        );
        await NativeChatProfiles.remember(
          directory,
          choice,
          requireCurrent,
          true
        );
        expect(await fs.readFile(filename, "utf8")).toBe(legacy);
        expect(
          (await NativeChatProfiles.read(directory)).map(({ id }) => id)
        ).toEqual(exacts.map(({ choice }) => choice.id));
        const preferences =
          await NativeChatProfiles.readSubscriptionPreferences(directory);
        expect(preferences).toEqual([
          { identity, lineages: exacts.map(({ scope }) => scope) },
        ]);
        expect(
          NativeChatProfiles.matchesSubscriptionPreference(
            preferences,
            identity,
            choice.id,
            choice.modelId
          )
        ).toBe(true);
        expect(
          NativeChatProfiles.matchesSubscriptionPreference(
            preferences,
            "b".repeat(64),
            choice.id,
            choice.modelId
          )
        ).toBe(false);
        expect(
          NativeChatProfiles.matchesSubscriptionPreference(
            preferences,
            identity,
            choice.id,
            offered[1].modelId
          )
        ).toBe(false);
        await expect(
          NativeChatProfiles.rememberSubscriptionPreference(
            directory,
            { scope, identity: "b".repeat(64) },
            requireCurrent
          )
        ).rejects.toThrow("native_chat_profiles_invalid");
        await fs.chmod(preferencesFile, 0o644);
        await expect(
          NativeChatProfiles.readSubscriptionPreferences(directory)
        ).rejects.toThrow("native_chat_profiles_invalid");
        expect(await fs.readFile(filename, "utf8")).toBe(legacy);
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  );

  it("uses the account offer order and binds each receipt to its sign-in", () => {
    const ordered = ChatModels.list(seed, {
      provider: "chatgpt",
      selectors: ["gpt-6.2-astra", "unknown", "gpt-6.2-sol"],
    });
    const choices = NativeChatProfiles.subscriptionChoices(
      "a".repeat(64),
      ordered
    );
    expect(choices.map(({ model }) => model)).toEqual([
      "GPT-6.2 Astra",
      "GPT-6.2 Sol",
    ]);
    for (const choice of choices) {
      expect(choice).toMatchObject({
        contextWindow: 1_050_000,
        imageInput: true,
        reasoning: true,
        connection: "ChatGPT Subscription",
        providerId: "chatgpt",
      });
      expect(choice.id).toBe(
        NativeChatProfiles.subscriptionBinding("a".repeat(64), choice.modelId)
      );
      expect(choice.id).not.toBe(
        NativeChatProfiles.subscriptionBinding("b".repeat(64), choice.modelId)
      );
    }
  });

  it.runIf(process.platform !== "win32")(
    "keeps mixed active and retired saved selections readable without offering retired execution",
    async () => {
      const directory = await fs.mkdtemp(
        path.join(await fs.realpath(os.tmpdir()), "grida-saved-subscription-")
      );
      try {
        const scope = "a".repeat(64);
        const choices = NativeChatProfiles.subscriptionChoices(
          scope,
          offered
        ).map(({ id, model, modelId, connection, providerId }) => ({
          id,
          model,
          modelId,
          connection,
          providerId,
        }));
        const entries = [
          choices.find(({ modelId }) => modelId === "openai/gpt-5.6-sol")!,
          ...CHATGPT_SUBSCRIPTION_RETIRED_MODEL_IDS.map((modelId) => ({
            id: NativeChatProfiles.subscriptionBinding(scope, modelId),
            providerId: "chatgpt",
            modelId,
            connection: "ChatGPT Subscription",
            model: modelId.replace(/^openai\/gpt-/, "GPT-"),
          })),
        ];
        const filename = path.join(directory, "chat-profiles.json");
        await fs.writeFile(filename, JSON.stringify(entries), { mode: 0o600 });
        expect(await NativeChatProfiles.read(directory)).toEqual(entries);
        expect(choices.map(({ id }) => id)).toContain(entries[0].id);
        for (const retired of entries.slice(1))
          expect(choices.map(({ id }) => id)).not.toContain(retired.id);
        await NativeChatProfiles.remember(directory, choices[0], () => {});
        expect(await NativeChatProfiles.read(directory)).toEqual([
          ...entries,
          choices[0],
        ]);
        await fs.writeFile(
          filename,
          JSON.stringify([
            ...entries,
            {
              ...entries[0],
              id: "f".repeat(64),
              modelId: "openai/invalid model",
            },
          ])
        );
        await expect(NativeChatProfiles.read(directory)).rejects.toThrow(
          "native_chat_profiles_invalid"
        );
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  );
});

describe("NativeChatProfiles.outputLimit", () => {
  it("gives an own-key launch the model's catalogue output limit, bounded by the agent", () => {
    const entry = catalog.text.catalog["openai/gpt-6.1-terra"];
    expect(entry.outputLimit).toBeGreaterThan(65_536);
    // A long reply, such as a large file in one tool call, is not cut off at
    // a small fixed allowance.
    expect(NativeChatProfiles.outputLimit("openai/gpt-6.1-terra")).toBe(65_536);
    const models = Object.values(catalog.text.catalog);
    expect(models.map(({ id }) => NativeChatProfiles.outputLimit(id))).toEqual(
      models.map(({ outputLimit }) =>
        outputLimit > 0 ? Math.min(outputLimit, 65_536) : undefined
      )
    );
  });

  it("keeps the agent default for a model the catalogue does not list", () => {
    expect(NativeChatProfiles.outputLimit("fixture")).toBeUndefined();
  });

  it("leaves room for input on endpoints with a smaller serving window", () => {
    expect(NativeChatProfiles.outputLimit("fixture", 2_048)).toBe(1_024);
    expect(NativeChatProfiles.outputLimit("fixture", 8_191)).toBe(4_095);
    expect(NativeChatProfiles.outputLimit("fixture", 32_768)).toBe(4_096);
    expect(NativeChatProfiles.outputLimit("openai/gpt-6.1-terra", 32_768)).toBe(
      16_384
    );
    expect(
      NativeChatProfiles.outputLimit("openai/gpt-6.1-terra", 131_072)
    ).toBe(65_536);
  });
});
