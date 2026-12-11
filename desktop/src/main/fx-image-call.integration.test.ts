// GRIDA-SEC-004 / GRIDA-SEC-014 — native media wiring with synthetic provider traffic.
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import {
  createMediaDaemon,
  RetainedImageOperation,
} from "@grida/ai-host/media-server";
import { MediaTransport } from "@grida/ai-host/media-transport";
import { bundledModelCatalogue } from "@grida/ai/catalogue";
import { AuthStore, MediaStore, SecretsStore } from "@grida/daemon/server";
import { DaemonTransport } from "@grida/daemon/transport";
import { ggContractFixture } from "../../../packages/grida-ai/src/testing/gg-contract";
import { ServicesSidecarNetwork } from "../services-sidecar-network";
import { binary, version as fxVersion } from "@grida/fx";
import { FxByokImage } from "./fx-byok-image";
import { FxImageCall } from "./fx-image-call";
import { NativeAgentChat } from "./native-agent-chat";
import { NativeChatOutputs } from "./native-chat-outputs";
import { NativeProviderSelection } from "./native-provider-selection";
import { ProviderNetworkAuthority } from "./provider-network-authority";
import { ProviderNetworkHost } from "./provider-network-host";

vi.mock("electron", () => ({ app: {}, net: {}, session: {} }));

const resources = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;
const panelModel = "openai/gpt-image-2.5-sunburst";
const chatModel = "openai/gpt-image-2.6-sunburst";
const providers = {
  openrouter: {
    key: "synthetic-fx-openrouter-key",
    imageUrl: "https://openrouter.ai/api/v1/images",
    chatUrl: "https://openrouter.ai/api/v1/chat/completions",
  },
  vercel: {
    key: "synthetic-fx-vercel-key",
    imageUrl: "https://ai-gateway.vercel.sh/v4/ai/image-model",
    chatUrl: "https://ai-gateway.vercel.sh/v1/chat/completions",
  },
} as const;
const password = "synthetic-fx-sidecar-password";
const origin = "https://grida.test";
const panelOperation = "c596322099a247dea92976ffbc62d829";
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPQiFoARAwQCgAd5gSJoVLBMgAAAABJRU5ErkJggg==";

it.runIf(Boolean(resources) && process.platform === "darwin")(
  "uses the published FX bundle for the image panel and default OpenRouter and Vercel chat images",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-fx-desktop-")
    );
    const fxResources = path.join(root, "resources");
    const programs = path.join(fxResources, "bundled-programs");
    const credentialHome = path.join(root, "credentials");
    const directory = path.join(root, "fx-runs");
    const workspace = path.join(root, "workspace");
    const mediaRoot = path.join(root, "media");
    const modelCatalogue = path.join(root, "models");
    const chatOutputs = new NativeChatOutputs(path.join(root, "chat-outputs"));
    const toMain = new PassThrough();
    const toSidecar = new PassThrough();
    const sidecar = new ServicesSidecarNetwork(toSidecar, toMain);
    const metadata = ggContractFixture([{ id: panelModel, kind: "image" }]);
    const hostFailures: Error[] = [];
    let daemon: ReturnType<typeof createMediaDaemon> | undefined;
    let host: ProviderNetworkHost | undefined;
    let chat: NativeAgentChat | undefined;
    try {
      await Promise.all(
        [
          credentialHome,
          directory,
          workspace,
          modelCatalogue,
          path.join(programs, "bin"),
        ].map((parent) => fs.mkdir(parent, { recursive: true, mode: 0o700 }))
      );
      await stagePublishedFx(programs);
      await chatOutputs.prepareRoot();
      const failedBinding = await FxImageCall.open({
        resourcesPath: fxResources,
        directory,
        bind: async () => {
          throw new Error("forecast unavailable");
        },
      });
      await expect(
        failedBinding!.generate({
          operationId: panelOperation,
          modelId: panelModel,
          bindingId: panelModel,
          provider: "openrouter",
          prompt: "Blue square",
          credential: { nonce: "a".repeat(32), proof: "b".repeat(64) },
          signal: new AbortController().signal,
        })
      ).resolves.toEqual({ kind: "uncertain" });
      const upstream = vi.fn<
        (target: string, headers: Headers, bytes: Buffer) => Promise<Response>
      >(async (target, headers, bytes) => {
        const body = JSON.parse(bytes.toString());
        const openrouter = target === providers.openrouter.imageUrl;
        const provider = openrouter ? providers.openrouter : providers.vercel;
        expect(target).toBe(provider.imageUrl);
        expect(headers.get("authorization")).toBe(`Bearer ${provider.key}`);
        expect(headers.get("ai-model-id")).toBe(openrouter ? null : chatModel);
        expect(body.n).toBe(1);
        expect(body).not.toHaveProperty("provider");
        return Response.json(
          openrouter ? { data: [{ b64_json: png }] } : { images: [png] }
        );
      });
      const fx = await FxByokImage.open({
        resourcesPath: fxResources,
        directory,
        providerHome: credentialHome,
        network: async () => ({
          prepare: (target, headers) => (bytes) =>
            upstream(target, headers, bytes),
        }),
      });
      expect(fx).toBeDefined();
      const execute = vi.fn<FxImageCall["generate"]>(fx!.generate.bind(fx));
      const execution = {
        generate: execute,
        allowsFallback: fx!.allowsFallback.bind(fx),
      };
      const legacy = vi.fn<(url: string) => Promise<Response>>(
        async (url) =>
          metadata.response(url) ?? new Response(null, { status: 404 })
      );
      host = new ProviderNetworkHost(
        toMain,
        toSidecar,
        new ProviderNetworkAuthority(origin),
        {
          fetch: legacy,
        },
        (error) => hostFailures.push(error),
        undefined,
        execution
      );
      const bootstrap = sidecar.waitForBootstrap();
      await host.bootstrap(password, 12345);
      expect(await bootstrap).toMatchObject({ retainedImages: true });
      daemon = createMediaDaemon({
        password,
        user_data_path: path.join(root, "agent"),
        provider_home: credentialHome,
        media_root: mediaRoot,
        model_catalogue: modelCatalogue,
        http_access: {
          allowed_origins: [origin],
          allowed_referer_paths: ["/desktop"],
        },
        provider_http: sidecar.providerHttp,
        retained_image_execution: sidecar.retainedImageExecution,
      });
      const media = new MediaStore(mediaRoot);
      await daemon.start({ listen: false });
      const secrets = new SecretsStore(new AuthStore(root), credentialHome);
      for (const provider of ["openrouter", "vercel"] as const) {
        await secrets.set(provider, providers[provider].key);
      }
      const transport = new MediaTransport.Client({
        fetcher: async (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set(
            "authorization",
            DaemonTransport.buildBasicAuthHeader(password)
          );
          headers.set("origin", origin);
          headers.set("referer", origin + "/desktop/tools");
          return daemon!.fetch(
            new Request(`http://127.0.0.1${url}`, { ...init, headers })
          );
        },
      });
      const input = {
        model_id: panelModel,
        provider: "openrouter" as const,
        prompt: "Blue square from panel",
        quality: "max",
      };
      expect(upstream).not.toHaveBeenCalled();
      const saving = vi
        .spyOn(MediaStore.prototype, "save")
        .mockRejectedValueOnce(new Error("fixture save interrupted"));
      try {
        const interrupted = await transport.images.generate(
          input,
          panelOperation
        );
        expect(interrupted.images[0].base64).toBe(png);
        expect(interrupted.images[0].stored_media).toBeUndefined();
        expect(await media.list()).toEqual([]);
      } finally {
        saving.mockRestore();
      }
      const panel = await transport.images.generate(input, panelOperation);
      expect(panel.images[0]).toMatchObject({
        base64: png,
        media_type: "image/png",
      });
      const id = panel.images[0].stored_media?.id;
      expect(id).toBeDefined();
      expect(await transport.images.generate(input, panelOperation)).toEqual(
        panel
      );
      await expect(
        transport.images.generate({ ...input, quality: "low" }, panelOperation)
      ).rejects.toThrow("image generation failed");
      await expect(
        transport.images.generate(
          { ...input, prompt: "Different panel image" },
          panelOperation
        )
      ).rejects.toThrow("image generation failed");
      await expect(
        transport.images.generate({ ...input, n: 2 }, panelOperation)
      ).rejects.toThrow("image generation failed");
      expect(
        await FxImageCall.fallback(directory).allowsFallback(
          panelOperation,
          new AbortController().signal
        )
      ).toBe(false);
      await secrets.set("openrouter", "rotated-fixture-key");
      await expect(
        transport.images.generate(input, panelOperation)
      ).rejects.toThrow("image generation failed");
      await secrets.set("openrouter", providers.openrouter.key);
      expect(upstream).toHaveBeenCalledOnce();
      expect((await media.list()).map((item) => item.id)).toEqual([id]);
      const panelRequest = execute.mock.calls.find(
        ([request]) => request.operationId === panelOperation
      )?.[0];
      expect(panelRequest).toMatchObject({
        provider: "openrouter",
        modelId: panelModel,
        quality: "max",
      });
      expect(panelRequest?.chat).toBeUndefined();
      const [panelTarget, , panelBytes] = upstream.mock.calls[0];
      expect(panelTarget).toBe(providers.openrouter.imageUrl);
      expect(JSON.parse(panelBytes.toString())).toMatchObject({
        model: panelModel,
        prompt: input.prompt,
        quality: "max",
      });
      await expectCompletedFx(
        directory,
        panelOperation,
        `${panelModel}@openrouter`
      );

      for (const provider of ["openrouter", "vercel"] as const) {
        const inference = providers.vercel;
        const chatOwned = provider === "openrouter";
        const transcript: string[] = [];
        const prompt = `Blue square from ${provider} chat`;
        const dispatches = upstream.mock.calls.length;
        let operation: string | null = null;
        let original: RequestInit | undefined;
        let response: Response | undefined;
        const launch = await NativeProviderSelection.builtInByok(
          "vercel",
          "openai/gpt-5.6-terra",
          {
            credentialHome,
            hasKey: (id) => secrets.has(id),
            network: async () => ({
              prepare: (url, headers) => {
                expect(url).toBe(inference.chatUrl);
                expect(headers.get("authorization")).toBe(
                  `Bearer ${inference.key}`
                );
                return async (body) => {
                  transcript.push(body.toString());
                  return transcript.length === 1
                    ? completion(
                        {
                          tool_calls: [
                            {
                              id: "inject-image-tool",
                              index: 0,
                              type: "function",
                              function: {
                                name: "generate_image",
                                arguments: JSON.stringify({ prompt }),
                              },
                            },
                          ],
                        },
                        "tool_calls"
                      )
                    : completion({ content: "Finished." }, "stop");
                };
              },
            }),
          }
        );
        const protectedPaths = [credentialHome, directory];
        const options = {
          ...launch,
          imageRouteSettings: {
            provider: () => provider,
            catalogue: bundledModelCatalogue,
            providerHome: credentialHome,
            directory,
            ...(chatOwned && { chatOutputs }),
            request: async (init: RequestInit) => {
              original = init;
              operation = new Headers(init.headers).get(
                RetainedImageOperation.header
              );
              response = await transport.fetch("/images/generate", init);
              return response;
            },
          },
          resourcesPath: resources!,
          stateDirectory: path.join(root, `chat-${provider}`),
          cwd: workspace,
          workspace: {
            id: `fx-image-workspace-${provider}`,
            primary: { id: "primary", name: "Workspace", path: workspace },
            additionalReadRoots: [],
            protectedPaths: chatOwned
              ? [...protectedPaths, chatOutputs.root]
              : protectedPaths,
            launchProtectedPaths: protectedPaths,
            ...(chatOwned && { generatedOutputRoot: chatOutputs.root }),
          },
        };
        chat = await NativeAgentChat.start(options);
        const session = await chat.create();
        const accepted = await chat.submit(
          session,
          "fx-image",
          "Generate an image",
          "act"
        );
        const latest = await vi.waitFor(
          async () => {
            const observed = await chat!.observe(session);
            expect(observed.latest?.turnId).toBe(accepted.turnId);
            expect(["succeeded", "failed"]).toContain(observed.latest?.status);
            return observed.latest;
          },
          { timeout: 10_000 }
        );
        expect({ provider, latest }).toMatchObject({
          latest: { status: "succeeded" },
        });
        expect(operation).toEqual(expect.stringMatching(/^[a-f0-9]{32}$/));
        expect(response?.status).toBe(200);
        const request = execute.mock.calls.find(
          ([request]) => request.operationId === operation
        )?.[0];
        expect(request).toMatchObject({
          chat: true,
          provider,
          prompt,
          modelId: chatModel,
          bindingId: chatModel,
        });
        expect(request?.quality).toBeUndefined();
        expect(request?.size).toBeUndefined();
        expect(request?.background).toBeUndefined();
        for (const input of [
          { background: "transparent" },
          { background: "opaque" },
          { prompt: "\u0001".repeat(4096) },
          { prompt: "\ud800" },
          { prompt: "\u0085" },
        ] as const) {
          await expect(
            fx!.generate({
              ...request!,
              operationId: "16b66b62d0d9411f953b6de08cd21be6",
              signal: AbortSignal.timeout(1000),
              ...input,
            })
          ).resolves.toEqual({ kind: "unsupported" });
        }
        expect(String(original?.body)).not.toContain(providers[provider].key);
        expect(transcript[1]).toContain("image/png");
        const verifyReopenedFile = async (first: NativeAgentChat) => {
          const readOutput = async (
            worker: NativeAgentChat,
            attached: typeof session
          ) => {
            const { messages } = await worker.transcriptPage(attached);
            const preview = messages
              .flatMap(({ activity }) => activity ?? [])
              .find(({ title }) => title === "generate_image")?.output
              ?.generatedImage?.previewId;
            if (!preview) throw new Error("generated image preview missing");
            const receipt = worker.requireGeneratedImage(attached, preview);
            if (!receipt.sha256) throw new Error("chat output digest missing");
            return await chatOutputs.read(attached.id, {
              id: receipt.id,
              mediaType: receipt.mimeType,
              bytes: receipt.bytes,
              sha256: receipt.sha256,
            });
          };
          const saved = await readOutput(first, session);
          expect(saved.bytes).toEqual(Buffer.from(png, "base64"));
          expect(transcript[1]).toContain(saved.path);
          await first.close();
          const reopened = await NativeAgentChat.start(options);
          chat = reopened;
          const restored = await reopened.load(session.id);
          expect(await readOutput(reopened, restored)).toEqual(saved);
          expect(await fs.readdir(chatOutputs.directory(session.id))).toEqual([
            saved.fileName,
          ]);
        };
        const verifyRecents = async () => {
          const receipt = await transport.fetch("/images/generate", {
            ...original,
            signal: AbortSignal.timeout(10_000),
          });
          const saved = await receipt.json();
          expect(saved).toMatchObject({
            model_id: chatModel,
            provider_id: provider,
            stored_media: { media_type: "image/png" },
          });
          expect(transcript[1]).toContain(saved.stored_media.id);
        };
        if (chatOwned) await verifyReopenedFile(chat);
        else await verifyRecents();
        expect(upstream).toHaveBeenCalledTimes(dispatches + 1);
        const [target, , bodyBytes] = upstream.mock.calls[dispatches];
        expect(target).toBe(providers[provider].imageUrl);
        const chatBody = JSON.parse(bodyBytes.toString());
        expect(chatBody).toMatchObject({
          prompt,
          n: 1,
          ...(provider === "openrouter" && { model: chatModel }),
        });
        expect(chatBody).not.toHaveProperty("quality");
        expect(chatBody).not.toHaveProperty("size");
        expect(chatBody).not.toHaveProperty("providerOptions.openai.quality");
        await expectCompletedFx(
          directory,
          operation!,
          `${chatModel}@${provider}`
        );
        await chat.close();
        chat = undefined;
      }
      for (const { imageUrl } of Object.values(providers)) {
        expect(legacy.mock.calls.flat()).not.toContain(imageUrl);
      }
      expect(await media.list()).toHaveLength(2);
      expect(hostFailures).toEqual([]);
    } finally {
      await chat?.close();
      await daemon?.stop();
      host?.close();
      sidecar.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  45_000
);

async function stagePublishedFx(programs: string) {
  const manifest = createRequire(import.meta.url).resolve(
    "@grida/fx/package.json"
  );
  const sdk = path.join(programs, "fx-sdk");
  await fs.mkdir(sdk, { mode: 0o700 });
  await Promise.all([
    fs.copyFile(
      binary({ env: { GRIDA_FX_BIN: undefined } }),
      path.join(programs, "bin", "grida-fx")
    ),
    fs.writeFile(path.join(programs, "fx-version"), fxVersion + "\n"),
    fs.copyFile(manifest, path.join(sdk, "package.json")),
    fs.cp(path.join(path.dirname(manifest), "dist"), path.join(sdk, "dist"), {
      recursive: true,
    }),
  ]);
}

async function expectCompletedFx(
  directory: string,
  operation: string,
  route: string
) {
  const run = path.join(directory, ".fx", "host-calls", operation, "run");
  const observed = await fs.readFile(path.join(run, "events.jsonl"), "utf8");
  const events = observed
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events.filter(({ event }) => event === "run_started")).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ event: "run_finished", ok: true });
  expect(observed).toContain(route);
  for (const { key } of Object.values(providers)) {
    expect(observed).not.toContain(key);
  }
  expect(await fs.readFile(path.join(run, "outputs", "image.png"))).toEqual(
    Buffer.from(png, "base64")
  );
}

function completion(
  delta: object,
  finish_reason: "tool_calls" | "stop"
): Response {
  const frame = {
    id: "image-fixture",
    choices: [{ index: 0, delta, finish_reason }],
  };
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}
