// GRIDA-SEC-004 / GRIDA-SEC-014 — native media wiring with synthetic provider traffic.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { ImageClient } from "@grida/ai";
import { createMediaDaemon } from "@grida/ai-host/media-server";
import { ModelCatalogueStore } from "@grida/ai-host/model-catalogue";
import { MediaTransport } from "@grida/ai-host/media-transport";
import { bundledModelCatalogue } from "@grida/ai/catalogue";
import { AuthStore, MediaStore, SecretsStore } from "@grida/daemon/server";
import { DaemonTransport } from "@grida/daemon/transport";
import { ggContractFixture } from "../../../packages/grida-ai/src/testing/gg-contract";
import { ServicesSidecarNetwork } from "../services-sidecar-network";
import { binary, version as fxVersion } from "@grida/fx";
import { FxByokImage } from "./fx-byok-image";
import { FxChatMedia } from "./fx-chat-media";
import { FxImageCall } from "./fx-image-call";
import { desktopCommands } from "./desktop-commands";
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
    let chatMedia: FxChatMedia | undefined;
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
      const catalogue = new ModelCatalogueStore({
        directory: modelCatalogue,
        offline: true,
      });
      const openPanel = () =>
        FxByokImage.open({
          resourcesPath: fxResources,
          directory,
          providerHome: credentialHome,
          catalogue: () => catalogue.view(),
          network: async () => ({
            prepare: (target, headers) => (bytes) =>
              upstream(target, headers, bytes),
          }),
        });
      let fx = await openPanel();
      expect(fx).toBeDefined();
      const execute = vi.fn<FxImageCall["generate"]>((request) =>
        fx!.generate(request)
      );
      const execution = {
        generate: execute,
        allowsFallback: (id: string, signal: AbortSignal) =>
          fx!.allowsFallback(id, signal),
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
      const openDaemon = () =>
        createMediaDaemon({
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
      daemon = openDaemon();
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
      const panelRequest = execute.mock.calls[0][0];
      expect(panelRequest).toMatchObject({
        operationId: panelOperation,
        provider: "openrouter",
        modelId: panelModel,
        bindingId: panelModel,
        quality: "max",
      });
      // A previously selected provider ID must not fall through to a different
      // mapping. A missing binding is never permission to start a fresh call.
      for (const [bindingId, kind] of [
        ["fixture/old-selector", "refused"],
        [null, "uncertain"],
      ] as const) {
        await expect(
          fx!.generate({
            ...panelRequest,
            operationId: "3".repeat(32),
            bindingId,
            signal: AbortSignal.timeout(2000),
          })
        ).resolves.toMatchObject({ kind });
      }
      const digest = (bytes: Uint8Array) =>
        createHash("sha256").update(bytes).digest("hex");
      const original = digest(
        await fs.readFile(
          path.join(
            directory,
            ".fx",
            "host-calls",
            panelOperation,
            "run",
            "outputs",
            "image.png"
          )
        )
      );
      // Retire the binding after another call was planned, but before the
      // SDK reaches Main's final credential and destination check.
      const resolve = ImageClient.prototype.resolve;
      const refresh = vi
        .spyOn(ImageClient.prototype, "resolve")
        .mockImplementationOnce(async function (this: ImageClient, input) {
          const selected = await resolve.call(this, input);
          return {
            ...selected,
            async generate(args) {
              await retirePanel(modelCatalogue);
              await catalogue.start();
              return selected.generate(args);
            },
          };
        });
      try {
        await expect(
          fx!.generate({
            ...panelRequest,
            operationId: "4".repeat(32),
            signal: AbortSignal.timeout(10_000),
          })
        ).resolves.toEqual({ kind: "refused", code: "provider_unavailable" });
      } finally {
        refresh.mockRestore();
      }
      expect(catalogue.view().visual?.image[panelModel]).toBeUndefined();
      expect(upstream).toHaveBeenCalledOnce();
      // Reopen the original receipt after retirement without re-admission.
      await daemon.stop();
      fx = await openPanel();
      daemon = openDaemon();
      await daemon.start({ listen: false });
      await expect(
        transport.images.generate(input, "1".repeat(32))
      ).rejects.toThrow("explicit provider not available");
      const panel = await transport.images.generate(input, panelOperation);
      expect(panel.images[0]).toMatchObject({
        base64: png,
        media_type: "image/png",
      });
      const id = panel.images[0].stored_media?.id;
      expect(id).toBeDefined();
      expect(digest((await media.read(id!)).bytes)).toBe(original);
      expect(execute.mock.calls.at(-1)?.[0]).toMatchObject({
        operationId: panelOperation,
        bindingId: null,
      });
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
      await expect(
        fx!.generate({
          ...panelRequest,
          operationId: "2".repeat(32),
          signal: AbortSignal.timeout(2000),
        })
      ).resolves.toEqual({ kind: "refused", code: "provider_unavailable" });
      catalogue.dispose();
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

      for (const input of [
        { background: "transparent" },
        { background: "opaque" },
        { prompt: "\u0001".repeat(4096) },
        { prompt: "\ud800" },
        { prompt: "\u0085" },
      ] as const) {
        await expect(
          fx!.generate({
            ...panelRequest,
            operationId: "16b66b62d0d9411f953b6de08cd21be6",
            signal: AbortSignal.timeout(1000),
            ...input,
          })
        ).resolves.toEqual({ kind: "unsupported" });
      }
      expect(upstream).toHaveBeenCalledOnce();

      const panelExecutionAttempts = execute.mock.calls.length;
      for (const provider of ["openrouter", "vercel"] as const) {
        const inference = providers.vercel;
        const transcript: Record<string, unknown>[] = [];
        const prompt = `Blue square from ${provider} chat`;
        const dispatches = upstream.mock.calls.length;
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
                  transcript.push(JSON.parse(body.toString()));
                  if (transcript.length > 1)
                    return completion({ content: "Finished." }, "stop");
                  return completion(
                    {
                      tool_calls: [
                        {
                          id: "fixture-fx-image",
                          index: 0,
                          type: "function",
                          function: {
                            name: "exec_command",
                            arguments: JSON.stringify({
                              cmd: `grida-fx call image.generate --prompt '${prompt}' --live --json`,
                              access: "read_write",
                              yield_time_ms: 30_000,
                            }),
                          },
                        },
                      ],
                    },
                    "tool_calls"
                  );
                };
              },
            }),
          }
        );
        const protectedPaths = [credentialHome, directory, resources!];
        const start = async () => {
          chatMedia = await FxChatMedia.open({
            resourcesPath: fxResources,
            directory,
            providerHome: credentialHome,
            catalogue: bundledModelCatalogue,
            outputs: chatOutputs,
            network: async () => ({
              prepare: (target, headers) => (body) =>
                upstream(target, headers, body),
            }),
          });
          expect(chatMedia).toBeDefined();
          return NativeAgentChat.start({
            ...launch,
            imageRouteSettings: {
              provider: () => provider,
              catalogue: bundledModelCatalogue,
              providerHome: credentialHome,
              directory,
              chatOutputs,
              reviewChatGptImages: false,
              media: chatMedia,
            },
            resourcesPath: resources!,
            bundledCommands: desktopCommands(resources!),
            stateDirectory: path.join(root, `chat-${provider}`),
            cwd: workspace,
            workspace: {
              id: `fx-image-workspace-${provider}`,
              primary: { id: "primary", name: "Workspace", path: workspace },
              additionalReadRoots: [],
              allowScopedAccess: true,
              protectedPaths: [...protectedPaths, chatOutputs.root],
              launchProtectedPaths: protectedPaths,
              generatedOutputRoot: chatOutputs.root,
            },
          });
        };
        chat = await start();
        const session = await chat.create();
        const accepted = await chat.submit(
          session,
          "fx-image",
          "Generate an image",
          "act"
        );
        await vi.waitFor(
          async () => {
            const observed = await chat!.observe(session);
            expect(observed.latest).toMatchObject({
              turnId: accepted.turnId,
              status: "succeeded",
            });
          },
          { timeout: 10_000 }
        );
        expect(transcript).toHaveLength(2);
        const offered = transcript[0].tools as {
          function: {
            name: string;
            parameters?: { properties?: Record<string, unknown> };
          };
        }[];
        const names = offered.map(({ function: tool }) => tool.name);
        expect(names).toContain("exec_command");
        for (const { function: tool } of offered)
          expect(tool.parameters?.properties).not.toHaveProperty("background");

        async function readOutput(
          worker: NativeAgentChat,
          attached: typeof session
        ) {
          const { messages } = await worker.transcriptPage(attached);
          const row = messages
            .flatMap(({ activity }) => activity ?? [])
            .find(({ title }) => title === "exec_command");
          expect(row).toMatchObject({
            outcome: "succeeded",
            fxOperations: [
              {
                kind: "call",
                status: "ok",
                capability: "image.generate",
                provider,
                prompt,
              },
            ],
          });
          const [operation] = row!.fxOperations!;
          const [output] = operation.outputs!;
          expect(output).toMatchObject({ mediaType: "image/png" });
          const receipt = worker.requireGeneratedImage(
            attached,
            output.previewId!
          );
          if (!receipt.sha256) throw new Error("chat output digest missing");
          const saved = await chatOutputs.read(attached.id, {
            id: receipt.id,
            mediaType: receipt.mimeType,
            bytes: receipt.bytes,
            sha256: receipt.sha256,
          });
          return { operationId: operation.id, saved };
        }
        const first = await readOutput(chat, session);
        expect(first.saved.bytes).toEqual(Buffer.from(png, "base64"));
        expect(JSON.stringify(transcript[1].messages)).toContain(
          first.saved.path
        );
        await chat.close();
        chat = undefined;
        await chatMedia!.close();
        chatMedia = undefined;
        chat = await start();
        const restored = await chat.load(session.id);
        expect(await readOutput(chat, restored)).toEqual(first);
        expect(await fs.readdir(chatOutputs.directory(session.id))).toEqual([
          first.saved.fileName,
        ]);
        expect(transcript).toHaveLength(2);
        expect(execute).toHaveBeenCalledTimes(panelExecutionAttempts);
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

        await chat.close();
        chat = undefined;
        await chatMedia!.close();
        chatMedia = undefined;
      }
      for (const { imageUrl } of Object.values(providers)) {
        expect(legacy.mock.calls.flat()).not.toContain(imageUrl);
      }
      expect((await media.list()).map((item) => item.id)).toEqual([id]);
      expect(hostFailures).toEqual([]);
    } finally {
      await chat?.close();
      await chatMedia?.close();
      await daemon?.stop();
      host?.close();
      sidecar.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  45_000
);

async function retirePanel(directory: string) {
  const version = bundledModelCatalogue().version.replace(/\d+$/, (n) =>
    String(Number(n) + 1)
  );
  const models = JSON.stringify({
    $schema: "https://grida.co/schemas/ai-model-facts-v2.json",
    "text.catalog": {},
  });
  const agents = JSON.stringify({
    $schema: "https://grida.co/schemas/ai-agents-v2.json",
    agents: {},
  });
  const file = (value: string) => ({
    bytes: Buffer.byteLength(value),
    sha256: createHash("sha256").update(value).digest("hex"),
  });
  const manifest = JSON.stringify({
    schema_version: 2,
    version: "v" + version,
    files: { "models.json": file(models), "agents.json": file(agents) },
  });
  await fs.writeFile(
    path.join(directory, "catalogue-v2.json"),
    JSON.stringify({ version, manifest, models, agents })
  );
}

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
