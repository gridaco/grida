// GRIDA-SEC-004 / GRIDA-SEC-014 — built workers retain, review, and publish exact media.
import { bundledModelCatalogue } from "@grida/ai/catalogue";
import { AuthStore, MediaStore, SecretsStore } from "@grida/daemon/server";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { FxChatMedia } from "./fx-chat-media";
import { NativeAgentChat } from "./native-agent-chat";
import { NativeChatOutputs } from "./native-chat-outputs";
import { NativeImagePlacement } from "./native-image-placement";
import { NativeProviderSelection } from "./native-provider-selection";
import { NativeWorkspaceCatalog } from "./native-workspace-catalog";
import { WorkspaceFileWorkers } from "./workspace-file-worker";

vi.mock("electron", () => ({ app: {}, net: {}, session: {} }));

const resources = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPg/88AAAIvAQ+3s0AMAAAAAElFTkSuQmCC",
  "base64"
);
const referencePng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z88AAAMfAQ+5sXHtAAAAAElFTkSuQmCC";

it.runIf(Boolean(resources) && process.platform !== "win32")(
  "reopens a generated image and retries its approved placement without overwriting or generating again",
  async () => {
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-image-placement-")
    );
    const credentialHome = path.join(root, "credentials");
    const browserData = path.join(root, "browser");
    const mediaRoot = path.join(root, "media");
    const fxDirectory = path.join(root, "fx");
    const outputs = new NativeChatOutputs(path.join(root, "outputs"));
    const cwd = path.join(root, "workspace");
    const source = "assets/reference.png";
    const relative = "assets/banner.png";
    const destination = path.join(cwd, relative);
    const preexisting = Buffer.from("existing design bytes");
    const digest = createHash("sha256").update(PNG).digest("hex");
    const workers = new WorkspaceFileWorkers(resources!);
    const requests: Record<string, unknown>[] = [];
    let sourceTurnId: string | undefined;
    let mediaId: string | undefined;
    let owner: NativeAgentChat | undefined;
    let media: FxChatMedia | undefined;
    try {
      await fs.mkdir(credentialHome, { mode: 0o700 });
      await fs.mkdir(browserData, { mode: 0o700 });
      await fs.mkdir(path.dirname(destination), {
        recursive: true,
        mode: 0o700,
      });
      await fs.writeFile(destination, preexisting, { flag: "wx" });
      await fs.writeFile(
        path.join(cwd, source),
        Buffer.from(referencePng, "base64")
      );
      await outputs.prepareRoot();
      const catalog = new NativeWorkspaceCatalog({
        browserData,
        projectsRoot: path.join(root, "projects"),
        protectedPaths: [credentialHome, mediaRoot],
      });
      const workspace = await catalog.openSelected(cwd);
      const grant = await catalog.fileGrant(workspace.id);
      const secrets = new SecretsStore(new AuthStore(root), credentialHome);
      await secrets.set("openrouter", "image-placement-fixture-key");
      const imageRequest = vi.fn<(init: RequestInit) => Promise<Response>>(
        async () => {
          throw new Error("fixture used legacy image generation");
        }
      );
      const providerPost = vi.fn<
        (url: string, headers: Headers, bytes: Buffer) => Promise<Response>
      >(async (url, headers, bytes) => {
        expect(url).toBe("https://openrouter.ai/api/v1/images");
        expect(headers.get("authorization")).toBe(
          "Bearer image-placement-fixture-key"
        );
        expect(JSON.parse(bytes.toString())).toMatchObject({
          prompt: "A blue circle",
          model: "openai/gpt-image-2.6-sunburst",
          input_references: [
            {
              type: "image_url",
              image_url: { url: `data:image/png;base64,${referencePng}` },
            },
          ],
        });
        return Response.json({
          data: [{ b64_json: PNG.toString("base64") }],
        });
      });
      const reviewed: string[] = [];
      const start = async () => {
        media = await FxChatMedia.open({
          resourcesPath: resources!,
          directory: fxDirectory,
          providerHome: credentialHome,
          catalogue: bundledModelCatalogue,
          outputs,
          network: async () => ({
            prepare: (url, headers) => (bytes) =>
              providerPost(url, headers, bytes),
          }),
        });
        expect(media).toBeDefined();
        const launch = await NativeProviderSelection.builtInByok(
          "openrouter",
          "openai/gpt-5.6-terra",
          {
            credentialHome,
            hasKey: (id) => secrets.has(id),
            imageRequest,
            network: async () => ({
              prepare: () => async (body) => {
                const request = JSON.parse(body.toString());
                requests.push(request);
                if (requests.length === 1)
                  return tool("capture_image_reference", { path: source });
                if (requests.length === 2) {
                  const reference =
                    lastToolResult(request).structured?.reference_id;
                  if (typeof reference !== "string")
                    throw new Error("fixture reference receipt missing");
                  return tool("exec_command", {
                    fx: {
                      workflow: "image-reference",
                      prompt: "A blue circle",
                      workspace_reference_id: reference,
                      model: "openai/gpt-image-2.6-sunburst@openrouter",
                    },
                  });
                }
                if (requests.length === 3)
                  mediaId = lastToolResult(request).structured?.id;
                if (requests.length === 3 || requests.length === 5) {
                  if (typeof mediaId !== "string")
                    throw new Error("fixture media receipt missing");
                  return tool("place_generated_image", {
                    media_id: mediaId,
                    path: relative,
                    ...(requests.length === 5 && {
                      source_turn_id: sourceTurnId,
                    }),
                  });
                }
                return completion({ content: "Finished." }, "stop");
              },
            }),
          }
        );
        return NativeAgentChat.start({
          ...launch,
          resourcesPath: resources!,
          stateDirectory: path.join(root, "state"),
          cwd,
          workspace: {
            id: workspace.id,
            primary: { id: "primary", name: "Workspace", path: cwd },
            additionalReadRoots: [],
            allowScopedAccess: true,
            protectedPaths: [
              credentialHome,
              mediaRoot,
              fxDirectory,
              outputs.root,
              resources!,
            ],
            launchProtectedPaths: [
              credentialHome,
              mediaRoot,
              fxDirectory,
              resources!,
            ],
            generatedOutputRoot: outputs.root,
          },
          imageRouteSettings: {
            provider: () => "openrouter",
            catalogue: bundledModelCatalogue,
            providerHome: credentialHome,
            directory: fxDirectory,
            chatOutputs: outputs,
            reviewChatGptImages: false,
            request: imageRequest,
            media,
          },
          reviewImageReference: async ({ signal }) => ({
            kind: "approved",
            signal,
            check: () => signal.throwIfAborted(),
            close: () => {},
          }),
          imagePlacement: new NativeImagePlacement(grant, {
            catalog,
            workers,
            media: new MediaStore(mediaRoot),
            chatOutputs: outputs,
            async review({ relative, signal }) {
              reviewed.push(relative);
              return {
                kind: "approved",
                check: () => {},
                signal,
                close: () => {},
              };
            },
          }),
        });
      };
      const original = await start();
      owner = original;
      const session = await original.create();
      const generated = await original.submit(
        session,
        "generate-and-place",
        `Edit \`${source}\` into a blue circle and place it.`,
        "act"
      );
      if (!generated.turnId)
        throw new Error("fixture generation was not claimed");
      sourceTurnId = generated.turnId;
      await finished(original, session, sourceTurnId);
      expect(requests).toHaveLength(4);
      expect(JSON.stringify(requests[0].tools)).toContain(
        "place_generated_image"
      );
      expect(lastToolResult(requests[2])).toMatchObject({
        status: "succeeded",
        structured: { source_turn_id: sourceTurnId, sha256: digest },
      });
      expect(JSON.stringify(requests[3].messages)).toContain(
        "image_placement_conflict"
      );
      await expect(fs.readFile(destination)).resolves.toEqual(preexisting);
      expect(reviewed).toEqual([relative]);
      expect(providerPost).toHaveBeenCalledOnce();
      expect(imageRequest).not.toHaveBeenCalled();

      await original.close();
      owner = undefined;
      await media?.close();
      media = undefined;
      const reopened = await start();
      owner = reopened;
      const restored = await reopened.load(session.id);
      await finished(reopened, restored, sourceTurnId);
      expect(requests).toHaveLength(4);
      const { messages } = await reopened.transcriptPage(restored);
      const previews = messages
        .flatMap(({ activity }) => activity ?? [])
        .flatMap(({ fxOperations }) => fxOperations ?? [])
        .flatMap(({ outputs }) => outputs ?? []);
      expect(previews).toEqual([
        expect.objectContaining({
          mediaType: "image/png",
          previewId: expect.any(String),
        }),
      ]);
      const saved = reopened.requireGeneratedImage(
        restored,
        previews[0].previewId!
      );
      const preview = await outputs.read(restored.id, {
        id: saved.id,
        mediaType: saved.mimeType,
        bytes: saved.bytes,
        sha256: saved.sha256!,
      });
      expect(preview.bytes).toEqual(PNG);
      await fs.unlink(destination);
      const retry = await reopened.submit(
        restored,
        "retry-exact-placement",
        "Place the same retained image at the same destination.",
        "act"
      );
      if (!retry.turnId)
        throw new Error("fixture placement retry was not claimed");
      await finished(reopened, restored, retry.turnId);
      expect(requests).toHaveLength(6);
      expect(JSON.stringify(requests[5].messages)).toContain("published");
      await expect(fs.readFile(destination)).resolves.toEqual(PNG);
      expect(reviewed).toEqual([relative, relative]);
      expect(providerPost).toHaveBeenCalledOnce();
      expect(imageRequest).not.toHaveBeenCalled();
    } finally {
      try {
        await owner?.close();
        await media?.close();
      } finally {
        workers.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  45_000
);

function lastToolResult(request: Record<string, unknown>) {
  const messages = request.messages as { role: string; content: string }[];
  return JSON.parse(messages.findLast(({ role }) => role === "tool")!.content);
}

async function finished(
  chat: NativeAgentChat,
  session: Awaited<ReturnType<NativeAgentChat["create"]>>,
  turnId: string
) {
  const snapshot = await vi.waitFor(
    async () => {
      const observed = await chat.observe(session);
      expect(observed.latest).toMatchObject({ turnId, disposition: "settled" });
      return observed;
    },
    { timeout: 7000 }
  );
  const account = await chat.turnSummary(session, snapshot);
  if (snapshot.latest?.status !== "succeeded") throw new Error(account.text);
}

function tool(name: string, args: object) {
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

function completion(delta: object, finish_reason: "tool_calls" | "stop") {
  const chunk = {
    id: "image-placement-fixture",
    choices: [{ index: 0, delta, finish_reason }],
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}
