// GRIDA-SEC-004 — built worker and Main media authority without external egress.
import { AuthStore, SecretsStore } from "@grida/daemon/server";
import { bundledModelCatalogue } from "@grida/ai/catalogue";
import type { NativeChatActivityUpdate } from "@grida/desktop-bridge";
import { version as installedFxVersion } from "@grida/fx";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { FxChatMedia } from "./fx-chat-media";
import { FxExtension } from "./fx-extension";
import { NativeAgentChat } from "./native-agent-chat";
import { NativeChatOutputs } from "./native-chat-outputs";
import type { NativeLibraryReferences } from "./native-library-references";
import { NativeProviderSelection } from "./native-provider-selection";

vi.mock("electron", () => ({ app: {}, net: {}, session: {} }));

const resources = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;
const model = "openai/gpt-5.6-terra";
const credential = "retained-image-fixture-key";
const mediaId = "cf1e741a-cddd-4c14-b5f4-bf6a44b5ed28";
const libraryId = "c04cacb3-70ba-4181-89cf-27079ea97ca2";
const referencePng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPg/88AAAIvAQ+3s0AMAAAAAElFTkSuQmCC";
const secondPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPQiFoARAwQCgAd5gSJoVLBMgAAAABJRU5ErkJggg==";
const prompt = "A blue circle on a clear background";
const poll = { timeout: 7000 };

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "runs a retained image tool on the captured BYOK connection and restores it without generation",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-native-media-proof-")
    );
    const credentialHome = path.join(root, "credentials");
    const cwd = path.join(root, "workspace");
    const stateDirectory = path.join(root, "state");
    const media = vi.fn<(init: RequestInit) => Promise<Response>>(
      async (init) => {
        const body = JSON.parse(String(init.body));
        expect(body).toMatchObject({
          provider: "openrouter",
          prompt,
          background: "transparent",
          n: 1,
        });
        expect(body.model_id).toEqual(expect.any(String));
        expect(body.binding_id).toEqual(expect.any(String));
        expect(body.reference_png).toBe(
          media.mock.calls.length === 4 ? referencePng : undefined
        );
        const { nonce, proof } = body.credential;
        expect(nonce).toMatch(/^[a-f0-9]{32}$/);
        expect(proof).toBe(
          createHash("sha256")
            .update(`grida-desktop-image-key-v1\0${nonce}\0${credential}`)
            .digest("hex")
        );
        expect(String(init.body)).not.toContain(credential);
        expect(new Headers(init.headers).get("accept")).toBe(
          "application/vnd.grida.retained-image+json"
        );
        return Response.json({
          model_id: body.model_id,
          provider_id: body.provider,
          stored_media: {
            id: mediaId,
            file_name: "image-1.png",
            media_type: "image/png",
            byte_size: 120,
            created_at: 1,
          },
        });
      }
    );
    const chatRequests: Record<string, unknown>[] = [];
    let owner: NativeAgentChat | undefined;
    try {
      await Promise.all(
        [credentialHome, cwd].map((directory) =>
          fs.mkdir(directory, { mode: 0o700 })
        )
      );
      const secrets = new SecretsStore(new AuthStore(root), credentialHome);
      await secrets.set("openrouter", credential);
      const select = (chatModel: string) =>
        NativeProviderSelection.builtInByok("openrouter", chatModel, {
          credentialHome,
          hasKey: (id) => secrets.has(id),
          imageRequest: media,
          network: async () => ({
            prepare: (target, headers) => {
              expect(target).toBe(
                "https://openrouter.ai/api/v1/chat/completions"
              );
              expect(headers.get("authorization")).toBe(`Bearer ${credential}`);
              return async (body) => {
                chatRequests.push(JSON.parse(body.toString()));
                const step = chatRequests.length;
                if (step === 6)
                  return toolCompletion("design_search", {
                    initial_search_query: "blue circles",
                  });
                if ([1, 4, 5, 7, 9, 11].includes(step))
                  return toolCompletion("generate_image", {
                    prompt,
                    background: "transparent",
                    ...([7, 9].includes(step) && {
                      library_reference_id: libraryId,
                    }),
                  });
                return completion({ content: "Finished." }, "stop");
              };
            },
          }),
        });
      const start = async (chatModel = model, state = stateDirectory) => {
        const launch = await select(chatModel);
        expect(launch.imageGeneration).toBeDefined();
        return NativeAgentChat.start({
          ...launch,
          resourcesPath: resources!,
          stateDirectory: state,
          cwd,
          workspace: {
            id: "media-workspace",
            primary: { id: "primary", name: "Workspace", path: cwd },
            additionalReadRoots: [],
            protectedPaths: [credentialHome],
          },
        });
      };
      const chat = await start();
      owner = chat;
      const session = await chat.create();
      const accepted = await chat.submit(
        session,
        "generate-once",
        prompt,
        "act"
      );
      const finished = await vi.waitFor(async () => {
        const observed = await chat.observe(session);
        expect(observed.latest).toMatchObject({
          turnId: accepted.turnId,
          status: "succeeded",
        });
        return observed;
      }, poll);
      expect((await chat.turnSummary(session, finished)).text).toMatch(
        /generated image.*Recents/i
      );
      expect(media).toHaveBeenCalledOnce();
      expect(chatRequests).toHaveLength(2);
      expect(chatRequests[0].tools).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            function: expect.objectContaining({ name: "generate_image" }),
          }),
        ])
      );
      const continuation = JSON.stringify(chatRequests[1]);
      expect(continuation).toContain(mediaId);
      expect(continuation).toContain("image/png");
      expect(continuation).not.toContain(credential);
      expect(continuation).not.toContain(credentialHome);
      expect(continuation).not.toContain(
        JSON.parse(String(media.mock.calls[0][0].body)).credential.proof
      );

      await chat.close();
      owner = undefined;
      const reopened = await start();
      owner = reopened;
      const attached = await reopened.load(session.id);
      const restored = await reopened.observe(attached);
      expect(restored.latest).toMatchObject({
        turnId: accepted.turnId,
        status: "succeeded",
      });
      expect((await reopened.turnSummary(attached, restored)).text).toMatch(
        /generated image.*Recents/i
      );
      expect(media).toHaveBeenCalledOnce();
      expect(chatRequests).toHaveLength(2);

      const planned = await reopened.submit(
        attached,
        "plan-only",
        "Plan a new image.",
        "plan"
      );
      await vi.waitFor(async () => {
        expect((await reopened.observe(attached)).latest).toMatchObject({
          turnId: planned.turnId,
          status: "succeeded",
        });
      }, poll);
      expect(chatRequests).toHaveLength(3);
      expect(JSON.stringify(chatRequests[2].tools ?? [])).not.toContain(
        "generate_image"
      );
      expect(media).toHaveBeenCalledOnce();

      media.mockImplementationOnce(({ signal }) => {
        if (!signal) throw new Error("media fixture missing abort signal");
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      });
      const interrupted = await reopened.submit(
        attached,
        "stop-once",
        prompt,
        "act"
      );
      await vi.waitFor(() => expect(media).toHaveBeenCalledTimes(2), poll);
      const active = await reopened.observe(attached);
      expect(active.current?.turnId).toBe(interrupted.turnId);
      await reopened.stop(attached, active, "stop-dispatch");
      await vi.waitFor(
        () => expect(media.mock.calls[1][0].signal?.aborted).toBe(true),
        poll
      );
      await vi.waitFor(async () => {
        expect((await reopened.observe(attached)).latest).toMatchObject({
          turnId: interrupted.turnId,
          disposition: "settled",
        });
      }, poll);
      expect(media).toHaveBeenCalledTimes(2);

      media.mockImplementationOnce(async (init) => {
        const body = JSON.parse(String(init.body));
        return Response.json({
          model_id: body.model_id,
          provider_id: body.provider,
          stored_media: null,
        });
      });
      const separate = await reopened.create();
      const unretained = await reopened.submit(
        separate,
        "generated-without-retention",
        prompt,
        "act"
      );
      const noCopy = await vi.waitFor(async () => {
        const observed = await reopened.observe(separate);
        expect(observed.latest).toMatchObject({
          turnId: unretained.turnId,
          status: "uncertain",
        });
        return observed;
      }, poll);
      expect((await reopened.turnSummary(separate, noCopy)).text).toMatch(
        /generated.*could not retain/i
      );
      expect(media).toHaveBeenCalledTimes(3);
      expect(chatRequests).toHaveLength(5);

      const referenceChat = await reopened.create();
      const referenced = await reopened.submitWithLibrarySelection(
        referenceChat,
        "select-and-generate",
        "Select a Library reference, then generate an image with it.",
        "act"
      );
      const waiting = await vi.waitFor(async () => {
        const snapshot = await reopened.observe(referenceChat);
        expect(snapshot.current).toMatchObject({
          turnId: referenced.turnId,
          disposition: "suspended",
        });
        return snapshot;
      }, poll);
      await reopened.pause(referenceChat, waiting, "hold-library-selection");
      const paused = await reopened.observe(referenceChat);
      expect(paused.current?.paused).toBe(true);
      const reviews = await reopened.librarySelections(referenceChat, paused);
      expect(reviews).toHaveLength(1);
      expect(reviews[0].initialSearchQuery).toBe("blue circles");
      await reopened.answerLibrarySelection(referenceChat, reviews[0], {
        kind: "selected",
        id: libraryId,
        png: Uint8Array.from(Buffer.from(referencePng, "base64")),
      });
      expect(media).toHaveBeenCalledTimes(3);
      expect(chatRequests).toHaveLength(6);
      await reopened.close();
      owner = undefined;

      const resumed = await start();
      owner = resumed;
      const referenceSession = await resumed.load(referenceChat.id);
      const held = await resumed.observe(referenceSession);
      expect(held.current).toMatchObject({
        turnId: referenced.turnId,
        disposition: "suspended",
        paused: true,
      });
      expect(chatRequests).toHaveLength(6);
      await resumed.resume(referenceSession, held, "resume-with-reference");
      await vi.waitFor(async () => {
        expect((await resumed.observe(referenceSession)).latest).toMatchObject({
          turnId: referenced.turnId,
          status: "succeeded",
        });
      }, poll);
      expect(media).toHaveBeenCalledTimes(4);
      expect(chatRequests).toHaveLength(8);
      expect(JSON.stringify(chatRequests[5].tools)).toContain(
        "library_reference_id"
      );
      expect(JSON.stringify(chatRequests[6])).toContain(
        `data:image/png;base64,${referencePng}`
      );

      const stale = await resumed.submitWithLibrarySelection(
        referenceSession,
        "prior-reference",
        "Try to generate with the prior turn's reference.",
        "act"
      );
      await vi.waitFor(async () => {
        expect((await resumed.observe(referenceSession)).latest).toMatchObject({
          turnId: stale.turnId,
          status: "succeeded",
        });
      }, poll);
      expect(media).toHaveBeenCalledTimes(4);
      expect(chatRequests).toHaveLength(10);
      expect(JSON.stringify(chatRequests[8])).not.toContain(referencePng);
      const messages = chatRequests[9].messages as {
        role: string;
        content: string;
      }[];
      const refusal = messages.findLast((message) => message.role === "tool");
      expect(JSON.parse(refusal!.content)).toMatchObject({ status: "failed" });

      // Every listed OpenRouter model with tools reads images, so a
      // connection without Library selection is covered by the agent's own
      // process tests rather than through this catalogue.
    } finally {
      try {
        await owner?.close();
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  75_000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "sends only a reviewed PNG attached to the active generation turn",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-image-attachment-proof-")
    );
    const credentialHome = path.join(root, "credentials");
    const cwd = path.join(root, "workspace");
    const requests: Record<string, unknown>[] = [];
    const media = vi.fn<(init: RequestInit) => Promise<Response>>(
      async (init) => {
        const body = JSON.parse(String(init.body));
        expect(body.reference_png).toBe(referencePng);
        return Response.json({
          model_id: body.model_id,
          provider_id: body.provider,
          stored_media: {
            id: mediaId,
            file_name: "image-1.png",
            media_type: "image/png",
            byte_size: 120,
            created_at: 1,
          },
        });
      }
    );
    let reviews = 0;
    let owner: NativeAgentChat | undefined;
    try {
      await Promise.all(
        [credentialHome, cwd].map((directory) =>
          fs.mkdir(directory, { mode: 0o700 })
        )
      );
      const secrets = new SecretsStore(new AuthStore(root), credentialHome);
      await secrets.set("openrouter", credential);
      const start = async () =>
        NativeAgentChat.start({
          ...(await NativeProviderSelection.builtInByok("openrouter", model, {
            credentialHome,
            hasKey: (id) => secrets.has(id),
            imageRequest: media,
            network: async () => ({
              prepare: () => async (body) => {
                requests.push(JSON.parse(body.toString()));
                if ([1, 3, 5].includes(requests.length))
                  return toolCompletion("generate_image", {
                    prompt,
                    attached_image: true,
                  });
                return completion({ content: "Finished." }, "stop");
              },
            }),
          })),
          resourcesPath: resources!,
          stateDirectory: path.join(root, "state"),
          cwd,
          workspace: {
            id: "attachment-reference-workspace",
            primary: { id: "primary", name: "Workspace", path: cwd },
            additionalReadRoots: [],
            protectedPaths: [credentialHome],
          },
          async reviewImageReference({ signal }) {
            if (++reviews === 1) return { kind: "declined" };
            return {
              kind: "approved",
              signal,
              check: () => signal.throwIfAborted(),
              close: () => {},
            };
          },
        });
      const attached = {
        action: "submit",
        text: "Generate an image based on the attached PNG.",
        operatingRegime: "act",
        png: Uint8Array.from(Buffer.from(referencePng, "base64")).buffer,
      };

      const first = await start();
      owner = first;
      const deniedChat = await first.create();
      const denied = await first.submitImage(deniedChat, {
        ...attached,
        inputId: "deny-transfer",
      });
      await settled(first, deniedChat, denied.turnId);
      expect(reviews).toBe(1);
      expect(media).not.toHaveBeenCalled();
      expect(JSON.stringify(requests[0].tools)).toContain("attached_image");
      expect(JSON.stringify(requests[1].messages)).toContain(
        "reference_declined"
      );

      const acceptedChat = await first.create();
      const accepted = await first.submitImage(acceptedChat, {
        ...attached,
        inputId: "approve-transfer",
      });
      await settled(first, acceptedChat, accepted.turnId);
      expect(reviews).toBe(2);
      expect(media).toHaveBeenCalledOnce();

      await first.close();
      owner = undefined;
      const reopened = await start();
      owner = reopened;
      const restored = await reopened.load(acceptedChat.id);
      await settled(reopened, restored, accepted.turnId);
      expect(requests).toHaveLength(4);
      const stale = await reopened.submit(
        restored,
        "stale-attachment",
        "Try to use the PNG from the last turn.",
        "act"
      );
      await settled(reopened, restored, stale.turnId);
      expect(JSON.stringify(requests[4].tools)).not.toContain("attached_image");
      expect(reviews).toBe(2);
      expect(media).toHaveBeenCalledOnce();
    } finally {
      try {
        await owner?.close();
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  45_000
);

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "runs an approved current attachment on pinned OpenRouter FX and reopens its interrupted publication",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-fx-attachment-proof-")
    );
    const cwd = path.join(root, "workspace");
    const providerHome = path.join(root, "credentials");
    const directory = path.join(root, "fx");
    const outputs = new NativeChatOutputs(path.join(root, "outputs"));
    const imageModel = "openai/gpt-image-2.6-flare";
    const legacyRequest = vi.fn<(init: RequestInit) => Promise<Response>>(
      async () => {
        throw new Error("the legacy image executor was used");
      }
    );
    const subscription = vi.fn<() => undefined>(() => undefined);
    const providerPost = vi.fn<
      (
        url: string,
        headers: Headers,
        body: Record<string, unknown>
      ) => Promise<Response>
    >(async () => Response.json({ data: [{ b64_json: secondPng }] }));
    const requests: Record<string, unknown>[] = [];
    const decisions = ["decline", "rotate", "approve"] as const;
    const attach = {
      action: "submit",
      text: "Generate an image based on this exact attached PNG.",
      operatingRegime: "act",
      png: Uint8Array.from(Buffer.from(referencePng, "base64")).buffer,
    } as const;
    let chat: NativeAgentChat | undefined;
    let media: FxChatMedia | undefined;
    const publishFile = outputs.publishFile.bind(outputs);
    let interruptPublication = false;
    let requestImage = false;
    const publication = vi
      .spyOn(outputs, "publishFile")
      .mockImplementation(async (...args) => {
        if (interruptPublication)
          throw new Error("fixture publication interrupted");
        return publishFile(...args);
      });
    try {
      const fx = await FxExtension.command(resources!);
      expect(fx).toBeDefined();
      expect(
        execFileSync(fx!.path, ["--version"], { encoding: "utf8" }).trim()
      ).toBe(`grida-fx ${installedFxVersion}`);
      await Promise.all(
        [cwd, providerHome].map((parent) => fs.mkdir(parent, { mode: 0o700 }))
      );
      await outputs.prepareRoot();
      const secrets = new SecretsStore(new AuthStore(root), providerHome);
      await secrets.set("openrouter", credential);
      await secrets.set("vercel", "synthetic-alternate-media-key");
      const review = vi.fn<
        NonNullable<
          Parameters<typeof NativeAgentChat.start>[0]["reviewImageReference"]
        >
      >(async ({ provider, model, source, signal }) => {
        expect({ provider, model, source }).toEqual({
          provider: "openrouter",
          model: imageModel,
          source: { kind: "attachment" },
        });
        expect(providerPost).not.toHaveBeenCalled();
        const decision = decisions[review.mock.calls.length - 1];
        if (decision === "decline") return { kind: "declined" };
        if (decision === "rotate")
          await secrets.set("openrouter", "rotated-while-reviewing");
        expect(decision).toBeDefined();
        return {
          kind: "approved",
          signal,
          check: () => signal.throwIfAborted(),
          close: () => {},
        };
      });
      const launch = () =>
        NativeProviderSelection.builtInByok("openrouter", model, {
          credentialHome: providerHome,
          hasKey: (id) => secrets.has(id),
          imageRequest: legacyRequest,
          network: async () => ({
            prepare(url) {
              expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
              return async (body) => {
                requests.push(JSON.parse(body.toString()));
                if (!requestImage)
                  return completion({ content: "Finished." }, "stop");
                requestImage = false;
                return fxReferenceCompletion({
                  prompt,
                  attached_image: true,
                  model: `${imageModel}@openrouter`,
                });
              };
            },
          }),
        });
      const start = async () => {
        media = await FxChatMedia.open({
          resourcesPath: resources!,
          directory,
          providerHome,
          catalogue: bundledModelCatalogue,
          outputs,
          chatgptImages: subscription,
          network: async () => ({
            prepare: (url, headers) => async (body) =>
              providerPost(url, headers, JSON.parse(body.toString())),
          }),
        });
        expect(media).toBeDefined();
        return NativeAgentChat.start({
          ...(await launch()),
          resourcesPath: resources!,
          stateDirectory: path.join(root, "state"),
          cwd,
          workspace: {
            id: "fx-attachment-workspace",
            primary: { id: "primary", name: "Workspace", path: cwd },
            additionalReadRoots: [],
            allowScopedAccess: true,
            protectedPaths: [providerHome, directory, outputs.root],
            launchProtectedPaths: [providerHome, directory],
            generatedOutputRoot: outputs.root,
          },
          imageRouteSettings: {
            provider: () => "auto",
            catalogue: bundledModelCatalogue,
            providerHome,
            directory,
            chatOutputs: outputs,
            reviewChatGptImages: false,
            request: legacyRequest,
            media,
          },
          reviewImageReference: review,
        });
      };

      const reviewWorker = await start();
      chat = reviewWorker;
      for (const decision of ["decline", "rotate"] as const) {
        const session = await reviewWorker.create();
        const requestIndex = requests.length;
        requestImage = true;
        const accepted = await reviewWorker.submitImage(session, {
          ...attach,
          inputId: decision,
        });
        await vi.waitFor(async () => {
          const snapshot = await reviewWorker.observe(session);
          expect(snapshot.latest).toMatchObject({
            turnId: accepted.turnId,
            disposition: "settled",
          });
          expect(["failed", "succeeded"]).toContain(snapshot.latest?.status);
        }, poll);
        expectFxReferenceTools(requests[requestIndex]?.tools, "attached_image");
        expect(review).toHaveBeenCalledTimes(decisions.indexOf(decision) + 1);
        expect(providerPost).not.toHaveBeenCalled();
        expect(legacyRequest).not.toHaveBeenCalled();
      }
      expect(JSON.stringify(requests[1].messages)).toContain(
        "reference_declined"
      );
      await reviewWorker.close();
      chat = undefined;
      await media!.close();
      media = undefined;
      await secrets.set("openrouter", credential);

      interruptPublication = true;
      const first = await start();
      chat = first;
      const session = await first.create();
      let activity: NativeChatActivityUpdate | undefined;
      const unsubscribe = first.subscribe(session, (update) => {
        if (
          update.kind === "activity" &&
          update.activity.title === "exec_command"
        )
          activity = update;
      });
      requestImage = true;
      const accepted = await first.submitImage(session, {
        ...attach,
        inputId: "approve",
      });
      if (!accepted.turnId)
        throw new Error("the attachment did not start a turn");
      const turnId = accepted.turnId;
      await vi.waitFor(
        async () => {
          const snapshot = await first.observe(session);
          expect({
            publicationAttempted: publication.mock.calls.length > 0,
            turn: snapshot.current,
            reviews: review.mock.calls.length,
            posts: providerPost.mock.calls.length,
            legacy: legacyRequest.mock.calls.length,
          }).toMatchObject({
            publicationAttempted: true,
            turn: { turnId, paused: true, disposition: "suspended" },
            reviews: 3,
            posts: 1,
            legacy: 0,
          });
        },
        { timeout: 15_000 }
      );
      expect(review).toHaveBeenCalledTimes(3);
      expectFxReferenceTools(requests.at(-1)?.tools, "attached_image");
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain(
        "Desktop media generation is ready through exec_command."
      );
      expect(providerPost).toHaveBeenCalledOnce();
      const [target, headers, body] = providerPost.mock.calls[0];
      expect(target).toBe("https://openrouter.ai/api/v1/images");
      expect(headers.get("authorization")).toBe("Bearer " + credential);
      expect(body).toMatchObject({ model: imageModel, prompt, n: 1 });
      expect(body.input_references).toEqual([
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64," + referencePng },
        },
      ]);
      const call = activity?.activity;
      if (!call)
        throw new Error("the reference tool activity was not projected");
      const operations = first.fxActivity(session, turnId, call.callId);
      expect(operations).toEqual([
        expect.objectContaining({
          id: expect.stringMatching(/^[0-9a-f]{32}$/),
          provider: "openrouter",
          prompt,
          capability: "image.generate",
        }),
      ]);
      const operationId = operations[0].id;
      expect(await fs.readdir(outputs.directory(session.id))).toEqual([]);
      unsubscribe();
      await first.close();
      chat = undefined;
      await media!.close();
      media = undefined;
      interruptPublication = false;

      const reopened = await start();
      chat = reopened;
      const restored = await reopened.load(session.id);
      const paused = await reopened.observe(restored);
      expect(paused.current).toMatchObject({ turnId, paused: true });
      expect(reopened.fxActivity(restored, turnId, call.callId)).toEqual(
        operations
      );
      await reopened.resume(restored, paused, "collect-original-fx-reference");
      await settled(reopened, restored, turnId);
      const { messages } = await reopened.transcriptPage(restored);
      const [row, ...extra] = messages
        .flatMap((message) => message.activity ?? [])
        .filter((entry) => entry.title === "exec_command");
      expect(extra).toEqual([]);
      expect(row).toMatchObject({
        callId: call.callId,
        kind: "generate",
        outcome: "succeeded",
        fxOperations: [
          {
            id: operationId,
            capability: "image.generate",
            provider: "openrouter",
            prompt,
            status: "ok",
          },
        ],
      });
      const [artifact] = row.fxOperations![0].outputs!;
      expect(artifact.mediaType).toBe("image/png");
      expect(artifact.previewId).toBeDefined();
      const saved = reopened.requireGeneratedImage(
        restored,
        artifact.previewId!
      );
      const contents = await outputs.read(restored.id, {
        id: saved.id,
        mediaType: saved.mimeType,
        bytes: saved.bytes,
        sha256: saved.sha256!,
      });
      expect(contents.path).toBe(artifact.path);
      expect(contents.bytes).toEqual(Buffer.from(secondPng, "base64"));
      expect(await fs.readdir(outputs.directory(restored.id))).toEqual([
        contents.fileName,
      ]);
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain(
        contents.path
      );

      const stale = await reopened.submit(
        restored,
        "stale-fx-reference",
        "Use the last turn's attachment.",
        "act"
      );
      await settled(reopened, restored, stale.turnId);
      expect(requests.at(-1)?.tools).toBeDefined();
      expect(JSON.stringify(requests.at(-1)?.tools)).not.toContain(
        "attached_image"
      );
      expect(review).toHaveBeenCalledTimes(3);
      expect(providerPost).toHaveBeenCalledOnce();
      expect(legacyRequest).not.toHaveBeenCalled();
      expect(subscription).not.toHaveBeenCalled();
    } finally {
      publication.mockRestore();
      try {
        await chat?.close();
        await media?.close();
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  60_000
);

async function settled(
  chat: NativeAgentChat,
  session: Awaited<ReturnType<NativeAgentChat["create"]>>,
  turnId: string | null
) {
  if (!turnId) throw new Error("fixture submission was not claimed");
  await vi.waitFor(async () => {
    expect((await chat.observe(session)).latest).toMatchObject({
      turnId,
      status: "succeeded",
    });
  }, poll);
}

function toolCompletion(name: string, args: object): Response {
  return completion(
    {
      tool_calls: [
        {
          index: 0,
          id: `fixture-${name}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    "tool_calls"
  );
}

function fxReferenceCompletion(
  options: { prompt: string; model?: string } & (
    | { attached_image: true }
    | { library_reference_id: string }
  )
) {
  return toolCompletion("exec_command", {
    fx: { workflow: "image-reference", ...options },
  });
}

function expectFxReferenceTools(
  tools: unknown,
  source: "attached_image" | "library_reference_id"
) {
  const offered = tools as
    | { function: { name: string; parameters: unknown } }[]
    | undefined;
  const command = offered?.find(
    ({ function: tool }) => tool.name === "exec_command"
  );
  expect(command?.function.parameters).toMatchObject({
    properties: {
      fx: {
        properties: {
          workflow: { const: "image-reference" },
          [source]: expect.any(Object),
          model: { type: "string" },
        },
      },
    },
  });
  const names = offered?.map(({ function: tool }) => tool.name);
  expect(names).not.toContain("generate_image");
  expect(names).not.toContain("generate_image_from_workspace_reference");
}

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "runs picker and composer Library references through FX and reopens the same cards",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-library-reference-")
    );
    const cwd = path.join(root, "workspace");
    const credentialHome = path.join(root, "credentials");
    const directory = path.join(root, "fx");
    const outputs = new NativeChatOutputs(path.join(root, "outputs"));
    const svgId = "2869f043-e4ee-41bd-8965-1d5b739e0542";
    const composerId = "8d38cca4-7d31-40c1-8ea7-c7b7d685083b";
    const generatedPng =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQcbsEAAGeAS3nC9h9AAAAAElFTkSuQmCC";
    const sha256 = createHash("sha256")
      .update(Buffer.from(referencePng, "base64"))
      .digest("hex");
    const preview = {
      url: `https://grida.test/desktop/library/preview/${libraryId}`,
    };
    const rasterTitle = "Catalog title for the blue circle";
    const svgTitle = "Catalog title for the vector drawing";
    const references = [
      {
        id: libraryId,
        title: rasterTitle,
        mime: "image/png",
        href: `https://grida.test/library/o/${libraryId}`,
        preview,
        sha256,
      },
      {
        id: svgId,
        title: svgTitle,
        mime: "image/svg+xml",
        href: `https://grida.test/library/o/${svgId}`,
      },
    ];
    const composerReference = {
      id: composerId,
      title: "Catalog title for an attached asset",
      mime: "image/png",
      href: `https://grida.test/library/o/${composerId}`,
      sha256: createHash("sha256")
        .update(Buffer.from(secondPng, "base64"))
        .digest("hex"),
    };
    const libraryReferences =
      vi.fn<NativeLibraryReferences.Service["libraryReferences"]>();
    libraryReferences.mockResolvedValueOnce({ references, unavailable: [] });
    libraryReferences.mockResolvedValueOnce({
      references: [composerReference],
      unavailable: [],
    });
    const openLibraryReference = vi
      .fn<NativeLibraryReferences.Service["openLibraryReference"]>()
      .mockImplementation(async (id) => ({
        kind: "ok",
        mime: "image/png",
        bytes: Uint8Array.from(
          Buffer.from(id === libraryId ? referencePng : secondPng, "base64")
        ).buffer,
      }));
    const legacyRequest = vi.fn<(init: RequestInit) => Promise<Response>>(
      async () => {
        throw new Error("the legacy image executor was used");
      }
    );
    const providerPost = vi.fn<
      (url: string, body: Record<string, unknown>) => Promise<Response>
    >(async () => Response.json({ data: [{ b64_json: generatedPng }] }));
    const requests: string[] = [];
    let chat: NativeAgentChat | undefined;
    let media: FxChatMedia | undefined;
    try {
      await Promise.all(
        [cwd, credentialHome].map((directory) =>
          fs.mkdir(directory, { mode: 0o700 })
        )
      );
      const secrets = new SecretsStore(new AuthStore(root), credentialHome);
      await secrets.set("openrouter", credential);
      await outputs.prepareRoot();
      const launch = await NativeProviderSelection.builtInByok(
        "openrouter",
        model,
        {
          credentialHome,
          hasKey: (id) => secrets.has(id),
          imageRequest: legacyRequest,
          network: async () => ({
            prepare: () => async (body) => {
              requests.push(body.toString());
              if (requests.length === 1)
                return toolCompletion("design_search", {
                  initial_search_query: "circles",
                });
              if (requests.length === 2)
                return fxReferenceCompletion({
                  prompt,
                  library_reference_id: libraryId,
                });
              if (requests.length === 4)
                return fxReferenceCompletion({
                  prompt: "Make a variant of the composer reference",
                  library_reference_id: composerId,
                });
              if (requests.length === 6)
                return fxReferenceCompletion({
                  prompt: "Try an earlier Library reference",
                  library_reference_id: libraryId,
                });
              return completion(
                { role: "assistant", content: "Done." },
                "stop"
              );
            },
          }),
        }
      );
      const start = async (withLibrary = true) => {
        media = await FxChatMedia.open({
          resourcesPath: resources!,
          directory,
          providerHome: credentialHome,
          catalogue: bundledModelCatalogue,
          outputs,
          network: async () => ({
            prepare: (url, headers) => async (body) => {
              expect(headers.get("authorization")).toBe("Bearer " + credential);
              return providerPost(url, JSON.parse(body.toString()));
            },
          }),
        });
        expect(media).toBeDefined();
        return NativeAgentChat.start({
          ...launch,
          resourcesPath: resources!,
          stateDirectory: path.join(root, "state"),
          cwd,
          workspace: {
            id: "library-workspace",
            primary: { id: "primary", name: "Workspace", path: cwd },
            additionalReadRoots: [],
            allowScopedAccess: true,
            protectedPaths: [credentialHome, directory, outputs.root],
            launchProtectedPaths: [credentialHome, directory],
            generatedOutputRoot: outputs.root,
          },
          imageRouteSettings: {
            provider: () => "openrouter",
            catalogue: bundledModelCatalogue,
            providerHome: credentialHome,
            directory,
            chatOutputs: outputs,
            reviewChatGptImages: false,
            request: legacyRequest,
            media,
          },
          ...(withLibrary && {
            library: { libraryReferences, openLibraryReference },
          }),
        });
      };
      chat = await start();
      const owner = chat;
      expect(owner.acceptsLibraryReferences).toBe(true);
      const session = await owner.create();
      const liveResults: NativeChatActivityUpdate[] = [];
      const unsubscribe = owner.subscribe(session, (update) => {
        if (
          update.kind === "activity" &&
          update.activity.title === "design_search" &&
          update.activity.outcome === "succeeded"
        ) {
          liveResults.push(update);
        }
      });
      const accepted = await owner.submitWithLibrarySelection(
        session,
        "find-reference",
        "Choose references, then generate.",
        "act"
      );
      const waiting = await vi.waitFor(async () => {
        const snapshot = await owner.observe(session);
        expect(snapshot.current).toMatchObject({
          turnId: accepted.turnId,
          disposition: "suspended",
        });
        return snapshot;
      }, poll);
      expect(openLibraryReference).not.toHaveBeenCalled();
      const [review] = await owner.librarySelections(session, waiting);
      expect(review.references).toBe(true);
      await owner.answerLibrarySelection(session, review, {
        kind: "references",
        references,
      });
      const finished = await vi.waitFor(async () => {
        const observation = await owner.observe(session);
        expect(observation.latest?.turnId).toBe(accepted.turnId);
        expect(observation.latest?.status).toBeTruthy();
        return observation;
      }, poll);
      expect(finished.latest?.status).toBe("succeeded");
      const published = await vi.waitFor(() => {
        expect(liveResults).toHaveLength(1);
        return liveResults[0];
      }, poll);
      expect(published.activity.output?.structured).toEqual({
        status: "selected",
        picked: references,
      });
      expect(published.turnId).toBe(accepted.turnId);
      expect(published.activity.output?.images).toBeUndefined();
      expect(libraryReferences).toHaveBeenCalledExactlyOnceWith(
        [libraryId, svgId],
        expect.any(AbortSignal)
      );
      expectFxReferenceTools(
        JSON.parse(requests[1]).tools,
        "library_reference_id"
      );
      expect(openLibraryReference).toHaveBeenCalledExactlyOnceWith(
        libraryId,
        expect.any(AbortSignal),
        sha256
      );
      expect(requests[1]).toContain(references[0].href);
      expect(requests[1]).toContain(references[1].href);
      expect(requests[1]).not.toContain(referencePng);
      expect(requests[1]).toContain(
        "Desktop media generation is ready through exec_command."
      );
      expect(providerPost).toHaveBeenCalledOnce();

      const followUp = await owner.submitMessage(session, {
        inputId: "attach-reference",
        text: "Use this Library reference for the next step.",
        operatingRegime: "act",
        messageContext: {
          modelText: "",
          displayParts: [],
          libraryReferences: [composerReference],
        },
      });
      await settled(owner, session, followUp.turnId);
      expect(requests).toHaveLength(5);
      expect(requests[3]).toContain(references[1].href);
      expect(requests[3]).toContain(composerReference.href);
      expectFxReferenceTools(
        JSON.parse(requests[3]).tools,
        "library_reference_id"
      );
      expect(openLibraryReference.mock.calls).toEqual([
        [libraryId, expect.any(AbortSignal), sha256],
        [composerId, expect.any(AbortSignal), composerReference.sha256],
      ]);
      for (const [index, reference] of [referencePng, secondPng].entries()) {
        const [target, request] = providerPost.mock.calls[index];
        expect(target).toBe("https://openrouter.ai/api/v1/images");
        expect(request).toMatchObject({
          model: "openai/gpt-image-2.6-sunburst",
          n: 1,
        });
        expect(request.input_references).toEqual([
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64," + reference },
          },
        ]);
      }

      const stale = await owner.submit(
        session,
        "past-library-reference",
        "Use a reference from an earlier turn.",
        "act"
      );
      await settled(owner, session, stale.turnId);
      expect(JSON.stringify(JSON.parse(requests[5]).tools)).not.toContain(
        "library_reference_id"
      );
      expect(openLibraryReference).toHaveBeenCalledTimes(2);
      expect(providerPost).toHaveBeenCalledTimes(2);
      expect(legacyRequest).not.toHaveBeenCalled();

      for (const request of requests) {
        expect(request).not.toContain(referencePng);
        expect(request).not.toContain(secondPng);
        for (const displayValue of [
          preview.url,
          rasterTitle,
          svgTitle,
          composerReference.title,
          sha256,
          composerReference.sha256,
        ]) {
          expect(request).not.toContain(displayValue);
        }
      }

      const projection = async (
        worker: NativeAgentChat,
        attached: Awaited<ReturnType<NativeAgentChat["create"]>>
      ) => {
        const { messages } = await worker.transcriptPage(attached);
        const generationRows = messages
          .flatMap(({ activity }) => activity ?? [])
          .filter(({ fxOperations }) => fxOperations?.length);
        expect(generationRows).toMatchObject([
          { kind: "generate", title: "exec_command" },
          { kind: "generate", title: "exec_command" },
        ]);
        const operations = generationRows.flatMap(
          ({ fxOperations }) => fxOperations ?? []
        );
        return {
          tool: messages
            .find(({ messageId }) => messageId === published.messageId)
            ?.activity?.find(
              ({ callId }) => callId === published.activity.callId
            )?.output,
          composer: messages.find(
            ({ inputId }) => inputId === "attach-reference"
          )?.displayParts,
          operations,
        };
      };
      const retained = await projection(owner, session);
      expect(retained.tool).toEqual(published.activity.output);
      expect(retained.composer).toContainEqual({
        kind: "library.references",
        version: 1,
        data: { references: [composerReference] },
      });
      expect(retained.operations).toEqual(
        [prompt, "Make a variant of the composer reference"].map((prompt) =>
          expect.objectContaining({
            id: expect.stringMatching(/^[0-9a-f]{32}$/),
            capability: "image.generate",
            provider: "openrouter",
            status: "ok",
            prompt,
            outputs: [
              expect.objectContaining({
                mediaType: "image/png",
                previewId: expect.any(String),
              }),
            ],
          })
        )
      );
      const paths = retained.operations.map(({ outputs }) => outputs![0].path);
      expect(new Set(paths).size).toBe(2);
      expect((await fs.readdir(outputs.directory(session.id))).sort()).toEqual(
        paths.map((file) => path.basename(file)).sort()
      );
      expect(liveResults).toHaveLength(1);
      unsubscribe();

      await owner.close();
      chat = undefined;
      await media!.close();
      media = undefined;
      chat = await start(false);
      expect(chat.acceptsLibraryReferences).toBe(false);
      const attached = await chat.load(session.id);
      const restored = await projection(chat, attached);
      expect(restored.tool).toEqual(retained.tool);
      expect(restored.composer).toEqual(retained.composer);
      expect(
        restored.operations.map(({ id, outputs }) => [
          id,
          outputs?.map(({ path }) => path),
        ])
      ).toEqual(
        retained.operations.map(({ id, outputs }) => [
          id,
          outputs?.map(({ path }) => path),
        ])
      );
      for (const { outputs: files } of restored.operations) {
        const [file] = files!;
        const receipt = chat.requireGeneratedImage(attached, file.previewId!);
        const contents = await outputs.read(attached.id, {
          id: receipt.id,
          mediaType: receipt.mimeType,
          bytes: receipt.bytes,
          sha256: receipt.sha256!,
        });
        expect(contents.path).toBe(file.path);
        expect(contents.bytes).toEqual(Buffer.from(generatedPng, "base64"));
      }
      expect(libraryReferences).toHaveBeenCalledTimes(2);
      expect(openLibraryReference).toHaveBeenCalledTimes(2);
      expect(providerPost).toHaveBeenCalledTimes(2);
      expect(legacyRequest).not.toHaveBeenCalled();
    } finally {
      try {
        await chat?.close();
        await media?.close();
      } finally {
        await fs.rm(root, { force: true, recursive: true });
      }
    }
  },
  25_000
);

function completion(
  delta: object,
  finishReason: "tool_calls" | "stop"
): Response {
  const chunk = {
    id: "retained-image-chat-fixture",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}
