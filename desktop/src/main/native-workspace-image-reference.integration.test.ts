// GRIDA-SEC-004 / GRIDA-SEC-014 — scoped native capture and reviewed provider transfer.
import { bundledModelCatalogue } from "@grida/ai/catalogue";
import { AuthStore, SecretsStore } from "@grida/daemon/server";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { FxChatMedia } from "./fx-chat-media";
import { NativeAgentChat } from "./native-agent-chat";
import { NativeChatOutputs } from "./native-chat-outputs";
import type { ImageReferenceReview } from "./native-image-generation";
import { NativeProviderSelection } from "./native-provider-selection";

vi.mock("electron", () => ({ app: {}, net: {}, session: {} }));

const resources = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;
const original =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPg/88AAAIvAQ+3s0AMAAAAAElFTkSuQmCC";
const replacement =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z88AAAMfAQ+5sXHtAAAAAElFTkSuQmCC";
const source = "assets/source.png";
const captureTool = "capture_image_reference";
const generationTool = "generate_image_from_workspace_reference";
const poll = { timeout: 10_000 };
const imageModel = "openai/gpt-image-2.6-sunburst";
const key = "workspace-reference-fixture-key";
const prompt = "Generate a matching image";
const textPrompt = "Draw a plain blue circle";

it
  .runIf(Boolean(resources) && process.platform !== "win32")
  .each(["legacy", "FX"] as const)(
  "uses only the approved PNG captured in the same workspace turn across pause and reopen with %s",
  async (executor) => {
    const useFx = executor === "FX";
    const root = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-workspace-image-")
    );
    const credentials = path.join(root, "credentials");
    const cwd = path.join(root, "workspace");
    const directory = path.join(root, "fx");
    const outputs = new NativeChatOutputs(path.join(root, "outputs"));
    const sourcePath = path.join(cwd, source);
    const excludedPath = path.join(credentials, "input.png");
    const outsidePath = path.join(root, "outside.png");
    const refusedPaths = ["assets/alias.png", excludedPath, outsidePath];
    const capturePaths = [...refusedPaths, source];
    const pickerRequest = capturePaths.length;
    const generationRequest = pickerRequest + 1;
    const staleRequest = generationRequest + 2;
    const textRequest = staleRequest + 2;
    const requests: Record<string, unknown>[] = [];
    const providerPost = vi.fn<
      (url: string, headers: Headers, bytes: Buffer) => Promise<Response>
    >(async (url, headers, bytes) => {
      expect(url).toBe("https://openrouter.ai/api/v1/images");
      expect(headers.get("authorization")).toBe(`Bearer ${key}`);
      const body = JSON.parse(bytes.toString());
      const usingReference = body.prompt !== textPrompt;
      expect(body).toMatchObject({
        model: imageModel,
        prompt: usingReference ? prompt : textPrompt,
        n: 1,
        ...(usingReference && { background: "opaque" }),
      });
      expect(body.input_references).toEqual(
        usingReference
          ? [
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64," + original },
              },
            ]
          : undefined
      );
      expect(JSON.stringify(body)).not.toContain(source);
      return Response.json({ data: [{ b64_json: replacement }] });
    });
    const review = vi.fn<ImageReferenceReview>(async ({ signal }) => {
      expect(providerPost).not.toHaveBeenCalled();
      return {
        kind: "approved",
        signal,
        check: () => signal.throwIfAborted(),
        close: () => {},
      };
    });
    const image = vi.fn<(input: RequestInit) => Promise<Response>>(
      async (input) => {
        const body = JSON.parse(String(input.body));
        expect(body.reference_png).toBe(original);
        expect(body).not.toHaveProperty("referenceOrigin");
        expect(body).not.toHaveProperty("referencePath");
        expect(JSON.stringify(body)).not.toContain(source);
        return Response.json({
          model_id: body.model_id,
          provider_id: body.provider,
          stored_media: {
            id: "cf1e741a-cddd-4c14-b5f4-bf6a44b5ed28",
            file_name: "image-1.png",
            media_type: "image/png",
            byte_size: 120,
            created_at: 1,
          },
        });
      }
    );
    let owner: NativeAgentChat | undefined;
    let media: FxChatMedia | undefined;
    let referenceId: string;
    try {
      await fs.mkdir(credentials, { mode: 0o700 });
      await fs.mkdir(path.dirname(sourcePath), { recursive: true });
      await fs.writeFile(excludedPath, Buffer.from(original, "base64"));
      await fs.writeFile(outsidePath, Buffer.from(original, "base64"));
      await fs.writeFile(sourcePath, Buffer.from(original, "base64"));
      await fs.symlink(excludedPath, path.join(cwd, "assets/alias.png"));
      const secrets = new SecretsStore(new AuthStore(root), credentials);
      await secrets.set("openrouter", key);
      if (useFx) await outputs.prepareRoot();
      const start = async () => {
        if (useFx) {
          media = await FxChatMedia.open({
            resourcesPath: resources!,
            directory,
            providerHome: credentials,
            catalogue: bundledModelCatalogue,
            outputs,
            network: async () => ({
              prepare: (url, headers) => (bytes) =>
                providerPost(url, headers, bytes),
            }),
          });
        }
        expect(media !== undefined).toBe(useFx);
        return NativeAgentChat.start({
          ...(await NativeProviderSelection.builtInByok(
            "openrouter",
            "openai/gpt-5.6-terra",
            {
              credentialHome: credentials,
              hasKey: (id) => secrets.has(id),
              imageRequest: image,
              network: async () => ({
                prepare: () => async (body) => {
                  const request = JSON.parse(body.toString());
                  const step = requests.push(request) - 1;
                  const capturePath = capturePaths[step];
                  if (capturePath)
                    return tool(captureTool, { path: capturePath });
                  if (step === pickerRequest) {
                    referenceId =
                      lastToolResult(request).structured?.reference_id;
                    if (typeof referenceId !== "string")
                      throw new Error("fixture capture receipt missing");
                    return tool("design_search", {
                      initial_search_query: "blue circles",
                    });
                  }
                  if (step === generationRequest || step === staleRequest)
                    return useFx
                      ? tool("exec_command", {
                          fx: {
                            workflow: "image-reference",
                            prompt,
                            workspace_reference_id: referenceId,
                            model: `${imageModel}@openrouter`,
                            background: "opaque",
                          },
                        })
                      : tool(generationTool, {
                          prompt,
                          workspace_reference_id: referenceId,
                        });
                  if (useFx && step === textRequest)
                    return tool("exec_command", {
                      cmd: `grida-fx call image.generate --prompt '${textPrompt}' --live --json`,
                      access: "read_write",
                      yield_time_ms: 30_000,
                    });
                  return completion({ content: "Finished." }, "stop");
                },
              }),
            }
          )),
          resourcesPath: resources!,
          stateDirectory: path.join(root, "state"),
          cwd,
          workspace: {
            id: "workspace-image-reference",
            primary: { id: "primary", name: "Workspace", path: cwd },
            additionalReadRoots: [],
            protectedPaths: useFx
              ? [credentials, directory, outputs.root, resources!]
              : [credentials],
            ...(useFx && {
              allowScopedAccess: true,
              launchProtectedPaths: [credentials, directory, resources!],
              generatedOutputRoot: outputs.root,
            }),
          },
          ...(useFx && {
            imageRouteSettings: {
              provider: () => "openrouter" as const,
              catalogue: bundledModelCatalogue,
              providerHome: credentials,
              directory,
              chatOutputs: outputs,
              reviewChatGptImages: false,
              request: image,
              media,
            },
          }),
          reviewImageReference: review,
        });
      };
      const first = await start();
      owner = first;
      const chat = await first.create();
      const accepted = await first.submitWithLibrarySelection(
        chat,
        "generate-from-workspace",
        "Generate an image from assets/source.png. Ask about a Library selection before generation.",
        "act"
      );
      const waiting = await vi.waitFor(async () => {
        const snapshot = await first.observe(chat);
        expect(snapshot.current).toMatchObject({
          turnId: accepted.turnId,
          disposition: "suspended",
        });
        return snapshot;
      }, poll);
      const toolNames = (
        requests[0].tools as { function: { name: string } }[]
      ).map(({ function: { name } }) => name);
      expect(toolNames).toContain(captureTool);
      expect(toolNames).toContain(useFx ? "exec_command" : generationTool);
      expect(toolNames.includes(generationTool)).toBe(!useFx);
      expect(toolNames.includes("generate_image") && useFx).toBe(false);
      expect(
        requests
          .slice(1, pickerRequest)
          .map((request) => lastToolResult(request).status)
      ).toEqual(refusedPaths.map(() => "failed"));
      expect(lastToolResult(requests[pickerRequest])).toMatchObject({
        status: "succeeded",
        structured: { reference_id: expect.any(String), path: source },
      });
      expect(JSON.stringify(requests[pickerRequest])).not.toContain(original);
      await first.pause(chat, waiting, "pause-before-transfer");
      const paused = await first.observe(chat);
      const [selection] = await first.librarySelections(chat, paused);
      expect(selection).toBeDefined();
      await first.answerLibrarySelection(chat, selection, { kind: "skipped" });
      await fs.writeFile(sourcePath, Buffer.from(replacement, "base64"));
      expect(image).not.toHaveBeenCalled();
      expect(providerPost).not.toHaveBeenCalled();
      await first.close();
      owner = undefined;
      await media?.close();
      media = undefined;

      const reopened = await start();
      owner = reopened;
      const restored = await reopened.load(chat.id);
      const held = await reopened.observe(restored);
      expect(held.current).toMatchObject({
        turnId: accepted.turnId,
        disposition: "suspended",
        paused: true,
      });
      expect(requests).toHaveLength(generationRequest);
      await reopened.resume(restored, held, "resume-captured-reference");
      await finished(reopened, restored, accepted.turnId);
      expect(lastToolResult(requests[generationRequest + 1])).toMatchObject({
        status: "succeeded",
      });
      const legacyModel = expect.any(String);
      expect(review).toHaveBeenCalledExactlyOnceWith({
        model: useFx ? imageModel : legacyModel,
        provider: "openrouter",
        signal: expect.any(AbortSignal),
        source: { kind: "workspace", path: source },
      });
      expect(requests).toHaveLength(staleRequest);
      expect(image).toHaveBeenCalledTimes(useFx ? 0 : 1);
      expect(providerPost).toHaveBeenCalledTimes(useFx ? 1 : 0);
      if (useFx) await verifyFxResult(reopened, restored, outputs);

      const stale = await submitWhenIdle(reopened, restored);
      await finished(reopened, restored, stale.turnId);
      expect(lastToolResult(requests[staleRequest + 1]).status).toBe("failed");
      expect(review).toHaveBeenCalledOnce();
      expect(image).toHaveBeenCalledTimes(useFx ? 0 : 1);
      expect(providerPost).toHaveBeenCalledTimes(useFx ? 1 : 0);
      if (useFx) {
        const text = await submitWhenIdle(reopened, restored, {
          id: "prompt-only-fx",
          text: textPrompt,
        });
        await finished(reopened, restored, text.turnId);
      }
      const textResult = requests[textRequest + 1];
      expect(textResult && lastToolResult(textResult).status).toBe(
        useFx ? "succeeded" : undefined
      );
      expect(providerPost).toHaveBeenCalledTimes(useFx ? 2 : 0);
      expect(review).toHaveBeenCalledOnce();
      expect(image).toHaveBeenCalledTimes(useFx ? 0 : 1);
    } finally {
      try {
        await owner?.close();
        await media?.close();
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
  55_000
);

type Chat = Awaited<ReturnType<NativeAgentChat["create"]>>;

async function verifyFxResult(
  chat: NativeAgentChat,
  session: Chat,
  outputs: NativeChatOutputs
) {
  const { messages } = await chat.transcriptPage(session);
  const row = messages
    .flatMap(({ activity }) => activity ?? [])
    .find(({ title }) => title === "exec_command");
  expect(row).toMatchObject({
    outcome: "succeeded",
    fxOperations: [
      {
        id: expect.stringMatching(/^[0-9a-f]{32}$/),
        capability: "image.generate",
        provider: "openrouter",
        prompt,
        status: "ok",
        outputs: [{ mediaType: "image/png", previewId: expect.any(String) }],
      },
    ],
  });
  const output = row!.fxOperations![0].outputs![0];
  const saved = chat.requireGeneratedImage(session, output.previewId!);
  const file = await outputs.read(session.id, {
    id: saved.id,
    mediaType: saved.mimeType,
    bytes: saved.bytes,
    sha256: saved.sha256!,
  });
  expect(file.path).toBe(output.path);
  expect(file.bytes).toEqual(Buffer.from(replacement, "base64"));
  expect(await fs.readdir(outputs.directory(session.id))).toEqual([
    file.fileName,
  ]);
}

async function submitWhenIdle(
  owner: NativeAgentChat,
  chat: Chat,
  input = {
    id: "stale-workspace-reference",
    text: "Try to reuse the earlier turn's capture.",
  }
) {
  const deadline = Date.now() + poll.timeout;
  for (;;) {
    try {
      return await owner.submit(chat, input.id, input.text, "act");
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== "session_prompt_in_progress" ||
        Date.now() >= deadline
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

async function finished(
  owner: NativeAgentChat,
  chat: Chat,
  turnId: string | null
) {
  if (!turnId) throw new Error("fixture submission was not claimed");
  await vi.waitFor(async () => {
    expect((await owner.observe(chat)).latest).toMatchObject({
      turnId,
      status: "succeeded",
    });
  }, poll);
}

function lastToolResult(request: Record<string, unknown>) {
  const messages = request.messages as { role: string; content: string }[];
  return JSON.parse(messages.findLast(({ role }) => role === "tool")!.content);
}

function tool(name: string, args: object) {
  return completion(
    {
      tool_calls: [
        {
          index: 0,
          id: `fixture-${name}-${JSON.stringify(args).length}`,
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
    id: "workspace-reference-fixture",
    choices: [{ index: 0, delta, finish_reason }],
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}
