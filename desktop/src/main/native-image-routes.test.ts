import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProviderCredentialStore } from "@grida/auth/providers";
import { bundledModelCatalogue } from "@grida/ai/catalogue";
import type { DesktopChatImageGenerationPreference } from "@grida/desktop-bridge";
import { describe, expect, it, vi } from "vitest";
import type { ImageReferenceReview } from "./native-image-generation";
import { NativeImageRoutes } from "./native-image-routes";

const model = "openai/gpt-image-2.6-sunburst";
const receipt = {
  id: "7ccb8e68-a201-40d9-a793-44de9e6c6fc6",
  file_name: "image-1.png",
  media_type: "image/png",
  byte_size: 123,
  created_at: 1,
};
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const call = {
  sessionId: "chat",
  callId: "image-1",
  prompt: "Draw a blue compass",
};
const originalKey = "synthetic-openrouter";

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "independent Desktop image funding",
  () => {
    async function setup() {
      const root = await fs.mkdtemp(
        path.join(await fs.realpath(os.tmpdir()), "grida-image-route-")
      );
      const request = vi.fn<(init: RequestInit) => Promise<Response>>(
        async () =>
          Response.json({
            model_id: model,
            provider_id: "openrouter",
            stored_media: receipt,
          })
      );
      let selection: DesktopChatImageGenerationPreference = "auto";
      const settings = {
        provider: () => selection,
        catalogue: bundledModelCatalogue,
        providerHome: root,
        directory: path.join(root, "fx-images"),
        request,
      };
      const store = new ProviderCredentialStore({ home: root });
      await store.set("openrouter", originalKey);
      await store.set("vercel", "synthetic-vercel");
      return {
        root,
        store,
        settings,
        request,
        select: (value: DesktopChatImageGenerationPreference) => {
          selection = value;
        },
      };
    }

    it("enables images as soon as a key is saved and prefers OpenRouter when both are available", async () => {
      const { root, store, settings, request, select } = await setup();
      const routes = new NativeImageRoutes(settings);
      const chat = { sessionId: call.sessionId };
      try {
        await store.remove("openrouter");
        await store.remove("vercel");
        expect(await routes.resolve(chat)).toBeNull();

        await store.set("vercel", "synthetic-vercel");
        const automaticVercel = await routes.resolve(chat);
        expect(automaticVercel?.binding).toBeDefined();
        select("vercel");
        expect(await routes.resolve(chat)).toEqual(automaticVercel);

        await store.set("openrouter", originalKey);
        expect(await routes.resolve(chat)).toEqual(automaticVercel);
        select("auto");
        const automaticOpenRouter = await routes.resolve(chat);
        expect(automaticOpenRouter?.binding).toBeDefined();
        expect(automaticOpenRouter?.binding).not.toBe(automaticVercel?.binding);
        select("openrouter");
        expect(await routes.resolve(chat)).toEqual(automaticOpenRouter);

        select("vercel");
        await store.remove("vercel");
        expect(await routes.resolve(chat)).toBeNull();
        expect(request).not.toHaveBeenCalled();
      } finally {
        routes.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("captures the explicitly selected image route and can resolve its original authority after reopening", async () => {
      const { root, store, settings, request, select } = await setup();
      try {
        const first = new NativeImageRoutes(settings);
        const sessionId = call.sessionId;
        expect(await NativeImageRoutes.availableProviders(settings)).toEqual([
          "openrouter",
          "vercel",
        ]);
        select(null);
        expect(await first.resolve({ sessionId })).toBeNull();
        select("openrouter");
        const selected = (await first.resolve({ sessionId }))!;
        expect(selected).toEqual({
          binding: expect.stringMatching(/^[0-9a-f]{64}$/),
          references: true,
        });
        expect(
          await first.generate(
            selected.binding,
            1,
            { ...call, sessionId: "another" },
            {}
          )
        ).toEqual({ kind: "unavailable" });
        expect(
          await first.generate(
            selected.binding,
            1,
            {
              ...call,
              credential: { nonce: "a".repeat(32), proof: "b".repeat(64) },
            },
            {}
          )
        ).toEqual({ kind: "unavailable" });
        select("vercel");
        expect(
          await first.generate(selected.binding, 1, call, {})
        ).toMatchObject({
          kind: "retained",
          id: receipt.id,
        });
        const [{ body, headers }] = request.mock.calls[0];
        const sent = JSON.parse(String(body));
        expect(sent).toMatchObject({
          model_id: model,
          provider: "openrouter",
          prompt: call.prompt,
        });
        const { nonce, proof } = sent.credential;
        expect(proof).toEqual(
          createHash("sha256")
            .update(`grida-desktop-image-key-v1\0${nonce}\0${originalKey}`)
            .digest("hex")
        );
        expect(String(body)).not.toContain(originalKey);
        first.close();
        const reopened = new NativeImageRoutes(settings);
        expect(
          await reopened.resolve({ sessionId, binding: selected.binding })
        ).toEqual(selected);
        expect(
          await reopened.resolve({
            sessionId: "another",
            binding: selected.binding,
          })
        ).toBeNull();
        await reopened.generate(selected.binding, 2, call, {});
        expect(request.mock.calls[1][0].headers).toEqual(headers);

        await store.set("openrouter", "synthetic-rotated");
        expect(
          await reopened.resolve({ sessionId, binding: selected.binding })
        ).toBeNull();
        expect(
          await reopened.generate(
            selected.binding,
            3,
            { ...call, callId: "image-2" },
            {}
          )
        ).toEqual({ kind: "unavailable" });
        select("openrouter");
        const rotated = (await reopened.resolve({ sessionId }))!;
        expect(rotated.binding === selected.binding).toBe(false);
        expect(request).toHaveBeenCalledTimes(2);
        reopened.close();
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("reclaims unused bindings and restores one by exact identity before generation", async () => {
      const { root, settings, request } = await setup();
      const routes = new NativeImageRoutes(settings);
      try {
        const captured = (await routes.resolve({ sessionId: call.sessionId }))!;
        // Fill the route cache without repeatedly locking the same fixture file.
        const read = vi
          .spyOn(ProviderCredentialStore.prototype, "read")
          .mockImplementation(async (provider) =>
            provider === "openrouter" ? originalKey : null
          );
        try {
          for (let index = 0; index < 256; index++) {
            expect(
              await routes.resolve({ sessionId: `idle-${index}` })
            ).not.toBeNull();
          }
        } finally {
          read.mockRestore();
        }
        const resolve = vi.spyOn(routes, "resolve");
        expect(
          await routes.generate(captured.binding, 1, call, {})
        ).toMatchObject({
          kind: "retained",
          id: receipt.id,
        });
        expect(resolve).toHaveBeenCalledExactlyOnceWith({
          sessionId: call.sessionId,
          binding: captured.binding,
        });
        expect(await routes.generate(captured.binding, 2, call, {})).toEqual({
          kind: "uncertain",
        });
        expect(request).toHaveBeenCalledOnce();
      } finally {
        routes.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    });

    it("rechecks the captured key after attachment approval", async () => {
      const { root, store, settings, request, select } = await setup();
      const routes = new NativeImageRoutes(settings);
      try {
        select("openrouter");
        const { binding } = (await routes.resolve({
          sessionId: call.sessionId,
        }))!;
        const reviewAttachment = vi.fn<ImageReferenceReview>(async () => {
          await store.remove("openrouter");
          return {
            kind: "approved",
            signal: new AbortController().signal,
            check: () => {},
            close: () => {},
          };
        });
        const result = await routes.generate(
          binding,
          1,
          { ...call, referenceOrigin: "attachment", referencePng: png },
          { reviewAttachment }
        );
        expect(reviewAttachment).toHaveBeenCalledOnce();
        expect(result).toEqual({ kind: "unavailable" });
        expect(await routes.resolve({ sessionId: call.sessionId })).toBeNull();
        expect(request).not.toHaveBeenCalled();
      } finally {
        routes.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }
);
