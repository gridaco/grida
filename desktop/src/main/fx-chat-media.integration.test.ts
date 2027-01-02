// GRIDA-SEC-004 / GRIDA-SEC-014 — local FX with a synthetic provider and no paid traffic.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import type { Socket } from "node:net";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { bundledModelCatalogue } from "@grida/ai/catalogue";
import { ProviderCredentialStore } from "@grida/auth/providers";
import type { DesktopChatImageGenerationPreference } from "@grida/desktop-bridge";
import { stageDevBundledPrograms } from "../../scripts/bundled-programs.mjs";
import {
  FxChatCommand,
  FxChatJournal,
  FxReconciliationBusy,
  type FxCommandHooks,
} from "./fx-chat-command";
import { Fx } from "@grida/fx";
import { FxExtension } from "./fx-extension";
import { FxChatMedia } from "./fx-chat-media";
import { OPENROUTER_VIDEOS } from "./fx-chat-provider";
import { NativeChatOutputs } from "./native-chat-outputs";
import { NativeImageRoutes } from "./native-image-routes";
import type { NativeChatGptHost } from "./native-chatgpt-host";

vi.mock("@grida/ai/catalogue", async (original) => {
  const catalogue = await original<typeof import("@grida/ai/catalogue")>();
  return {
    ...catalogue,
    bundledModelCatalogue: vi.fn<typeof catalogue.bundledModelCatalogue>(
      catalogue.bundledModelCatalogue
    ),
  };
});
vi.mock("electron", () => ({ app: {} }));

const KEY = "synthetic-openrouter-media-key";
const VERCEL_KEY = "synthetic-unrelated-vercel-key";
const VERCEL_IMAGES = "https://ai-gateway.vercel.sh/v4/ai/image-model";
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPQiFoARAwQCgAd5gSJoVLBMgAAAABJRU5ErkJggg==";
const TRANSPARENT_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=";
// GIF89a, black and white one-pixel frames and a looping extension.
const GIF =
  "R0lGODlhAQABAIAAAAAAAP///yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAACAkQBACH5BAAKAAAALAAAAAABAAEAAAICTAEAOw==";

describe.runIf(process.platform === "darwin" || process.platform === "linux")(
  "Desktop chat with the staged FX SDK and engine",
  () => {
    let root: string;
    let resources: string;
    let directory: string;
    let providerHome: string;
    let keys: ProviderCredentialStore;
    let outputs: NativeChatOutputs;
    let mediaServices: FxChatMedia[];
    let video: Uint8Array<ArrayBuffer>;
    const submit =
      vi.fn<
        (url: string, body: Record<string, unknown>) => Promise<Response>
      >();
    const get =
      vi.fn<(url: string, signal: AbortSignal) => Promise<Response>>();

    beforeAll(async () => {
      resources = await fs.mkdtemp(
        path.join(await fs.realpath(tmpdir()), "grida-chat-media-resources-")
      );
      stageDevBundledPrograms(resources, process.platform, process.arch);
      video = new Uint8Array(
        await fs.readFile(
          new URL(
            "../../../editor/public/dummy/video/mp4/mp4-30s-5mb.mp4",
            import.meta.url
          )
        )
      );
    });

    afterAll(async () => {
      if (resources) await fs.rm(resources, { recursive: true, force: true });
    });

    beforeEach(async () => {
      mediaServices = [];
      root = await fs.mkdtemp(
        path.join(await fs.realpath(tmpdir()), "grida-chat-media-")
      );
      directory = path.join(root, "calls");
      providerHome = path.join(root, "credentials");
      await fs.mkdir(path.join(root, "project"));
      await fs.mkdir(providerHome, { mode: 0o700 });
      keys = new ProviderCredentialStore({ home: providerHome });
      await keys.set("openrouter", KEY);
      await keys.set("vercel", VERCEL_KEY);
      outputs = new NativeChatOutputs(path.join(root, "outputs"));
      submit.mockReset();
      get.mockReset();
    });

    afterEach(async () => {
      vi.mocked(bundledModelCatalogue).mockReset();
      await Promise.all(mediaServices.map((service) => service.close()));
      if (root) await fs.rm(root, { recursive: true, force: true });
    });

    async function worker(
      provider:
        | DesktopChatImageGenerationPreference
        | (() => DesktopChatImageGenerationPreference) = "openrouter",
      catalogue = bundledModelCatalogue,
      chatgptImages?: Parameters<typeof FxChatMedia.open>[0]["chatgptImages"],
      reviewChatGptImages = !!chatgptImages
    ) {
      const media = await FxChatMedia.open({
        resourcesPath: resources,
        directory,
        providerHome,
        catalogue,
        outputs,
        chatgptImages,
        network: async () => ({
          prepare(url, headers) {
            const key = url === VERCEL_IMAGES ? VERCEL_KEY : KEY;
            expect(headers.get("authorization")).toBe(`Bearer ${key}`);
            return async (body) => submit(url, JSON.parse(body.toString()));
          },
          async getOpenRouterVideo(url, headers, signal) {
            expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
            return get(url, signal);
          },
        }),
      });
      expect(media).toBeDefined();
      mediaServices.push(media!);
      return new NativeImageRoutes({
        provider: typeof provider === "function" ? provider : () => provider,
        catalogue,
        providerHome,
        directory,
        chatOutputs: outputs,
        media,
        reviewChatGptImages,
      });
    }

    function completeHostedVideo() {
      submit.mockImplementation(async (url) => {
        expect(url).toBe(OPENROUTER_VIDEOS);
        return Response.json({ id: "saved-job" }, { status: 202 });
      });
      get.mockImplementation(async (url) =>
        url.endsWith("/content?index=0")
          ? new Response(video, { headers: { "content-type": "video/mp4" } })
          : Response.json({
              id: "saved-job",
              status: "completed",
              usage: { cost: 0.5 },
            })
      );
    }

    const authored = { checkAuthoredImageTurn: async () => true };
    const imageCommand = (
      routes: NativeImageRoutes,
      scope: Parameters<NativeImageRoutes["openCommand"]>[0],
      hooks: Parameters<NativeImageRoutes["openCommand"]>[1] = authored
    ) => routes.openCommand(scope, hooks, undefined, true, true);
    const openRouter = "openai/gpt-image-2.6-sunburst@openrouter";
    const subscriptionRoute = "gpt-image-2@chatgpt-subscription";

    const subscriptionCommand = [
      "call",
      "image.generate",
      "--prompt",
      "A blue square",
      "--max-usd",
      "0",
      "--live",
      "--json",
    ];

    it("prefers subscription funding, approves one command per turn and recovers its retained PNG after sign-out", async () => {
      const selected = "a".repeat(64);
      let connected = true;
      const imageScope = async () => (connected ? selected : null);
      const generateImage = vi.fn<NativeChatGptHost["generateImage"]>(
        async () => ({
          status: "complete" as const,
          bytes: Buffer.from(PNG, "base64"),
        })
      );
      const host = () => ({ imageScope, generateImage });
      const automatic = await worker("auto", bundledModelCatalogue, host);
      const ready = await automatic.resolve(
        { sessionId: "subscription" },
        true,
        true,
        true
      );
      const routes = await worker(
        "chatgpt-subscription",
        bundledModelCatalogue,
        host
      );
      const withoutCommand = (await routes.resolve(
        { sessionId: "subscription" },
        true,
        false
      ))!;
      expect(withoutCommand).toMatchObject({ media: { video: true } });
      expect(
        await routes.hosted(FxChatMedia.routesMethod, 0, {
          sessionId: "subscription",
          imageBinding: withoutCommand.binding,
          capability: "video.generate",
        })
      ).toMatchObject({
        routes: expect.arrayContaining([
          expect.objectContaining({ route: "alibaba/wan-3.0@openrouter" }),
        ]),
      });
      const subscription = await routes.resolve(
        { sessionId: "subscription" },
        true,
        true,
        true
      );
      expect(subscription).toMatchObject({
        references: true,
        media: { video: true },
      });
      expect(subscription!.binding).not.toBe(ready!.binding);
      const scope = {
        sessionId: "subscription",
        turnId: "turn",
        callId: "call",
        toolCallId: "tool",
        imageBinding: subscription!.binding,
      };
      const first = (await imageCommand(routes, scope))!;
      const listed = await runCommand(first, ["nodes", "fx/image.generate@2"]);
      expect(listed).toContain(subscriptionRoute);
      expect(listed).toContain(openRouter);
      const second = (await imageCommand(routes, {
        ...scope,
        callId: "competing",
        toolCallId: "competing-tool",
      }))!;
      const runs = await Promise.allSettled([
        runCommand(first, subscriptionCommand),
        runCommand(second, subscriptionCommand),
      ]);
      await Promise.all([first.close(), second.close()]);
      expect(runs.filter(({ status }) => status === "fulfilled")).toHaveLength(
        1
      );
      expect(generateImage).toHaveBeenCalledExactlyOnceWith(
        selected,
        "A blue square",
        expect.any(AbortSignal),
        expect.any(Function)
      );
      expect(submit).not.toHaveBeenCalled();
      const winner =
        runs[0]?.status === "fulfilled"
          ? scope
          : {
              ...scope,
              callId: "competing",
              toolCallId: "competing-tool",
            };
      connected = false;
      const reopened = await worker(
        "chatgpt-subscription",
        bundledModelCatalogue,
        host
      );
      expect(
        await reopened.resolve({ sessionId: "subscription" }, true, true, true)
      ).toMatchObject({ media: { video: true } });
      const [receipt] = await reopened.recoverCommand(winner, "collect");
      expect(receipt).toMatchObject({
        status: "ok",
        capability: "image.generate",
        outputs: [{ name: "image", mediaType: "image/png" }],
      });
      expect(await fs.readFile(receipt!.outputs![0]!.path)).toEqual(
        Buffer.from(PNG, "base64")
      );
      expect(generateImage).toHaveBeenCalledTimes(1);
    }, 30_000);

    it("declines subscription workflows and an image without a current authored basis before transport", async () => {
      const generateImage = vi.fn<NativeChatGptHost["generateImage"]>();
      const routes = await worker(
        "chatgpt-subscription",
        bundledModelCatalogue,
        () => ({
          imageScope: async () => "a".repeat(64),
          generateImage,
        })
      );
      const sessionId = "subscription";
      const offer = await routes.resolve({ sessionId }, true, true, true);
      const scope = {
        sessionId,
        turnId: "turn",
        callId: "call",
        toolCallId: "tool",
        imageBinding: offer!.binding,
      };
      const checkAuthoredImageTurn = vi
        .fn<typeof authored.checkAuthoredImageTurn>()
        .mockResolvedValue(false);
      await fs.writeFile(
        path.join(root, "project", "poster.yaml"),
        [
          "fx: workflow/v1",
          "id: poster",
          "title: A compass poster",
          "steps:",
          "  draw:",
          "    uses: fx/image.generate@1",
          "    with: {prompt: A compass}",
          "outputs:",
          "  poster: ${{ steps.draw.outputs.image }}",
          "",
        ].join("\n")
      );
      const workflow = (await imageCommand(routes, scope, {
        checkAuthoredImageTurn,
      }))!;
      await expect(
        runCommand(workflow, ["run", "poster.yaml", "--live", "--no-view"])
      ).rejects.toThrow(/declined|denied|authorize/i);
      await workflow.close();
      expect(checkAuthoredImageTurn).not.toHaveBeenCalled();
      const cancelled = (await imageCommand(routes, scope, {
        checkAuthoredImageTurn,
      }))!;
      await expect(runCommand(cancelled, subscriptionCommand)).rejects.toThrow(
        "was not submitted"
      );
      await cancelled.close();
      expect(generateImage).not.toHaveBeenCalled();
    }, 30_000);

    it.each(["unavailable", "uncertain"] as const)(
      "retains a %s subscription outcome without resubmitting through another command",
      async (status) => {
        const generateImage = vi.fn<NativeChatGptHost["generateImage"]>(
          async () => ({ status })
        );
        const routes = await worker(
          "chatgpt-subscription",
          bundledModelCatalogue,
          () => ({
            imageScope: async () => "a".repeat(64),
            generateImage,
          })
        );
        const offer = await routes.resolve(
          { sessionId: "subscription" },
          true,
          true,
          true
        );
        const scope = {
          sessionId: "subscription",
          turnId: "turn",
          callId: "call",
          toolCallId: "tool",
          imageBinding: offer!.binding,
        };
        const session = (await imageCommand(routes, scope))!;
        await expect(runCommand(session, subscriptionCommand)).rejects.toThrow(
          /ChatGPT/
        );
        await session.close();
        expect(await routes.recoverCommand(scope, "collect")).toMatchObject([
          { status: status === "uncertain" ? "uncertain" : "failed" },
        ]);
        const repeat = (await imageCommand(routes, {
          ...scope,
          callId: "repeat",
          toolCallId: "repeat-tool",
        }))!;
        await expect(runCommand(repeat, subscriptionCommand)).rejects.toThrow(
          /declined|denied|authorize/i
        );
        await repeat.close();
        expect(generateImage).toHaveBeenCalledTimes(1);
      },
      30_000
    );

    it("offers per-operation Automatic routes and prevents switching funding after a subscription submission", async () => {
      const generateImage = vi.fn<NativeChatGptHost["generateImage"]>(
        async () => ({
          status: "uncertain",
        })
      );
      const routes = await worker("auto", bundledModelCatalogue, () => ({
        imageScope: async () => "a".repeat(64),
        generateImage,
      }));
      const sessionId = "automatic";
      const offer = await routes.resolve({ sessionId }, true, true, true);
      expect(offer).toMatchObject({ references: true, media: { video: true } });
      const scope = {
        sessionId,
        turnId: "turn",
        callId: "call",
        toolCallId: "tool",
        imageBinding: offer!.binding,
      };
      await fs.writeFile(
        path.join(root, "project", "poster.yaml"),
        [
          "fx: workflow/v1",
          "id: poster",
          "title: Workflow image",
          "steps:",
          "  draw:",
          "    uses: fx/image.generate@1",
          "    with: {prompt: Workflow image}",
          "outputs:",
          "  poster: ${{ steps.draw.outputs.image }}",
          "",
        ].join("\n")
      );
      const bare = [
        "call",
        "image.generate",
        "--prompt",
        "Bare shell image",
        "--live",
        "--json",
      ];
      const generic = (await routes.openCommand(
        scope,
        authored,
        undefined,
        true
      ))!;
      try {
        await expect(runCommand(generic, bare)).rejects.toThrow(
          "select an admitted route"
        );
      } finally {
        await generic.close();
      }
      const discovery = (await imageCommand(routes, scope))!;
      try {
        const listed = await runCommand(discovery, [
          "nodes",
          "fx/image.generate@2",
        ]);
        expect(listed).toContain(subscriptionRoute);
        expect(listed).toContain(openRouter);
        expect(listed).toContain("openai/gpt-image-2.6-sunburst@vercel");
      } finally {
        await discovery.close();
      }
      const first = (await imageCommand(routes, scope))!;
      try {
        await Promise.all([
          expect(runCommand(first, subscriptionCommand)).rejects.toThrow(
            /ChatGPT/
          ),
          expect(
            runCommand(first, ["run", "poster.yaml", "--live", "--no-view"])
          ).rejects.toThrow(/declined/i),
        ]);
      } finally {
        await first.close();
      }
      expect(routes.commandActivity(sessionId, "turn", "tool")).toMatchObject([
        { provider: "chatgpt-subscription", status: "uncertain" },
      ]);
      const alternate = [
        "call",
        "image.generate",
        "--prompt",
        "An amber square",
        "--route",
        openRouter,
        "--live",
        "--json",
      ];
      const blocked = (await imageCommand(routes, {
        ...scope,
        callId: "alternate",
        toolCallId: "alternate",
      }))!;
      try {
        await expect(runCommand(blocked, alternate)).rejects.toThrow(
          /declined/i
        );
      } finally {
        await blocked.close();
      }
      expect(submit).not.toHaveBeenCalled();
      submit.mockResolvedValueOnce(
        Response.json({ data: [{ b64_json: PNG }] })
      );
      const explicitScope = { ...scope, turnId: "new-turn" };
      const explicit = (await imageCommand(routes, explicitScope))!;
      try {
        expect(JSON.parse(await runCommand(explicit, alternate))).toMatchObject(
          {
            route: openRouter,
            status: "ok",
          }
        );
      } finally {
        await explicit.close();
      }
      expect(generateImage).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(generateImage).toHaveBeenCalledWith(
        "a".repeat(64),
        "A blue square",
        expect.any(AbortSignal),
        expect.any(Function)
      );
      submit.mockResolvedValueOnce(
        Response.json({ data: [{ b64_json: PNG }] })
      );
      const workflow = (await routes.openCommand(
        { ...scope, turnId: "workflow-turn" },
        authored,
        undefined,
        true,
        false,
        true
      ))!;
      try {
        await runCommand(workflow, [
          "run",
          "poster.yaml",
          "--live",
          "--no-view",
        ]);
      } finally {
        await workflow.close();
      }
      expect(submit).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ prompt: "Workflow image" })
      );
      expect(submit).toHaveBeenCalledTimes(2);
      expect(
        await routes.recoverCommand(explicitScope, "collect")
      ).toMatchObject([{ provider: "openrouter", status: "ok" }]);
      submit.mockResolvedValueOnce(
        Response.json({ data: [{ b64_json: GIF }] })
      );
      const gif = (await imageCommand(routes, {
        ...scope,
        turnId: "gif-turn",
      }))!;
      try {
        expect(
          JSON.parse(
            await runCommand(gif, [...alternate, "--output-format", "gif"])
          )
        ).toMatchObject({ route: openRouter, status: "ok" });
      } finally {
        await gif.close();
      }
      expect(
        routes.commandActivity(sessionId, "gif-turn", "tool")
      ).toMatchObject([
        { provider: "openrouter", outputs: [{ mediaType: "image/gif" }] },
      ]);
      expect(generateImage).toHaveBeenCalledTimes(1);
    }, 30_000);

    it.each([true, false])(
      "uses BYOK by default and offers the subscription override only when the preview is %s",
      async (preview) => {
        const imageScope = vi
          .fn<NativeChatGptHost["imageScope"]>()
          .mockResolvedValue("a".repeat(64));
        const generateImage = vi.fn<NativeChatGptHost["generateImage"]>(
          async () => ({
            status: "complete",
            bytes: Buffer.from(PNG, "base64"),
          })
        );
        const routes = await worker(
          preview ? "openrouter" : "auto",
          bundledModelCatalogue,
          () => ({ imageScope, generateImage }),
          preview
        );
        const sessionId = "byok";
        const offer = await routes.resolve({ sessionId }, true, true, true);
        const scope = {
          sessionId,
          turnId: "turn",
          toolCallId: "tool",
          callId: "call",
          imageBinding: offer!.binding,
        };
        const attached = (await imageCommand(routes, scope))!;
        submit.mockResolvedValueOnce(
          Response.json({ data: [{ b64_json: PNG }] })
        );
        try {
          const listed = await runCommand(attached, [
            "nodes",
            "fx/image.generate@2",
          ]);
          expect(listed).toContain(openRouter);
          expect(listed.includes(subscriptionRoute)).toBe(preview);
          expect(
            JSON.parse(
              await runCommand(attached, [
                "call",
                "image.generate",
                "--prompt",
                "A blue square",
                "--live",
                "--json",
              ])
            )
          ).toMatchObject({ route: openRouter, status: "ok" });
        } finally {
          await attached.close();
        }
        expect(submit).toHaveBeenCalledOnce();
        expect(generateImage).not.toHaveBeenCalled();

        const override = (await imageCommand(routes, {
          ...scope,
          turnId: "override",
        }))!;
        try {
          const selected = await runCommand(override, [
            ...subscriptionCommand,
            "--route",
            subscriptionRoute,
          ]).then(
            (stdout) => ({ result: JSON.parse(stdout) }),
            (error: Error) => ({ error: error.message })
          );
          const unsupported = { error: expect.stringMatching(/route/i) };
          expect(selected).toMatchObject(
            preview
              ? { result: { route: subscriptionRoute, status: "ok" } }
              : unsupported
          );
        } finally {
          await override.close();
        }
        expect(generateImage).toHaveBeenCalledTimes(preview ? 1 : 0);
        expect(imageScope.mock.calls.length > 0).toBe(preview);
        expect(submit).toHaveBeenCalledOnce();
      },
      30_000
    );

    it.each([null, "rotated"])(
      "refuses a captured subscription that is %s before dispatch",
      async (replacement) => {
        let connected: string | null = "a".repeat(64);
        const generateImage = vi.fn<NativeChatGptHost["generateImage"]>();
        const routes = await worker("auto", bundledModelCatalogue, () => ({
          imageScope: async () => connected,
          generateImage,
        }));
        const sessionId = "captured";
        const offer = await routes.resolve({ sessionId }, true, true, true);
        connected = replacement;
        const scope = {
          sessionId,
          turnId: "turn",
          toolCallId: "tool",
          callId: "call",
          imageBinding: offer!.binding,
        };
        const attached = (await imageCommand(routes, scope))!;
        try {
          await expect(
            runCommand(attached, subscriptionCommand)
          ).rejects.toThrow("was not submitted");
        } finally {
          await attached.close();
        }
        expect(routes.commandActivity(sessionId, "turn", "tool")).toMatchObject(
          [{ provider: "chatgpt-subscription", status: "failed" }]
        );
        expect(generateImage).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
      },
      30_000
    );

    const EDIT_PNG = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQcbsEAAGeAS3nC9h9AAAAAElFTkSuQmCC",
      "base64"
    );

    it("submits one exact subscription edit and recovers its original PNG without an account", async () => {
      const funding = "a".repeat(64);
      let ready = true;
      const editImage = vi.fn<NativeChatGptHost["editImage"]>(
        async (_scope, _prompt, _reference, _signal, check) => {
          await check?.();
          return { status: "complete", bytes: EDIT_PNG };
        }
      );
      const generateImage = vi.fn<NativeChatGptHost["generateImage"]>();
      const host = () => ({
        imageScope: async () => (ready ? funding : null),
        imageEditScope: async () => (ready ? funding : null),
        generateImage,
        editImage,
      });
      const routes = await worker("auto", bundledModelCatalogue, host);
      const sessionId = "reference";
      const offer = await routes.resolve({ sessionId }, true, true, true, true);
      expect(offer?.media?.edit).toBe(true);
      const scope = {
        sessionId,
        turnId: "turn",
        callId: "edit",
        toolCallId: "tool",
        imageBinding: offer!.binding,
      };
      const reference = Buffer.from(PNG, "base64");
      const request = {
        scope,
        prompt: "Replace only the square",
        reference: {
          kind: "attachment" as const,
          id: "input/reference",
          png: PNG,
          sha256: createHash("sha256").update(reference).digest("hex"),
        },
      };
      const reviewAttachment = vi.fn<
        NonNullable<Parameters<typeof routes.edit>[1]["reviewAttachment"]>
      >(async ({ signal }) => ({
        kind: "approved",
        signal,
        check: () => signal.throwIfAborted(),
        close: () => {},
      }));
      const signal = new AbortController().signal;
      const result = await routes.edit(
        request,
        { reviewAttachment },
        authored,
        signal
      );
      expect(result.kind).toBe("retained");
      expect(editImage).toHaveBeenCalledExactlyOnceWith(
        funding,
        request.prompt,
        reference,
        expect.any(AbortSignal),
        expect.any(Function)
      );
      expect(reviewAttachment).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          provider: "chatgpt-subscription",
          source: { kind: "attachment" },
        })
      );
      ready = false;
      const reopened = await worker("auto", bundledModelCatalogue, host);
      expect(await reopened.recoverEdit(scope, {}, signal)).toEqual(result);
      expect(await reopened.edit(request, {}, {}, signal)).toEqual(result);
      expect(routes.commandActivity(sessionId, "turn", "tool")).toMatchObject([
        {
          status: "ok",
          capability: "image.edit",
          provider: "chatgpt-subscription",
        },
      ]);
      const competing = (await imageCommand(routes, {
        ...scope,
        callId: "text-image",
        toolCallId: "other",
      }))!;
      try {
        await expect(
          runCommand(competing, subscriptionCommand)
        ).rejects.toThrow(/declined/i);
      } finally {
        await competing.close();
      }
      expect(generateImage).not.toHaveBeenCalled();
      expect(editImage).toHaveBeenCalledTimes(1);
    }, 35_000);

    it.each([
      { model: undefined, background: "auto", uncertain: false },
      { model: "openrouter", background: "transparent", uncertain: false },
      { model: undefined, background: "auto", uncertain: true },
      {
        model: "openai/gpt-image-2.6-flare@openrouter",
        background: "auto",
        uncertain: false,
      },
    ] as const)(
      "runs the exact reviewed BYOK attachment with model=$model, $background background and uncertain=$uncertain",
      async ({ model, background, uncertain }) => {
        const routes = await worker();
        const sessionId = "byok-attachment";
        const offer = await routes.resolve(
          { sessionId },
          true,
          true,
          false,
          true,
          true
        );
        expect(offer?.media?.referenceWorkflow).toBe(true);
        const scope = {
          sessionId,
          turnId: "turn",
          callId: "attachment",
          toolCallId: "tool",
          imageBinding: offer!.binding,
        };
        const signal = new AbortController().signal;
        const bytes = Buffer.from(PNG, "base64");
        const request = {
          scope,
          prompt: "Recolor this attachment",
          model,
          background,
          reference: {
            kind: "attachment" as const,
            id: "input/reference",
            png: PNG,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        };
        const reviewAttachment = vi.fn<
          NonNullable<Parameters<typeof routes.edit>[1]["reviewAttachment"]>
        >(async () => ({
          kind: "approved",
          signal,
          check: () => {},
          close: () => {},
        }));
        const authority = {
          checkReference: async () => true,
          reviewAttachment,
        };
        await expect(
          routes.edit(
            { ...request, model: "openai/gpt-image-2.6-flare@vercel" },
            authority,
            {},
            signal
          )
        ).resolves.toEqual({ kind: "unavailable" });
        expect(reviewAttachment).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
        submit.mockResolvedValue(
          uncertain
            ? new Response(null, { status: 503 })
            : Response.json({
                data: [
                  {
                    b64_json:
                      background === "transparent" ? TRANSPARENT_PNG : PNG,
                  },
                ],
              })
        );
        const result = await routes.edit(request, authority, {}, signal);
        expect(result).toMatchObject(
          uncertain
            ? { kind: "uncertain" }
            : { kind: "retained", mediaType: "image/png" }
        );
        if (uncertain) await keys.set("openrouter", "rotated-after-dispatch");
        const reopened = await worker("vercel");
        expect(
          await reopened.recoverEdit(
            { ...scope, turnId: "wrong-turn" },
            {},
            signal
          )
        ).toEqual({ kind: "unavailable" });
        expect(await reopened.recoverEdit(scope, {}, signal)).toEqual(result);
        expect(await reopened.edit(request, {}, {}, signal)).toEqual(result);
        const providerModel = model?.endsWith("@openrouter")
          ? model.split("@")[0]
          : "openai/gpt-image-2.6-sunburst";
        expect(reviewAttachment).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            model: providerModel,
            provider: "openrouter",
          })
        );
        expect(submit).toHaveBeenCalledExactlyOnceWith(
          "https://openrouter.ai/api/v1/images",
          expect.objectContaining({
            model: providerModel,
            prompt: request.prompt,
            ...(background === "transparent" && { background }),
            input_references: [
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64," + PNG },
              },
            ],
          })
        );
        expect(routes.commandActivity(sessionId, "turn", "tool")).toMatchObject(
          [
            {
              status: uncertain ? "uncertain" : "ok",
              kind: "call",
              provider: "openrouter",
              capability: "image.generate",
              prompt: request.prompt,
            },
          ]
        );
      }
    );

    it("releases an approved staged reference when the workflow is cancelled before dispatch", async () => {
      const routes = await worker();
      const sessionId = "cancel-before-reference-dispatch";
      const { binding } = (await routes.resolve(
        { sessionId },
        true,
        true,
        false,
        true,
        true
      ))!;
      const scope = {
        sessionId,
        turnId: "turn",
        callId: "attachment",
        toolCallId: "tool",
        imageBinding: binding,
      };
      const controller = new AbortController();
      const { signal } = controller;
      const cancelled = await routes.edit(
        {
          scope,
          prompt: "Recolor the approved PNG",
          reference: {
            kind: "attachment",
            id: "input/reference",
            png: PNG,
            sha256: createHash("sha256")
              .update(Buffer.from(PNG, "base64"))
              .digest("hex"),
          },
        },
        {
          checkReference: async () => true,
          reviewAttachment: async () => ({
            kind: "approved",
            signal,
            check: () => signal.throwIfAborted(),
            close: () => {},
          }),
        },
        { onActivity: () => controller.abort() },
        signal
      );
      expect(cancelled).toEqual({ kind: "unavailable" });
      expect(submit).not.toHaveBeenCalled();
      expect(routes.commandActivity(sessionId, "turn", "tool")).toMatchObject([
        { status: "failed" },
      ]);
      const files = await fs.readdir(path.join(directory, "chat-media"));
      expect(files.filter((file) => file.startsWith("image-edit-"))).toEqual(
        []
      );
    });

    it.each(["replace", "remove"])(
      "refuses private staged attachment bytes after %s",
      async (mutation) => {
        const routes = await worker();
        const sessionId = "byok-stage";
        const { binding } = (await routes.resolve({ sessionId }, true, true))!;
        const scope = {
          sessionId,
          turnId: "turn",
          callId: "attachment",
          toolCallId: "tool",
          imageBinding: binding,
        };
        const signal = new AbortController().signal;
        const journal = path.join(directory, "chat-media");
        const checkReference = vi.fn<() => Promise<boolean>>(async () => {
          const stage = (await fs.readdir(journal)).find((name) =>
            name.startsWith("image-edit-")
          );
          if (stage) {
            const staged = path.join(journal, stage, "reference.png");
            if (mutation === "replace") {
              const changed = Buffer.from(PNG, "base64");
              changed[changed.length - 1] ^= 1;
              await fs.writeFile(staged, changed);
            } else {
              await fs.rm(staged);
            }
          }
          return true;
        });
        expect(
          await routes.edit(
            {
              scope,
              prompt: "Recolor the original",
              reference: {
                kind: "attachment",
                id: "input/reference",
                png: PNG,
                sha256: createHash("sha256")
                  .update(Buffer.from(PNG, "base64"))
                  .digest("hex"),
              },
            },
            {
              checkReference,
              reviewAttachment: async () => ({
                kind: "approved",
                signal,
                check: () => {},
                close: () => {},
              }),
            },
            {},
            signal
          )
        ).toEqual({ kind: "unavailable" });
        expect(checkReference).toHaveBeenCalledTimes(3);
        expect(submit).not.toHaveBeenCalled();
        expect(routes.commandActivity(sessionId, "turn", "tool")).toMatchObject(
          [
            {
              status: "failed",
              capability: "image.generate",
              provider: "openrouter",
            },
          ]
        );
      }
    );

    it("requires the current exact reference again after reviewing a captured BYOK fallback", async () => {
      const host = () => ({
        imageScope: async () => null,
        imageEditScope: async () => "a".repeat(64),
        generateImage: vi.fn<NativeChatGptHost["generateImage"]>(),
        editImage: vi.fn<NativeChatGptHost["editImage"]>(),
      });
      const routes = await worker("auto", bundledModelCatalogue, host);
      const sessionId = "fallback-reference";
      const offer = await routes.resolve({ sessionId }, true, true, true, true);
      expect(offer?.media?.edit).toBe(true);
      const scope = {
        sessionId,
        turnId: "turn",
        callId: "edit",
        toolCallId: "tool",
        imageBinding: offer!.binding,
      };
      const request = {
        scope,
        prompt: "Edit the square",
        reference: {
          kind: "attachment" as const,
          id: "input/reference",
          png: PNG,
          sha256: createHash("sha256")
            .update(Buffer.from(PNG, "base64"))
            .digest("hex"),
        },
      };
      const signal = new AbortController().signal;
      const reviewAttachment = vi.fn<
        NonNullable<Parameters<typeof routes.edit>[1]["reviewAttachment"]>
      >(async () => ({
        kind: "approved",
        signal,
        check: () => {},
        close: () => {},
      }));
      const hooks = { checkAuthoredImageTurn: async () => false };
      const checkReference = vi
        .fn<() => Promise<boolean>>()
        .mockResolvedValue(false);
      expect(
        await routes.edit(
          request,
          { checkReference, reviewAttachment },
          hooks,
          signal
        )
      ).toEqual({ kind: "unavailable" });
      expect(reviewAttachment).not.toHaveBeenCalled();
      checkReference.mockClear().mockResolvedValueOnce(true);
      expect(
        await routes.edit(
          request,
          { checkReference, reviewAttachment },
          hooks,
          signal
        )
      ).toEqual({ kind: "unavailable" });
      expect(reviewAttachment).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ provider: "openrouter" })
      );
      expect(checkReference).toHaveBeenCalledTimes(2);
    });

    it("discovers a catalogue image route, generates a PNG and refuses unsupported GIF before dispatch", async () => {
      const routes = await worker();
      const sessionId = "catalogue-image";
      const offer = (await routes.resolve({ sessionId }, true, true, true))!;
      const command = (await imageCommand(routes, {
        sessionId,
        turnId: "turn",
        callId: "call",
        toolCallId: "tool",
        imageBinding: offer.binding,
      }))!;
      const model = "black-forest-labs/flux.2-pro";
      const route = `${model}@openrouter`;
      const prompt = "Make a copper square";
      const args = [
        "call",
        "image.generate",
        "--route",
        route,
        "--prompt",
        prompt,
        "--live",
        "--json",
      ];
      submit.mockResolvedValueOnce(
        Response.json({ data: [{ b64_json: PNG }] })
      );
      try {
        expect(
          await runCommand(command, ["nodes", "fx/image.generate@2"])
        ).toContain(route);
        const refusal = await runCommand(command, [
          ...args,
          "--output-format",
          "gif",
        ]).then(
          () => null,
          (error: Error) => JSON.parse(error.message)
        );
        expect(refusal).toMatchObject({
          status: "refused",
          route,
          artifact: null,
          error: { code: "invalid_input" },
        });
        expect(submit).not.toHaveBeenCalled();
        expect(JSON.parse(await runCommand(command, args))).toMatchObject({
          status: "ok",
          route,
          forecast: { low_usd: 0.03, high_usd: 0.03, unpriced_calls: 0 },
        });
      } finally {
        await command.close();
      }
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        "https://openrouter.ai/api/v1/images",
        expect.objectContaining({ model, prompt, n: 1 })
      );
      const [activity] = routes.commandActivity(sessionId, "turn", "tool");
      expect(activity).toMatchObject({
        status: "ok",
        provider: "openrouter",
        outputs: [{ name: "image", mediaType: "image/png" }],
      });
      expect(await fs.readFile(activity!.outputs![0]!.path)).toEqual(
        Buffer.from(PNG, "base64")
      );
    }, 20_000);

    it.each([
      { kind: "attachment", id: "input/reference" },
      { kind: "workspace", id: "workspace/reference", path: "reference.png" },
      { kind: "library", id: "e88dbc19-8d34-4ef4-9c64-9db495f8405c" },
    ] as const)(
      "sends the approved $kind PNG through the exact catalogue reference variant",
      async (reference) => {
        const canonical = "bfl/flux-2-pro";
        const referenceBinding = "black-forest-labs/flux.2-pro/edit";
        const snapshot = bundledModelCatalogue();
        const visual = snapshot.visual!;
        const model = visual.image[canonical]!;
        const binding = model.bindings.openrouter!;
        const catalogue = {
          ...snapshot,
          visual: {
            ...visual,
            image: {
              ...visual.image,
              [canonical]: {
                ...model,
                bindings: {
                  ...model.bindings,
                  openrouter: {
                    ...binding,
                    references: {
                      ...binding.references!,
                      id: referenceBinding,
                    },
                  },
                },
              },
            },
          },
        };
        const routes = await worker("openrouter", () => catalogue);
        const sessionId = `catalogue-${reference.kind}-reference`;
        const offer = (await routes.resolve(
          { sessionId },
          true,
          true,
          false,
          true,
          true
        ))!;
        expect(offer.media?.referenceWorkflow).toBe(true);
        const scope = {
          sessionId,
          turnId: "turn",
          callId: "edit",
          toolCallId: "tool",
          imageBinding: offer.binding,
        };
        const png = TRANSPARENT_PNG;
        const bytes = Buffer.from(png, "base64");
        const workspaceFile =
          reference.kind === "workspace"
            ? path.join(root, "project", reference.path)
            : undefined;
        if (workspaceFile) await fs.writeFile(workspaceFile, bytes);
        const checkReference = vi.fn<() => Promise<boolean>>(async () =>
          workspaceFile
            ? (await fs.readFile(workspaceFile)).equals(bytes)
            : true
        );
        const signal = new AbortController().signal;
        const checkApproval = vi.fn<() => void>();
        const review = vi.fn<
          NonNullable<Parameters<typeof routes.edit>[1]["reviewAttachment"]>
        >(async () => ({
          kind: "approved",
          signal,
          check: checkApproval,
          close: () => {},
        }));
        const prompt = "Recolor the reference square";
        submit.mockResolvedValueOnce(
          Response.json({ data: [{ b64_json: PNG }] })
        );
        const result = await routes.edit(
          {
            scope,
            prompt,
            model: canonical,
            background: "auto",
            reference: {
              ...reference,
              png,
              sha256: createHash("sha256").update(bytes).digest("hex"),
            },
          },
          {
            checkReference,
            libraryReference: reference.kind === "library",
            reviewAttachment: review,
            reviewWorkspace: review,
          },
          {},
          signal
        );
        expect(result).toMatchObject({
          kind: "retained",
          mediaType: "image/png",
        });
        expect(review.mock.calls).toEqual(
          reference.kind === "library"
            ? []
            : [
                [
                  {
                    model: canonical,
                    provider: "openrouter",
                    signal,
                    source:
                      reference.kind === "workspace"
                        ? { kind: reference.kind, path: reference.path }
                        : { kind: reference.kind },
                  },
                ],
              ]
        );
        const dispatch = submit.mock.invocationCallOrder[0]!;
        expect(checkReference.mock.invocationCallOrder.at(-1)!).toBeLessThan(
          dispatch
        );
        expect(
          checkApproval.mock.invocationCallOrder.some(
            (order) => order < dispatch
          )
        ).toBe(reference.kind !== "library");
        expect(submit).toHaveBeenCalledExactlyOnceWith(
          "https://openrouter.ai/api/v1/images",
          expect.objectContaining({
            model: referenceBinding,
            prompt,
            n: 1,
            input_references: [
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64," + png },
              },
            ],
          })
        );
      },
      20_000
    );

    it.each([
      { kind: "attachment", id: "input/reference" },
      { kind: "workspace", id: "workspace/reference", path: "reference.png" },
    ] as const)(
      "reviews the destination when the selected $kind uses a different provider",
      async (reference) => {
        const routes = await worker("vercel");
        const sessionId = `reference-destination-${reference.kind}`;
        const { binding } = (await routes.resolve(
          { sessionId },
          true,
          true,
          true,
          true,
          true
        ))!;
        const signal = new AbortController().signal;
        const review = vi.fn<
          NonNullable<Parameters<typeof routes.edit>[1]["reviewAttachment"]>
        >(async () => ({ kind: "declined" }));
        expect(
          await routes.edit(
            {
              scope: {
                sessionId,
                turnId: "turn",
                callId: "reference",
                toolCallId: "tool",
                imageBinding: binding,
              },
              prompt: "Recolor the selected PNG",
              reference: {
                ...reference,
                png: PNG,
                sha256: createHash("sha256")
                  .update(Buffer.from(PNG, "base64"))
                  .digest("hex"),
              },
            },
            {
              checkReference: async () => true,
              checkUserAuthorizedReference: async () => true,
              reviewAttachment: review,
              reviewWorkspace: review,
            },
            {},
            signal
          )
        ).toEqual({ kind: "reference_declined" });
        expect(review).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ provider: "openrouter", signal })
        );
        expect(submit).not.toHaveBeenCalled();
      }
    );

    it("refuses a directly supplied reference if the media preference changes before submission", async () => {
      let preference: DesktopChatImageGenerationPreference = "openrouter";
      const routes = await worker(() => preference);
      const sessionId = "direct-reference-preference-change";
      const { binding } = (await routes.resolve(
        { sessionId },
        true,
        true,
        false,
        true,
        true
      ))!;
      const signal = new AbortController().signal;
      const reviewAttachment = vi.fn<
        NonNullable<Parameters<typeof routes.edit>[1]["reviewAttachment"]>
      >(async () => ({ kind: "declined" }));
      const checkUserAuthorizedReference = vi
        .fn<() => Promise<boolean>>(async () => {
          preference = "vercel";
          return true;
        })
        .mockResolvedValueOnce(true);
      const result = await routes.edit(
        {
          scope: {
            sessionId,
            turnId: "turn",
            callId: "attachment",
            toolCallId: "tool",
            imageBinding: binding,
          },
          prompt: "Recolor the attached PNG",
          reference: {
            kind: "attachment",
            id: "input/reference",
            png: PNG,
            sha256: createHash("sha256")
              .update(Buffer.from(PNG, "base64"))
              .digest("hex"),
          },
        },
        {
          checkReference: async () => true,
          checkUserAuthorizedReference,
          reviewAttachment,
        },
        {},
        signal
      );
      expect(result).toEqual({ kind: "unavailable" });
      expect(checkUserAuthorizedReference).toHaveBeenCalledTimes(2);
      expect(reviewAttachment).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
    });

    it("refuses a declined or stale scoped edit and preserves uncertainty after dispatch", async () => {
      const editImage = vi
        .fn<NativeChatGptHost["editImage"]>()
        .mockResolvedValue({ status: "uncertain" });
      const host = () => ({
        imageScope: async () => null,
        imageEditScope: async () => "a".repeat(64),
        generateImage: vi.fn<NativeChatGptHost["generateImage"]>(),
        editImage,
      });
      const routes = await worker("auto", bundledModelCatalogue, host);
      const sessionId = "reference-without-generation";
      const offer = await routes.resolve({ sessionId }, true, true, true, true);
      expect(offer?.media?.edit).toBe(true);
      const scope = {
        sessionId,
        turnId: "turn",
        callId: "edit",
        toolCallId: "tool",
        imageBinding: offer!.binding,
      };
      const request = {
        scope,
        prompt: "Edit the square",
        reference: {
          kind: "attachment" as const,
          id: "input/reference",
          png: PNG,
          sha256: createHash("sha256")
            .update(Buffer.from(PNG, "base64"))
            .digest("hex"),
        },
      };
      const signal = new AbortController().signal;
      expect(
        await routes.edit(
          request,
          {
            reviewAttachment: async () => ({ kind: "declined" }),
          },
          authored,
          signal
        )
      ).toEqual({ kind: "reference_declined" });
      expect(
        await routes.edit(
          { ...request, scope: { ...scope, turnId: "stale" } },
          { libraryReference: true },
          {
            checkAuthoredImageTurn: async () => false,
          },
          signal
        )
      ).toEqual({ kind: "unavailable" });
      expect(editImage).not.toHaveBeenCalled();
      const library = {
        ...request,
        scope: { ...scope, turnId: "uncertain" },
        reference: {
          ...request.reference,
          kind: "library" as const,
          id: "e88dbc19-8d34-4ef4-9c64-9db495f8405c",
        },
      };
      expect(
        await routes.edit(library, { libraryReference: true }, authored, signal)
      ).toEqual({ kind: "uncertain" });
      const reopened = await worker("auto", bundledModelCatalogue, host);
      expect(await reopened.recoverEdit(library.scope, {}, signal)).toEqual({
        kind: "uncertain",
      });
      expect(
        await reopened.edit(
          library,
          { libraryReference: true },
          authored,
          signal
        )
      ).toEqual({ kind: "uncertain" });
      expect(editImage).toHaveBeenCalledTimes(1);
    }, 35_000);

    it("recaptures the original text-command binding when edit is also available", async () => {
      const host = () => ({
        imageScope: async () => "a".repeat(64),
        imageEditScope: async () => "b".repeat(64),
        generateImage: vi.fn<NativeChatGptHost["generateImage"]>(),
        editImage: vi.fn<NativeChatGptHost["editImage"]>(),
      });
      const sessionId = "cold-with-edit";
      const original = await worker("auto", bundledModelCatalogue, host);
      const offer = await original.resolve(
        { sessionId },
        true,
        true,
        true,
        true
      );
      const reopened = await worker("auto", bundledModelCatalogue, host);
      const attached = (await imageCommand(reopened, {
        sessionId,
        turnId: "turn",
        callId: "call",
        toolCallId: "tool",
        imageBinding: offer!.binding,
      }))!;
      try {
        const listed = await runCommand(attached, [
          "nodes",
          "fx/image.generate@2",
        ]);
        expect(listed).toContain(subscriptionRoute);
      } finally {
        await attached.close();
      }
    }, 15_000);

    it("cleans an abandoned image edit stage without touching another active process stage", async () => {
      const child = spawn(process.execPath, ["-e", ""]);
      const exited = child.pid!;
      await once(child, "exit");
      await worker();
      const root = path.join(directory, "chat-media");
      const hash = createHash("sha256").update("test-chat").digest("hex");
      const abandoned = path.join(root, `image-edit-${exited}-${hash}-XXXXXX`);
      const active = path.join(
        root,
        `image-edit-${process.pid}-${hash}-XXXXXX`
      );
      for (const dir of [abandoned, active]) {
        await fs.mkdir(dir, { mode: 0o700 });
        await fs.writeFile(path.join(dir, "reference.png"), PNG, {
          mode: 0o600,
        });
      }
      await worker();
      await expect(fs.access(abandoned)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(
        await fs.readFile(path.join(active, "reference.png"), "utf8")
      ).toBe(PNG);
    });

    async function runCommand(
      attachment: {
        connection: { socket: Socket; env: { GRIDA_FX_HOST: string } };
      },
      args: string[],
      program = path.join(resources, "bundled-programs/bin/grida-fx")
    ) {
      const child = spawn(program, args, {
        cwd: path.join(root, "project"),
        env: { PATH: process.env.PATH, ...attachment.connection.env },
        stdio: ["ignore", "pipe", "pipe", attachment.connection.socket],
      });
      const lines: Buffer[] = [];
      for (const stream of [child.stdout, child.stderr])
        stream!.on("data", (chunk: Buffer) => lines.push(chunk));
      return await new Promise<string>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) =>
          code === 0
            ? resolve(Buffer.concat(lines).toString())
            : reject(new Error(Buffer.concat(lines).toString()))
        );
      });
    }

    it("retains a WebP exported from a PNG route and reopens it offline", async () => {
      const routes = await worker();
      const sessionId = "cli-webp";
      const offer = (await routes.resolve({ sessionId }, true))!;
      const scope = {
        sessionId,
        turnId: "turn",
        callId: "operation",
        toolCallId: "tool",
        imageBinding: offer.binding,
      };
      submit.mockResolvedValueOnce(
        Response.json({ data: [{ b64_json: PNG }] })
      );
      const session = (await routes.openCommand(scope))!;
      try {
        const stdout = await runCommand(session, [
          "call",
          "image.generate",
          "--prompt",
          "A blue square",
          "--export-format",
          "webp",
          "--live",
          "--json",
        ]);
        const [activity] = routes.commandActivity(sessionId, "turn", "tool");
        expect(activity).toMatchObject({
          status: "ok",
          outputs: [{ name: "image", mediaType: "image/webp" }],
        });
        const file = activity!.outputs![0]!;
        expect(stdout).toContain(file.path);
        expect(path.extname(file.path)).toBe(".webp");
        const bytes = await fs.readFile(file.path);
        expect(bytes.subarray(8, 16).toString("ascii")).toBe("WEBPVP8L");
        const payload = submit.mock.calls[0]![1];
        expect(payload.output_format ?? "png").toBe("png");
        expect(payload).not.toHaveProperty("export");
      } finally {
        await session.close();
      }
      await keys.remove("openrouter");
      const reopened = await worker();
      expect(await reopened.recoverCommand(scope, "status")).toMatchObject([
        { status: "ok" },
      ]);
      expect(reopened.commandActivity(sessionId, "turn", "tool")).toEqual(
        routes.commandActivity(sessionId, "turn", "tool")
      );
      expect(submit).toHaveBeenCalledTimes(1);
    }, 30_000);

    it("returns a chat file through the ordinary CLI and reopens its receipt offline", async () => {
      const first = await worker();
      const sessionId = "cli-image";
      const offer = await first.resolve({ sessionId }, true);
      const scope = {
        sessionId,
        turnId: "turn",
        callId: "operation",
        toolCallId: "tool",
        imageBinding: offer!.binding,
      };
      submit.mockImplementation(async (_, body) => {
        expect(body).toMatchObject({
          model: "openai/gpt-image-2.6-sunburst",
          prompt: "A blue square",
        });
        expect(first.commandActivity(sessionId, "turn", "tool")).toEqual([
          expect.objectContaining({
            status: "accepted",
            capability: "image.generate",
            prompt: body.prompt,
          }),
        ]);
        return Response.json({ data: [{ b64_json: PNG }] });
      });
      const session = await first.openCommand(scope);
      expect(session).toBeDefined();
      try {
        const stdout = await runCommand(session!, [
          "call",
          "image.generate",
          "--prompt",
          "A blue square",
          "--live",
          "--json",
        ]);
        const [activity] = first.commandActivity(sessionId, "turn", "tool");
        expect(activity).toMatchObject({
          kind: "call",
          status: "ok",
          capability: "image.generate",
          prompt: "A blue square",
          outputs: [{ name: "image", mediaType: "image/png" }],
        });
        expect(stdout).toContain(activity!.outputs![0]!.path);
        expect(await fs.readFile(activity!.outputs![0]!.path)).toEqual(
          Buffer.from(PNG, "base64")
        );
      } finally {
        await session!.close();
      }
      const second = await worker();
      await keys.remove("openrouter");
      expect(second.commandActivity(sessionId, "turn", "tool")).toEqual(
        first.commandActivity(sessionId, "turn", "tool")
      );
      expect(await second.recoverCommand(scope, "status")).toMatchObject([
        { status: "ok" },
      ]);
      expect(
        await second.recoverCommand({ ...scope, sessionId: "other" }, "collect")
      ).toEqual([]);
      const [original] = second.commandActivity(sessionId, "turn", "tool");
      expect(
        await second.openCommandViewer(
          sessionId,
          "turn",
          "tool",
          original!.id,
          new AbortController().signal
        )
      ).toBeUndefined();
      expect(submit).toHaveBeenCalledTimes(1);
    }, 45_000);

    it("serves concurrent calls on one broker and retries explicit placement without charging again", async () => {
      const owner = await worker();
      const sessionId = "cli-concurrent";
      const offer = (await owner.resolve({ sessionId }, true))!;
      const scope = {
        sessionId,
        turnId: "turn",
        toolCallId: "tool",
        callId: "operation",
        imageBinding: offer.binding,
      };
      const bothDispatched = Promise.withResolvers<void>();
      submit.mockImplementation(async (_, body) => {
        if (submit.mock.calls.length === 2) bothDispatched.resolve();
        await bothDispatched.promise;
        return Response.json({
          data: [{ b64_json: body.output_format === "gif" ? GIF : PNG }],
        });
      });
      const session = await owner.openCommand(scope);
      try {
        const calls = await Promise.allSettled([
          runCommand(session!, [
            "call",
            "image.generate",
            "--prompt",
            "Square",
            "--live",
            "--json",
          ]),
          runCommand(session!, [
            "call",
            "image.generate",
            "--prompt",
            "Blink",
            "--output-format",
            "gif",
            "--out",
            "blink.gif",
            "--live",
            "--json",
          ]),
        ]);
        const failures = calls.flatMap((result) =>
          result.status === "rejected" ? [String(result.reason)] : []
        );
        expect({
          status: calls.map((call) => call.status),
          submissions: submit.mock.calls.length,
          failures,
        }).toEqual({
          status: ["fulfilled", "rejected"],
          submissions: 2,
          failures: [expect.stringMatching(/deliver|host/i)],
        });
      } finally {
        await session!.close();
      }
      expect(submit).toHaveBeenCalledTimes(2);
      const operations = owner.commandActivity(sessionId, "turn", "tool");
      expect(operations.some((row) => row.prompt === undefined)).toBe(true);
      for (const row of operations)
        expect(row.capability).toBe("image.generate");
      for (const row of operations.filter(
        (operation) => operation.prompt !== undefined
      )) {
        expect(row.prompt).toBe(
          row.outputs?.[0]?.mediaType === "image/gif" ? "Blink" : "Square"
        );
      }
      expect(operations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: "ok",
            outputs: [expect.objectContaining({ mediaType: "image/png" })],
          }),
          expect.objectContaining({
            status: "recoverable",
            placement: "pending",
            outputs: [expect.objectContaining({ mediaType: "image/gif" })],
          }),
        ])
      );
      const recovered = await worker();
      await keys.remove("openrouter");
      const placeFile = vi.fn<NonNullable<FxCommandHooks["placeFile"]>>(
        async (output, retained) => {
          expect(path.basename(output.requestedPath!)).toBe("blink.gif");
          const placed = path.join(root, "project", "blink.gif");
          const original = await outputs.read(sessionId, retained);
          expect(original.bytes).toEqual(Buffer.from(GIF, "base64"));
          await fs.writeFile(placed, original.bytes, { flag: "wx" });
          return placed;
        }
      );
      expect(
        (await recovered.recoverCommand(scope, "collect", { placeFile })).map(
          (r) => r.status
        )
      ).toEqual(["ok", "ok"]);
      await recovered.recoverCommand(scope, "collect", { placeFile });
      expect(placeFile).toHaveBeenCalledOnce();
      expect(submit).toHaveBeenCalledTimes(2);
      await recovered.forgetCommandActivity(sessionId);
      expect(recovered.commandActivity(sessionId, "turn", "tool")).toEqual([]);
      expect(await (await worker()).recoverCommand(scope, "collect")).toEqual(
        []
      );
    }, 45_000);

    it("admits only one generation when two Main owners race to launch the same exec", async () => {
      const first = await worker();
      const second = await worker();
      const sessionId = "cli-duplicate-launch";
      const { binding } = (await first.resolve({ sessionId }, true))!;
      const scope = {
        sessionId,
        turnId: "turn",
        callId: "exec",
        toolCallId: "tool",
        imageBinding: binding,
      };
      const captures = await Promise.all([
        first.openCommand(scope),
        second.openCommand(scope),
      ]);
      expect(captures.every(Boolean)).toBe(true);
      submit.mockImplementation(async () =>
        Response.json({ data: [{ b64_json: PNG }] })
      );
      try {
        const runs = await Promise.allSettled(
          captures.map((session) =>
            runCommand(session!, [
              "call",
              "image.generate",
              "--prompt",
              "One green card",
              "--live",
              "--json",
            ])
          )
        );
        expect(runs.filter((run) => run.status === "fulfilled")).toHaveLength(
          1
        );
        expect(runs.filter((run) => run.status === "rejected")).toHaveLength(1);
      } finally {
        await Promise.all(captures.map((session) => session!.close()));
      }
      const receipt = first.commandActivity(sessionId, "turn", "tool");
      expect(receipt).toMatchObject([
        { kind: "call", status: "ok", outputs: [{ mediaType: "image/png" }] },
      ]);
      expect(second.commandActivity(sessionId, "turn", "tool")).toEqual(
        receipt
      );
      expect(await second.openCommand(scope)).toBeUndefined();
      expect(await second.recoverCommand(scope, "collect")).toEqual(receipt);
      expect(await fs.readdir(outputs.directory(sessionId))).toHaveLength(1);
      expect(submit).toHaveBeenCalledTimes(1);
    }, 45_000);

    it("runs a named workflow and publishes its named output using the same binding", async () => {
      const owner = await worker();
      const sessionId = "cli-workflow";
      const offer = await owner.resolve({ sessionId }, true);
      const scope = {
        sessionId,
        turnId: "turn",
        callId: "operation",
        toolCallId: "tool",
        imageBinding: offer!.binding,
      };
      await fs.writeFile(
        path.join(root, "project", "poster.yaml"),
        [
          "fx: workflow/v1",
          "id: poster",
          "title: A compass poster",
          "steps:",
          "  draw:",
          "    uses: fx/image.generate@1",
          "    with: {prompt: A compass}",
          "outputs:",
          "  poster: ${{ steps.draw.outputs.image }}",
          "",
        ].join("\n")
      );
      submit.mockImplementation(async () =>
        Response.json({ data: [{ b64_json: PNG }] })
      );
      const session = await owner.openCommand(scope);
      try {
        await runCommand(session!, [
          "run",
          "poster.yaml",
          "--live",
          "--no-view",
        ]);
        expect(owner.commandActivity(sessionId, "turn", "tool")).toMatchObject([
          {
            kind: "workflow",
            status: "ok",
            outputs: [{ name: "poster", mediaType: "image/png" }],
          },
        ]);
      } finally {
        await session!.close();
      }
      const reopened = await worker("vercel", () => {
        throw new Error("Viewer cannot consult catalogue");
      });
      const activity = owner.commandActivity(sessionId, "turn", "tool")[0]!;
      const signal = AbortSignal.timeout(15_000);
      expect(
        await reopened.openCommandViewer(
          "other",
          "turn",
          "tool",
          activity.id,
          signal
        )
      ).toBeUndefined();
      const viewer = await reopened.openCommandViewer(
        sessionId,
        "turn",
        "tool",
        activity.id,
        signal
      );
      try {
        const view = await fetch(new URL("api/run", viewer!.url)).then((r) =>
          r.json()
        );
        expect(view).toMatchObject({
          kind: "fx-viewer-run-v1",
          workflow: { id: "poster" },
        });
        const artifact = view.artifacts.find(
          (file: { kind: string }) => file.kind === "image/png"
        );
        const response = await fetch(new URL(artifact.url, viewer!.url));
        expect(Buffer.from(await response.arrayBuffer())).toEqual(
          Buffer.from(PNG, "base64")
        );
      } finally {
        await viewer?.close();
      }
      expect(submit).toHaveBeenCalledTimes(1);
    }, 45_000);

    it.each([
      { output: "scalar", value: "Done" },
      { output: "file", value: "${{ steps.draw.outputs.image }}" },
    ])(
      "reconciles a $output workflow on command close and offline without automatic file placement",
      async ({ output, value }) => {
        const owner = await worker();
        const sessionId = `cli-workflow-${output}`;
        const { binding } = (await owner.resolve({ sessionId }, true))!;
        const scope = {
          sessionId,
          turnId: "turn",
          callId: "exec",
          toolCallId: "tool",
          imageBinding: binding,
        };
        await fs.writeFile(
          path.join(root, "project", "card.yaml"),
          [
            "fx: workflow/v1",
            "id: card",
            "title: A labelled card",
            "steps:",
            "  draw:",
            "    uses: fx/image.generate@1",
            "    with: {prompt: A green card}",
            "outputs:",
            `  card: ${value}`,
          ].join("\n")
        );
        submit.mockResolvedValueOnce(
          Response.json({ data: [{ b64_json: PNG }] })
        );
        const publish = vi.spyOn(outputs, "publishFile");
        const placeFile = vi.fn<NonNullable<FxCommandHooks["placeFile"]>>(
          async (output, retained) => {
            const file = await outputs.read(sessionId, retained);
            await fs.writeFile(output.requestedPath!, file.bytes, {
              flag: "wx",
            });
            return output.requestedPath!;
          }
        );
        const live = await owner.openCommand(scope, { placeFile });
        const hasFile = output === "file";
        const args = ["run", "card.yaml", "--live", "--no-view"];
        try {
          if (hasFile) {
            publish.mockRejectedValueOnce(
              new Error("local publication interrupted")
            );
            args.push("--deliver", "card=card.png");
          }
          const failure = await runCommand(live!, args).then(
            () => "",
            (error: Error) => error.message
          );
          expect(failure).toMatch(hasFile ? /deliver|host|publication/i : /^$/);
          await expect(
            owner.recoverCommand(scope, "collect", { placeFile })
          ).rejects.toBeInstanceOf(FxReconciliationBusy);
        } finally {
          await live!.close();
        }
        const expected = [
          { kind: "workflow", status: hasFile ? "recoverable" : "ok" },
        ];
        expect(owner.commandActivity(sessionId, "turn", "tool")).toMatchObject(
          expected
        );
        await keys.set("openrouter", "different-funding");
        const reopened = await worker("vercel", () => {
          throw new Error("offline");
        });
        expect(
          await reopened.recoverCommand(scope, "status", { placeFile })
        ).toMatchObject(expected);
        const [receipt] = reopened.commandActivity(sessionId, "turn", "tool");
        {
          using listen = vi.spyOn(FxChatCommand.prototype, "listen");
          const page = (callId: string, operationId: string) =>
            reopened.recoverCommand(
              { ...scope, callId },
              "status",
              { placeFile },
              undefined,
              operationId
            );
          await expect(page(scope.callId, receipt!.id)).resolves.toEqual([
            receipt,
          ]);
          await expect(page("another-command", receipt!.id)).resolves.toEqual(
            []
          );
          await expect(page(scope.callId, "0".repeat(32))).resolves.toEqual([]);
          expect(listen).not.toHaveBeenCalled();
        }
        expect(publish).toHaveBeenCalledTimes(hasFile ? 1 : 0);
        expect(placeFile).not.toHaveBeenCalled();
        expect(await fs.readdir(outputs.directory(sessionId))).toEqual([]);
        const activity = vi.fn<() => void>();
        if (hasFile) {
          const rejectPlacement: FxCommandHooks["placeFile"] = async () => {
            throw new Error("destination unavailable");
          };
          await reopened.recoverCommand(scope, "collect", {
            onActivity: activity,
            placeFile: rejectPlacement,
          });
          // The saved output and pending placement stay unchanged on a repeat.
          await reopened.recoverCommand(scope, "collect", {
            onActivity: activity,
            placeFile: rejectPlacement,
          });
        }
        expect(activity).toHaveBeenCalledTimes(hasFile ? 1 : 0);
        expect(
          await reopened.recoverCommand(scope, "collect", { placeFile })
        ).toMatchObject([{ kind: "workflow", status: "ok" }]);
        expect(placeFile).toHaveBeenCalledTimes(hasFile ? 1 : 0);
        expect(submit).toHaveBeenCalledTimes(1);
      },
      45_000
    );

    it("refreshes video-only CLI routes and collects the original job after restart", async () => {
      const catalogue = bundledModelCatalogue();
      const wan = "alibaba/wan-3.0";
      const omni = "google/gemini-omni-1.2-flash";
      let currentVideo: NonNullable<typeof catalogue.visual>["video"] = {
        [wan]: catalogue.visual!.video[wan]!,
      };
      const currentCatalogue = () => ({
        ...catalogue,
        visual: { image: {}, video: currentVideo },
      });
      const first = await worker("openrouter", currentCatalogue);
      const sessionId = "cli-video";
      expect(await first.resolve({ sessionId }, true)).toMatchObject({
        media: { image: false, video: true },
      });
      const offer = await first.resolve({ sessionId }, true, true);
      expect(offer).toMatchObject({
        references: false,
        media: { image: false, video: true },
      });
      const { binding } = offer!;
      const scope = {
        sessionId,
        turnId: "turn",
        toolCallId: "tool",
        callId: "operation",
        imageBinding: binding,
      };
      submit.mockImplementation(async (_url, body) => {
        expect(body).toMatchObject({
          model: "alibaba/wan-3.0",
          duration: 5,
          resolution: "720p",
        });
        return Response.json(
          { id: "synthetic-job", status: "pending" },
          { status: 202 }
        );
      });
      const collecting = Promise.withResolvers<void>();
      get.mockImplementationOnce(async (_url, signal) => {
        collecting.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
        throw signal.reason;
      });
      const live = await first.openCommand(scope);
      try {
        const routes = await runCommand(live!, ["nodes", "video.generate"]);
        expect(routes).toContain("alibaba/wan-3.0@openrouter");
        await expect(
          runCommand(live!, [
            "call",
            "image.generate",
            "--route",
            "openai/gpt-image-2.6-sunburst@openrouter",
            "--prompt",
            "A turning compass",
            "--live",
            "--json",
          ])
        ).rejects.toThrow(/route|binding|image\.generate/i);
        await expect(
          runCommand(live!, [
            "call",
            "image.generate",
            "--prompt",
            "A turning compass",
            "--live",
            "--json",
          ])
        ).rejects.toThrow(/route|binding|image\.generate/i);
        expect(submit).not.toHaveBeenCalled();
      } catch (error) {
        await live!.close();
        throw error;
      }
      const invocation = runCommand(live!, [
        "call",
        "video.generate",
        "--duration",
        "5",
        "--prompt",
        "A rotating compass",
        "--live",
        "--json",
      ]);
      try {
        await Promise.race([collecting.promise, invocation]);
      } finally {
        await live!.close();
      }
      await invocation.catch(() => undefined);
      currentVideo = { [omni]: catalogue.visual!.video[omni]! };
      const fresh = (await first.openCommand({
        ...scope,
        turnId: "next-turn",
        toolCallId: "next-tool",
        callId: "next-operation",
      }))!;
      try {
        const routes = await runCommand(fresh, ["nodes", "video.generate"]);
        expect(routes).toContain(`${omni}@openrouter`);
        expect(routes).not.toContain(`${wan}@openrouter`);
        expect(
          JSON.parse(
            await runCommand(fresh, [
              "call",
              "video.generate",
              "--prompt",
              "A folded paper boat",
              "--duration",
              "5",
              "--resolution",
              "720p",
              "--dry-run",
              "--json",
            ])
          )
        ).toMatchObject({
          status: "planned",
          route: `${omni}@openrouter`,
          forecast: { high_usd: 0.34752 },
        });
      } finally {
        await fresh.close();
      }
      const second = await worker("vercel", currentCatalogue);
      await keys.set("openrouter", "rotated");
      await expect
        .poll(
          async () =>
            (await second.recoverCommand(scope, "collect"))[0]?.status,
          { timeout: 10_000 }
        )
        .toBe("recoverable");
      expect(get).toHaveBeenCalledTimes(1);
      await keys.set("openrouter", KEY);
      get.mockImplementation(async (url) =>
        url.endsWith("/content?index=0")
          ? new Response(video, { headers: { "content-type": "video/mp4" } })
          : Response.json({
              id: "synthetic-job",
              status: "completed",
              usage: { cost: 0.5 },
            })
      );
      const [{ id }] = second.commandActivity(sessionId, "turn", "tool");
      expect(
        second.callScope("other-chat", "turn", "tool", id)
      ).toBeUndefined();
      expect(
        second.callScope(sessionId, "turn", "another-command", id)
      ).toBeUndefined();
      const saved = second.callScope(sessionId, "turn", "tool", id);
      expect(saved).toEqual(scope);
      expect(
        await second.recoverCommand(
          saved!,
          "collect",
          {},
          undefined,
          "0".repeat(32)
        )
      ).toMatchObject([{ status: "recoverable" }]);
      expect(get).toHaveBeenCalledTimes(1);
      const collected = await second.recoverCommand(
        saved!,
        "collect",
        {},
        undefined,
        id
      );
      expect(collected).toMatchObject([
        { id, status: "ok", outputs: [{ mediaType: "video/mp4" }] },
      ]);
      const [file] = collected[0]!.outputs!;
      expect(await fs.readFile(file!.path)).toEqual(Buffer.from(video));
      expect(
        await second.recoverCommand(saved!, "collect", {}, undefined, id)
      ).toEqual(collected);
      expect(get.mock.calls.map(([url]) => url)).toEqual([
        `${OPENROUTER_VIDEOS}/synthetic-job`,
        `${OPENROUTER_VIDEOS}/synthetic-job`,
        `${OPENROUTER_VIDEOS}/synthetic-job/content?index=0`,
      ]);
      expect(await fs.readdir(outputs.directory(sessionId))).toHaveLength(1);
      expect(submit).toHaveBeenCalledTimes(1);
    }, 45_000);

    it("requires consent to every exact reference transfer before provider dispatch", async () => {
      const owner = await worker();
      const sessionId = "cli-reference";
      const { binding } = (await owner.resolve({ sessionId }, true))!;
      const project = path.join(root, "project");
      await fs.writeFile(
        path.join(project, "ref.png"),
        Buffer.from(PNG, "base64")
      );
      await fs.writeFile(
        path.join(project, "reference.yaml"),
        [
          "fx: workflow/v1",
          "id: reference",
          "title: Draw with a reference",
          "inputs:",
          "  ref: { type: file, default: ./ref.png }",
          "steps:",
          "  draw:",
          "    uses: fx/image.generate@1",
          "    with:",
          "      prompt: A compass",
          "      references: ['${{ inputs.ref }}']",
          "outputs:",
          "  poster: ${{ steps.draw.outputs.image }}",
          "",
        ].join("\n")
      );
      submit.mockImplementation(async (_, body) => {
        expect(body).toMatchObject({
          input_references: [
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64," + PNG },
            },
          ],
        });
        return Response.json({ data: [{ b64_json: PNG }] });
      });
      for (const decision of ["decline", "rotate", "approve"] as const) {
        await keys.set("openrouter", KEY);
        const scope = {
          sessionId,
          turnId: "turn",
          callId: "operation-" + decision,
          toolCallId: "tool-" + decision,
          imageBinding: binding,
        };
        const confirm = vi.fn<NonNullable<FxCommandHooks["authorizeFiles"]>>(
          async (transfer, route) => {
            expect(transfer.files).toMatchObject([
              { kind: "image/png", size: Buffer.from(PNG, "base64").length },
            ]);
            expect(route).toEqual({
              provider: "openrouter",
              model: "openai/gpt-image-2.6-sunburst",
            });
            expect(submit).not.toHaveBeenCalled();
            if (decision === "rotate")
              await keys.set("openrouter", "replaced-after-consent");
            return decision !== "decline";
          }
        );
        const attached = await owner.openCommand(scope, {
          authorizeFiles: confirm,
        });
        try {
          const run = runCommand(attached!, [
            "run",
            "reference.yaml",
            "--live",
            "--no-view",
          ]);
          const failure = await run.then(
            () => undefined,
            (error: Error) => error.message
          );
          expect(failure === undefined).toBe(decision === "approve");
        } finally {
          await attached!.close();
        }
        expect(confirm).toHaveBeenCalledOnce();
      }
      expect(submit).toHaveBeenCalledOnce();
    }, 45_000);

    it("rediscovers image formats only under the owning chat's hosted binding", async () => {
      const sessionId = "restored-binding";
      const original = await worker();
      const { binding } = (await original.resolve({ sessionId }, true))!;
      original.close();
      const restored = await worker();
      try {
        const list = (sessionId: string) =>
          restored.hosted(FxChatMedia.routesMethod, 1, {
            imageBinding: binding,
            sessionId,
            capability: "image.generate",
          });
        expect(await list("another-chat")).toEqual({ routes: [] });
        expect(await list(sessionId)).toMatchObject({
          routes: expect.arrayContaining([
            expect.objectContaining({
              route: "openai/gpt-image-2.6-sunburst@openrouter",
              formats: ["png", "gif"],
            }),
          ]),
        });
        expect(submit).not.toHaveBeenCalled();
      } finally {
        restored.close();
      }
    });

    it.each(["status", "deliver"] as const)(
      "bounds a stalled SDK %s subprocess and admits no duplicate",
      async (verb) => {
        await using cleanup = new AsyncDisposableStack();
        const journal = await FxChatJournal.open(root);
        cleanup.defer(() => journal.db.close());
        const fixture = path.join(root, "stalled-fx");
        const observed = path.join(root, "observed");
        const release = path.join(root, "release");
        const done = path.join(root, "done");
        await fs.writeFile(
          fixture,
          `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(observed)}, process.pid + "\\n");
setTimeout(() => process.exit(1), 10_000).unref();
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(release)})) {
    clearInterval(timer);
    fs.writeFileSync(${JSON.stringify(done)}, "done");
    process.exitCode = 1;
  }
}, 20);`,
          { mode: 0o700 }
        );
        const session = await new Fx({
          host: {
            directory: root,
            authority: "reconciliation-fixture",
            env: { GRIDA_FX_BIN: fixture },
          },
        }).listen({ authorize: async () => null });
        cleanup.defer(() => session.close());
        const abort = new AbortController();
        const id = "a".repeat(32);
        try {
          const first = journal.operation(session, verb, id, abort.signal);
          await expect
            .poll(async () => fs.readFile(observed, "utf8").catch(() => ""))
            .toMatch(/^[0-9]+\n$/);
          abort.abort();
          await expect(first).rejects.toMatchObject({ name: "AbortError" });
          await expect(
            journal.operation(session, verb, id, new AbortController().signal)
          ).rejects.toThrow("fx_chat_reconciliation_busy");
          expect(
            (await fs.readFile(observed, "utf8")).trim().split("\n")
          ).toHaveLength(1);
        } finally {
          await fs.writeFile(release, "");
          await expect
            .poll(() => fs.readFile(done, "utf8").catch(() => ""))
            .toBe("done");
        }
      }
    );

    it.each([false, true])(
      "forcibly stops an inspector that ignores graceful shutdown (session close fails: %s)",
      async (rejectClose) => {
        await using cleanup = new AsyncDisposableStack();
        const fixture = path.join(root, "stuck-inspector");
        const pidFile = path.join(root, "inspector-pid");
        await fs.writeFile(
          fixture,
          `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on("SIGTERM",()=>{});
console.log("http://127.0.0.1:9876/r/"+"a".repeat(64)+"/");
setInterval(()=>{},1000);`,
          { mode: 0o700 }
        );
        const session = await new Fx({
          host: { directory: root, authority: "inspector-fixture" },
        }).listen({ authorize: async () => null });
        cleanup.defer(() => session.close());
        const viewer = await FxExtension.viewOperation(
          fixture,
          root,
          {
            connect: () => session.connect(),
            close: async () => {
              await session.close();
              if (rejectClose) throw new Error("session cleanup failed");
            },
          },
          "a".repeat(32),
          new AbortController().signal
        );
        const pid = Number(await fs.readFile(pidFile, "utf8"));
        cleanup.defer(() => {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* already stopped */
          }
        });
        const closeError = await viewer.close().then(
          () => undefined,
          (error: Error) => error.message
        );
        expect(closeError).toBe(
          rejectClose ? "session cleanup failed" : undefined
        );
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      }
    );
    it("reattaches an ordinary shell after key rotation and denies paid calls under its old binding", async () => {
      const owner = await worker();
      const sessionId = "rotated-shell";
      const { binding } = (await owner.resolve({ sessionId }, true, true))!;
      await keys.set("openrouter", "different-funding");
      const reopened = await worker();
      for (const [index, routes] of [owner, reopened].entries()) {
        const scope = {
          sessionId,
          turnId: "turn",
          toolCallId: `shell-${index}`,
          callId: "operation",
          imageBinding: binding,
        };
        const shell = await routes.openCommand(scope);
        try {
          expect(
            await runCommand(shell!, ["-c", "printf '%s' ordinary"], "/bin/sh")
          ).toBe("ordinary");
          await expect(
            runCommand(shell!, [
              "call",
              "image.generate",
              "--prompt",
              "example",
              "--live",
              "--json",
            ])
          ).rejects.toThrow(/route|host|funding|binding|refused/i);
        } finally {
          await shell?.close();
        }
      }
      expect(submit).not.toHaveBeenCalled();
    });

    it("restores a video-only hosted binding and defaults to its available route", async () => {
      const catalogue = bundledModelCatalogue();
      const wan = "alibaba/wan-3.0";
      const videoOnly = () => ({
        ...catalogue,
        visual: { image: {}, video: { [wan]: catalogue.visual!.video[wan]! } },
      });
      const sessionId = "hosted-video-only";
      const first = await worker("vercel", videoOnly);
      const { binding } = (await first.resolve({ sessionId }, true))!;
      const restored = await worker("vercel", videoOnly);
      const args = { sessionId, imageBinding: binding };
      expect(
        await restored.hosted(FxChatMedia.routesMethod, 1, args)
      ).toMatchObject({ routes: [{ route: wan + "@openrouter" }] });
      expect(
        await restored.hosted(FxChatMedia.routesMethod, 2, {
          ...args,
          capability: "image.generate",
        })
      ).toEqual({ routes: [] });
      completeHostedVideo();
      expect(
        await restored.hosted(FxChatMedia.videoMethod, 3, {
          ...args,
          callId: "video",
          prompt: "Video",
        })
      ).toMatchObject({ kind: "retained", mediaType: "video/mp4" });
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        OPENROUTER_VIDEOS,
        expect.objectContaining({ model: wan })
      );
    });

    it("updates the hosted video fallback when a route becomes available", async () => {
      const catalogue = bundledModelCatalogue();
      const wan = "alibaba/wan-3.0";
      let includeVideo = false;
      const routes = await worker("vercel", (): typeof catalogue => ({
        ...catalogue,
        visual: {
          ...catalogue.visual!,
          video: includeVideo ? { [wan]: catalogue.visual!.video[wan]! } : {},
        },
      }));
      const sessionId = "video-catalogue-refresh";
      const first = (await routes.resolve({ sessionId }, true))!;
      expect(first.media?.video).toBe(false);
      includeVideo = true;
      expect(
        await routes.resolve({ sessionId, binding: first.binding }, true)
      ).toMatchObject({ binding: first.binding, media: { video: true } });

      completeHostedVideo();
      await expect(
        routes.hosted(FxChatMedia.videoMethod, 1, {
          sessionId,
          imageBinding: first.binding,
          callId: "video",
          prompt: "A blue paper kite",
        })
      ).resolves.toMatchObject({ kind: "retained", mediaType: "video/mp4" });
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        OPENROUTER_VIDEOS,
        expect.objectContaining({ model: wan })
      );
    });

    it("uses the admitted runtime catalogue for an FX PNG request", async () => {
      const live = bundledModelCatalogue();
      const old = { ...live, visual: { ...live.visual!, image: {} } };
      await vi.mocked(bundledModelCatalogue).withImplementation(
        () => old,
        async () => {
          const owner = await worker("openrouter", () => live);
          const sessionId = "updated-catalogue";
          const { binding } = (await owner.resolve({ sessionId }, true))!;
          submit.mockResolvedValue(
            Response.json({
              data: [
                {
                  b64_json: TRANSPARENT_PNG,
                },
              ],
            })
          );
          const command = (await owner.openCommand({
            sessionId,
            turnId: "turn",
            callId: "image",
            toolCallId: "tool",
            imageBinding: binding,
          }))!;
          try {
            expect(
              JSON.parse(
                await runCommand(command, [
                  "call",
                  "image.generate",
                  "--prompt",
                  "Blue",
                  "--background",
                  "transparent",
                  "--live",
                  "--json",
                ])
              )
            ).toMatchObject({ status: "ok", route: openRouter });
          } finally {
            await command.close();
          }
          expect(submit.mock.calls[0]?.[1]).toMatchObject({
            background: "transparent",
          });
        }
      );
    });

    it("keeps a hosted video output-capacity refusal terminal across recovery", async () => {
      const owner = await worker();
      const sessionId = "full-chat-output";
      const { binding } = (await owner.resolve({ sessionId }, true))!;
      const input = {
        sessionId,
        imageBinding: binding,
        callId: "video",
        prompt: "A blue lantern turning",
      };
      const refused = { kind: "chat_output_unavailable" };
      const capacity = vi.spyOn(outputs, "checkCapacity");
      capacity.mockRejectedValueOnce(new Error("private storage detail"));
      expect(await owner.hosted(FxChatMedia.videoMethod, 1, input)).toEqual(
        refused
      );
      capacity.mockRestore();
      const reopened = await worker();
      expect(
        await reopened.hosted(FxChatMedia.recoverMethod, 2, {
          ...input,
          capability: "video.generate",
        })
      ).toEqual(refused);
      expect(await reopened.hosted(FxChatMedia.videoMethod, 3, input)).toEqual(
        refused
      );
      expect(submit).not.toHaveBeenCalled();
      completeHostedVideo();
      expect(
        await reopened.hosted(FxChatMedia.videoMethod, 4, {
          ...input,
          callId: "retry",
        })
      ).toMatchObject({ kind: "retained", mediaType: "video/mp4" });
      expect(submit).toHaveBeenCalledOnce();
    });

    it("retries a hosted video call after cancellation during preparation", async () => {
      const owner = await worker();
      const sessionId = "cancel-before-start";
      const { binding } = (await owner.resolve({ sessionId }, true))!;
      const input = {
        sessionId,
        imageBinding: binding,
        callId: "video",
        prompt: "A blue lantern turning",
      };
      const check = vi.spyOn(outputs, "checkCapacity");
      check.mockImplementationOnce(async () => owner.cancel(1));
      await owner.hosted(FxChatMedia.videoMethod, 1, input);
      check.mockRestore();
      expect(submit).not.toHaveBeenCalled();
      completeHostedVideo();
      const reopened = await worker();
      expect(
        await reopened.hosted(FxChatMedia.videoMethod, 2, input)
      ).toMatchObject({ kind: "retained", mediaType: "video/mp4" });
      expect(
        await owner.hosted(FxChatMedia.videoMethod, 3, input)
      ).toMatchObject({ kind: "retained", mediaType: "video/mp4" });
      expect(submit).toHaveBeenCalledOnce();
    });

    it("does not start a hosted video if media is switched off during preparation", async () => {
      let preference: DesktopChatImageGenerationPreference = "openrouter";
      const owner = await worker(() => preference);
      const sessionId = "disable-media-before-start";
      const { binding } = (await owner.resolve({ sessionId }, true))!;
      const input = {
        sessionId,
        imageBinding: binding,
        callId: "video",
        prompt: "A blue lantern turning",
      };
      const check = vi.spyOn(outputs, "checkCapacity");
      check.mockImplementationOnce(async () => {
        preference = null;
      });
      expect(await owner.hosted(FxChatMedia.videoMethod, 1, input)).toEqual({
        kind: "unavailable",
      });
      check.mockRestore();
      expect(submit).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();

      preference = "openrouter";
      completeHostedVideo();
      const result = await owner.hosted(FxChatMedia.videoMethod, 2, input);
      expect(result).toMatchObject({
        kind: "retained",
        mediaType: "video/mp4",
      });
      preference = null;
      expect(
        await owner.hosted(FxChatMedia.recoverMethod, 3, {
          ...input,
          capability: "video.generate",
        })
      ).toEqual(result);
      expect(submit).toHaveBeenCalledOnce();
    });

    it("collects one accepted video after worker replacement and retries local publication only", async () => {
      submit.mockImplementation(async (url, body) => {
        expect(url).toBe(OPENROUTER_VIDEOS);
        expect(body).toMatchObject({
          model: "alibaba/wan-3.0",
          duration: 5,
          resolution: "720p",
        });
        return Response.json(
          { id: "synthetic-job", status: "pending" },
          { status: 202 }
        );
      });
      const started = Promise.withResolvers<void>();
      get.mockImplementationOnce(async (_url, signal) => {
        started.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
        throw signal.reason;
      });
      const first = await worker();
      const scope = await first.resolve({ sessionId: "chat-video" }, true);
      const base = {
        sessionId: "chat-video",
        imageBinding: scope!.binding,
        callId: "video",
      };
      const generating = first.hosted(FxChatMedia.videoMethod, 1, {
        ...base,
        prompt: "A turning paper lantern",
        model: "WAN",
        duration: 5,
      });
      await Promise.race([
        started.promise,
        generating.then((reply) => {
          throw new Error(
            `Video did not reach collection: ${JSON.stringify(reply)}`
          );
        }),
      ]);
      first.close();
      await generating;

      const second = await worker("vercel", () => {
        throw new Error("The live catalogue is unavailable");
      });
      const original = { ...base, capability: "video.generate" };
      await keys.set("openrouter", "rotated-key");
      expect(
        await second.hosted(FxChatMedia.recoverMethod, 1, original)
      ).toMatchObject({ kind: "pending" });
      expect(get).toHaveBeenCalledTimes(1);
      await keys.set("openrouter", KEY);
      get.mockImplementation(async (url) =>
        url.endsWith("/content?index=0")
          ? new Response(video, { headers: { "content-type": "video/mp4" } })
          : Response.json({
              id: "synthetic-job",
              status: "completed",
              usage: { cost: 0.5 },
            })
      );
      const save = vi
        .spyOn(outputs, "publishFile")
        .mockRejectedValueOnce(new Error("synthetic local save failure"));
      try {
        expect(
          await second.hosted(FxChatMedia.recoverMethod, 2, original)
        ).toMatchObject({ kind: "pending" });
        const ready = await second.hosted(
          FxChatMedia.recoverMethod,
          3,
          original
        );
        expect(ready).toMatchObject({
          kind: "retained",
          mediaType: "video/mp4",
          path: expect.stringMatching(/\.mp4$/),
        });
        expect(await fs.readFile((ready as { path: string }).path)).toEqual(
          Buffer.from(video)
        );
        expect(await fs.readdir(outputs.directory("chat-video"))).toHaveLength(
          1
        );
        expect(
          await second.hosted(FxChatMedia.recoverMethod, 4, original)
        ).toEqual(ready);
        expect(submit).toHaveBeenCalledOnce();
        expect(get).toHaveBeenCalledTimes(3);
      } finally {
        save.mockRestore();
        second.close();
      }
    }, 25_000);

    it("never resubmits after losing the original video submission response", async () => {
      submit.mockRejectedValue(new Error("synthetic response lost after POST"));
      const first = await worker();
      const scope = await first.resolve({ sessionId: "chat-unknown" }, true);
      const base = {
        sessionId: "chat-unknown",
        imageBinding: scope!.binding,
        callId: "video",
      };
      expect(
        await first.hosted(FxChatMedia.videoMethod, 1, {
          ...base,
          prompt: "A turning paper lantern",
        })
      ).toEqual({ kind: "uncertain" });
      first.close();

      const second = await worker();
      expect(
        await second.hosted(FxChatMedia.recoverMethod, 1, {
          ...base,
          capability: "video.generate",
        })
      ).toEqual({ kind: "uncertain" });
      expect(submit).toHaveBeenCalledOnce();
      expect(get).not.toHaveBeenCalled();
      second.close();
    }, 20_000);

    it("prefers Vercel for images and defaults to Omni for OpenRouter video", async () => {
      let preference: DesktopChatImageGenerationPreference = "vercel";
      const routes = await worker(() => preference);
      const sessionId = "preferred-media";
      const offer = await routes.resolve({ sessionId }, true, true, true);
      expect(offer).toMatchObject({ media: { video: true } });
      const command = (await routes.openCommand({
        sessionId,
        turnId: "turn",
        callId: "command",
        toolCallId: "tool",
        imageBinding: offer!.binding,
      }))!;
      const vercel = "openai/gpt-image-2.6-sunburst@vercel";
      const flare = "openai/gpt-image-2.6-flare@openrouter";
      const wan = "alibaba/wan-3.0@openrouter";
      const veo = "google/veo-3.1@openrouter";
      const omni = "google/gemini-omni-1.2-flash@openrouter";
      submit
        .mockResolvedValueOnce(Response.json({ images: [PNG] }))
        .mockResolvedValueOnce(Response.json({ data: [{ b64_json: PNG }] }))
        .mockResolvedValueOnce(
          Response.json({ id: "preferred-media-wan" }, { status: 202 })
        )
        .mockResolvedValueOnce(
          Response.json({ id: "preferred-media-veo" }, { status: 202 })
        )
        .mockResolvedValueOnce(
          Response.json({ id: "preferred-media-omni" }, { status: 202 })
        );
      get.mockImplementation(async (url) =>
        url.endsWith("/content?index=0")
          ? new Response(video, { headers: { "content-type": "video/mp4" } })
          : Response.json({
              id: new URL(url).pathname.split("/").at(-1),
              status: "completed",
            })
      );
      const image = [
        "call",
        "image.generate",
        "--prompt",
        "A blue square",
        "--live",
        "--json",
      ];
      const videoCall = [
        "call",
        "video.generate",
        "--prompt",
        "A blue square turns",
        "--live",
        "--json",
      ];
      try {
        const imageRoutes = await runCommand(command, [
          "nodes",
          "fx/image.generate@2",
        ]);
        expect(imageRoutes).toContain(vercel);
        expect(imageRoutes).toContain(flare);
        const videoRoutes = await runCommand(command, [
          "nodes",
          "fx/video.generate@1",
        ]);
        expect(videoRoutes).toContain(wan);
        expect(videoRoutes).toContain(veo);
        expect(videoRoutes).toContain(omni);
        expect(JSON.parse(await runCommand(command, image))).toMatchObject({
          status: "ok",
          route: vercel,
        });
        expect(
          JSON.parse(await runCommand(command, [...image, "--route", flare]))
        ).toMatchObject({ status: "ok", route: flare });
        expect(
          JSON.parse(
            await runCommand(command, [
              ...videoCall,
              "--route",
              wan,
              "--duration",
              "2",
            ])
          )
        ).toMatchObject({ status: "ok", route: wan });
        expect(
          JSON.parse(
            await runCommand(command, [
              ...videoCall,
              "--route",
              veo,
              "--duration",
              "4",
            ])
          )
        ).toMatchObject({ status: "ok", route: veo });
        expect(JSON.parse(await runCommand(command, videoCall))).toMatchObject({
          status: "ok",
          route: omni,
        });
        preference = null;
        await expect(
          runCommand(command, [
            "call",
            "image.generate",
            "--prompt",
            "Never submit this square",
            "--live",
            "--json",
          ])
        ).rejects.toThrow(/declined/i);
      } finally {
        await command.close();
      }
      expect(submit.mock.calls.map(([url]) => url)).toEqual([
        VERCEL_IMAGES,
        "https://openrouter.ai/api/v1/images",
        OPENROUTER_VIDEOS,
        OPENROUTER_VIDEOS,
        OPENROUTER_VIDEOS,
      ]);
      expect(submit).toHaveBeenLastCalledWith(
        OPENROUTER_VIDEOS,
        expect.objectContaining({
          model: "google/gemini-omni-1.2-flash",
          duration: 5,
          resolution: "720p",
        })
      );
      expect(await routes.resolve({ sessionId }, true, true, true)).toBeNull();
    }, 20_000);

    it.each([
      { resolution: "480p", usd: 0.25 },
      { resolution: "720p", usd: 0.5 },
      { resolution: "1080p", usd: 1 },
    ])(
      "forecasts five seconds of Wan at $resolution and dispatches its exact options",
      async ({ resolution, usd }) => {
        const routes = await worker();
        const sessionId = "wan-video-options";
        const offer = (await routes.resolve({ sessionId }, true, true))!;
        const command = (await routes.openCommand({
          sessionId,
          turnId: "turn",
          callId: "command",
          toolCallId: "tool",
          imageBinding: offer.binding,
        }))!;
        const model = "alibaba/wan-3.0";
        const route = `${model}@openrouter`;
        const prompt = "A square of folded paper turns";
        const args = [
          "call",
          "video.generate",
          "--route",
          route,
          "--prompt",
          prompt,
          "--duration",
          "5",
          "--resolution",
          resolution,
          "--aspect-ratio",
          "4:3",
          "--json",
        ];
        const forecast = { low_usd: usd, high_usd: usd, unpriced_calls: 0 };
        completeHostedVideo();
        try {
          expect(
            JSON.parse(await runCommand(command, [...args, "--dry-run"]))
          ).toMatchObject({ status: "planned", route, forecast });
          expect(submit).not.toHaveBeenCalled();
          expect(
            JSON.parse(await runCommand(command, [...args, "--live"]))
          ).toMatchObject({ status: "ok", route, forecast });
        } finally {
          await command.close();
        }
        expect(submit).toHaveBeenCalledExactlyOnceWith(OPENROUTER_VIDEOS, {
          model,
          prompt,
          duration: 5,
          resolution,
          aspect_ratio: "4:3",
        });
      },
      20_000
    );

    it("keeps a video route with no trusted per-second price out of Desktop FX", async () => {
      const catalogue = bundledModelCatalogue();
      const wan = "alibaba/wan-3.0";
      const model = catalogue.visual!.video[wan]!;
      const routes = await worker("openrouter", () => ({
        ...catalogue,
        visual: {
          image: catalogue.visual!.image,
          video: {
            ...catalogue.visual!.video,
            [wan]: {
              ...model,
              bindings: {
                ...model.bindings,
                openrouter: {
                  ...model.bindings.openrouter!,
                  videoUsdPerSecond: undefined,
                },
              },
            },
          },
        },
      }));
      const sessionId = "unpriced-video-route";
      const offer = (await routes.resolve({ sessionId }, true, true))!;
      const command = (await routes.openCommand({
        sessionId,
        turnId: "turn",
        callId: "command",
        toolCallId: "tool",
        imageBinding: offer.binding,
      }))!;
      try {
        const listed = await runCommand(command, ["nodes", "video.generate"]);
        expect(listed).toContain("google/gemini-omni-1.2-flash@openrouter");
        expect(listed).not.toContain(`${wan}@openrouter`);
        await expect(
          runCommand(command, [
            "call",
            "video.generate",
            "--route",
            `${wan}@openrouter`,
            "--prompt",
            "A square of folded paper turns",
            "--duration",
            "5",
            "--resolution",
            "720p",
            "--live",
            "--json",
          ])
        ).rejects.toThrow(/route|binding/i);
      } finally {
        await command.close();
      }
      expect(submit).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    }, 20_000);

    it.each([
      {
        request: "a one-second video using the default model",
        options: [],
        route: "google/gemini-omni-1.2-flash@openrouter",
        duration: "1",
        reason:
          /Gemini Omni 1\.2 Flash supports durations from 3 to 15 seconds/,
        refusal: {
          status: "refused",
          charged_usd: null,
          error: {
            code: "invalid_input",
            diagnostic: {
              source: "engine",
              phase: "validate",
              field: "duration",
            },
          },
        },
      },
      {
        request: "a 1440p video using an explicit Wan route",
        options: [
          "--route",
          "alibaba/wan-3.0@openrouter",
          "--resolution",
          "1440p",
        ],
        route: "alibaba/wan-3.0@openrouter",
        reason: /Wan 3\.0.*resolutions?/i,
      },
      {
        request: "a video using an unsupported Wan aspect ratio",
        options: [
          "--route",
          "alibaba/wan-3.0@openrouter",
          "--aspect-ratio",
          "2:1",
        ],
        route: "alibaba/wan-3.0@openrouter",
        reason: /aspect ratio/i,
      },
      {
        request: "a video after its captured OpenRouter key was rotated",
        options: ["--route", "alibaba/wan-3.0@openrouter"],
        route: "alibaba/wan-3.0@openrouter",
        reason: /original media funding is unavailable/i,
        rotateKey: true,
      },
    ])(
      "explains why it refused $request without submitting",
      async ({
        options,
        route,
        reason,
        duration = "5",
        rotateKey,
        refusal = {
          status: "failed",
          charged_usd: 0,
          error: { code: "capability_refused" },
        },
      }) => {
        const routes = await worker();
        const sessionId = "invalid-video-options";
        const offer = await routes.resolve({ sessionId }, true, true, true);
        const command = (await routes.openCommand({
          sessionId,
          turnId: "turn",
          callId: "command",
          toolCallId: "tool",
          imageBinding: offer!.binding,
        }))!;
        try {
          if (rotateKey) await keys.set("openrouter", "different-funding");
          const result = await runCommand(command, [
            "call",
            "video.generate",
            "--prompt",
            "A yellow ball makes one quick bounce",
            "--duration",
            duration,
            ...options,
            "--live",
            "--json",
          ]).catch((error: Error) => JSON.parse(error.message));
          expect(result).toMatchObject({
            ...refusal,
            artifact: null,
            route,
            error: {
              ...refusal.error,
              message: expect.stringMatching(reason),
            },
          });
          expect(submit).not.toHaveBeenCalled();
          expect(get).not.toHaveBeenCalled();
        } finally {
          await command.close();
        }
      },
      20_000
    );

    it.each([
      {
        action: "refuses unsupported provider options",
        duration: 5,
        providerOptions: { openrouter: { motion_strength: 1 } },
        refusal: /booked \$0\.00[\s\S]*provider options/i,
      },
      {
        action: "allows spending at the existing review threshold",
        duration: 16,
      },
      {
        action: "requires approval above the existing review threshold",
        duration: 17,
        refusal: /declined/i,
        reviewUsd: 3.4,
      },
    ])(
      "$action for a Wan workflow",
      async ({ duration, providerOptions, refusal, reviewUsd }) => {
        const routes = await worker();
        const sessionId = "wan-workflow";
        const offer = (await routes.resolve({ sessionId }, true, true))!;
        const inputs = {
          prompt: "A turning square",
          duration,
          resolution: "1080p",
          provider_options: providerOptions,
        };
        await fs.writeFile(
          path.join(root, "project", "video.yaml"),
          [
            "fx: workflow/v1",
            "id: video",
            "title: Workflow video",
            "steps:",
            "  turn:",
            "    uses: fx/video.generate@1",
            "    route: alibaba/wan-3.0@openrouter",
            `    with: ${JSON.stringify(inputs)}`,
            "outputs:",
            "  video: ${{ steps.turn.outputs.video }}",
            "",
          ].join("\n")
        );
        const authorizeSpend = vi.fn<
          NonNullable<FxCommandHooks["authorizeSpend"]>
        >(async () => undefined);
        completeHostedVideo();
        const command = (await routes.openCommand(
          {
            sessionId,
            turnId: "turn",
            callId: "command",
            toolCallId: "tool",
            imageBinding: offer.binding,
          },
          { authorizeSpend }
        ))!;
        const error = await runCommand(command, [
          "run",
          "video.yaml",
          "--live",
          "--no-view",
        ])
          .then(
            () => undefined,
            (error: Error) => error
          )
          .finally(() => command.close());
        expect(error === undefined).toBe(refusal === undefined);
        expect(error?.message ?? "").toMatch(refusal ?? /^$/);
        expect(
          submit.mock.calls.map(([url, body]) => ({
            url,
            model: body.model,
            duration: body.duration,
          }))
        ).toEqual(
          refusal
            ? []
            : [{ url: OPENROUTER_VIDEOS, model: "alibaba/wan-3.0", duration }]
        );
        expect(get).toHaveBeenCalledTimes(refusal ? 0 : 2);
        expect(
          authorizeSpend.mock.calls.map(([operation]) => ({
            kind: operation.kind,
            highUsd: operation.forecast.highUsd,
          }))
        ).toEqual(
          reviewUsd === undefined
            ? []
            : [{ kind: "workflow", highUsd: reviewUsd }]
        );
      },
      20_000
    );

    it("keeps the workflow spending review threshold when another provider is available", async () => {
      const routes = await worker("vercel");
      const sessionId = "preferred-media-spending";
      const offer = (await routes.resolve({ sessionId }, true, true, true))!;
      await fs.writeFile(
        path.join(root, "project", "video.yaml"),
        [
          "fx: workflow/v1",
          "id: video",
          "title: Workflow video",
          "steps:",
          "  turn:",
          "    uses: fx/video.generate@1",
          "    route: google/veo-3.1@openrouter",
          "    with: {prompt: A turning square, duration: 4}",
          "outputs:",
          "  video: ${{ steps.turn.outputs.video }}",
          "",
        ].join("\n")
      );
      const authorizeSpend = vi.fn<
        NonNullable<FxCommandHooks["authorizeSpend"]>
      >(async () => undefined);
      const command = (await routes.openCommand(
        {
          sessionId,
          turnId: "turn",
          callId: "command",
          toolCallId: "tool",
          imageBinding: offer.binding,
        },
        { authorizeSpend }
      ))!;
      try {
        await expect(
          runCommand(command, ["run", "video.yaml", "--live", "--no-view"])
        ).rejects.toThrow(/declined/i);
      } finally {
        await command.close();
      }
      expect(authorizeSpend).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: "workflow" })
      );
      expect(submit).not.toHaveBeenCalled();
    }, 20_000);

    it("keeps the saved Vercel route in FX and refuses an unavailable format", async () => {
      submit.mockImplementation(async (url) => {
        expect(url).toBe(VERCEL_IMAGES);
        return Response.json({ images: [PNG] });
      });
      const first = await worker("vercel");
      const vercelRoute = "openai/gpt-image-2.6-sunburst@vercel";
      const scope = await first.resolve(
        { sessionId: "chat-vercel" },
        true,
        true
      );
      const command = (await first.openCommand({
        sessionId: "chat-vercel",
        turnId: "turn",
        callId: "image",
        toolCallId: "tool",
        imageBinding: scope!.binding,
      }))!;
      const args = [
        "call",
        "image.generate",
        "--prompt",
        "A blue square",
        "--live",
        "--json",
      ];
      try {
        const refusal = await runCommand(command, [
          ...args,
          "--output-format",
          "gif",
        ]).then(
          () => null,
          (error: Error) => JSON.parse(error.message)
        );
        expect(refusal).toMatchObject({
          status: "refused",
          route: vercelRoute,
          artifact: null,
          error: { code: "invalid_input" },
        });
        expect(submit).not.toHaveBeenCalled();
        expect(JSON.parse(await runCommand(command, args))).toMatchObject({
          status: "ok",
          route: vercelRoute,
        });
      } finally {
        await command.close();
      }
      expect(submit).toHaveBeenCalledOnce();
      first.close();
    }, 20_000);
  }
);
