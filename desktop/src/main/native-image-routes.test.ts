import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProviderCredentialStore } from "@grida/auth/providers";
import { bundledModelCatalogue } from "@grida/ai/catalogue";
import type { DesktopChatImageGenerationPreference } from "@grida/desktop-bridge";
import { describe, expect, it } from "vitest";
import type { FxChatMedia } from "./fx-chat-media";
import { NativeImageRoutes } from "./native-image-routes";

const sessionId = "chat";
const originalKey = "synthetic-openrouter";

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "independent Desktop image funding",
  () => {
    async function setup() {
      const root = await fs.mkdtemp(
        path.join(await fs.realpath(os.tmpdir()), "grida-image-route-")
      );
      let selection: DesktopChatImageGenerationPreference = "auto";
      const settings = {
        provider: () => selection,
        catalogue: bundledModelCatalogue,
        providerHome: root,
        media: {
          commandAvailable: true,
          offer: (provider) => ({
            video: provider === "openrouter",
            references: provider === "openrouter",
          }),
        } satisfies Pick<
          FxChatMedia,
          "commandAvailable" | "offer"
        > as unknown as FxChatMedia,
        directory: path.join(root, "fx-images"),
      };
      const store = new ProviderCredentialStore({ home: root });
      await store.set("openrouter", originalKey);
      await store.set("vercel", "synthetic-vercel");
      return {
        root,
        store,
        settings,
        select: (value: DesktopChatImageGenerationPreference) => {
          selection = value;
        },
      };
    }

    it("requires an active FX route and a configured provider key", async () => {
      const { root, store, settings, select } = await setup();
      const routes = new NativeImageRoutes(settings);
      const chat = { sessionId };
      try {
        const withoutFx = { ...settings, media: undefined };
        expect(await NativeImageRoutes.availableProviders(withoutFx)).toEqual(
          []
        );
        expect(
          await new NativeImageRoutes(withoutFx).resolve(chat, true)
        ).toBeNull();

        await store.remove("openrouter");
        await store.remove("vercel");
        expect(await NativeImageRoutes.availableProviders(settings)).toEqual(
          []
        );
        expect(await routes.resolve(chat, true)).toBeNull();
        await store.set("vercel", "synthetic-vercel");
        expect(await NativeImageRoutes.availableProviders(settings)).toEqual([
          "vercel",
        ]);

        select("openrouter");
        expect(await routes.resolve(chat, true)).toMatchObject({
          media: { video: false },
        });
        await store.set("openrouter", originalKey);
        expect(await routes.resolve(chat, true)).toMatchObject({
          media: { video: true },
        });
      } finally {
        routes.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("reopens the exact image route and rejects a changed key or chat", async () => {
      const { root, store, settings, select } = await setup();
      const first = new NativeImageRoutes(settings);
      const reopened = new NativeImageRoutes(settings);
      try {
        expect(await NativeImageRoutes.availableProviders(settings)).toEqual([
          "openrouter",
          "vercel",
        ]);
        select(null);
        expect(await first.resolve({ sessionId }, true)).toBeNull();
        select("openrouter");
        const selected = (await first.resolve({ sessionId }, true))!;
        expect(selected).toEqual({
          binding: expect.stringMatching(/^[0-9a-f]{64}$/),
          references: true,
          media: { video: true },
        });
        const original = { sessionId, binding: selected.binding };
        first.close();
        expect(await reopened.resolve(original, true)).toEqual(selected);
        select("vercel");
        expect(await reopened.resolve(original, true)).toBeNull();
        select("openrouter");
        expect(
          await reopened.resolve({ ...original, sessionId: "another" }, true)
        ).toBeNull();

        await store.set("openrouter", "synthetic-rotated");
        expect(await reopened.resolve(original, true)).toBeNull();
        select("openrouter");
        const rotated = (await reopened.resolve({ sessionId }, true))!;
        expect(rotated.binding).not.toBe(selected.binding);
      } finally {
        first.close();
        reopened.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }
);
