import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { resolveFilmHost, supportsFilm } from "../../film-extension.mjs";
import { FilmCommand } from "./film-command";
import { NativeAgentChat } from "./native-agent-chat";

const resourcesPath = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;

it.runIf(
  !!resourcesPath &&
    process.platform !== "win32" &&
    supportsFilm(process.platform, process.arch)
)(
  "inspects and validates a Film project with packaged N4 in Default Chat",
  async () => {
    const resources = await fs.realpath(resourcesPath!);
    const runtime = await resolveFilmHost({
      isPackaged: true,
      resourcesPath: resources,
    });
    const n4 = await FilmCommand.resolve(runtime);
    if (!n4) throw new Error("The packaged Film CLI was not admitted.");

    const scratch = await fs.mkdtemp(
      path.join(await fs.realpath(os.tmpdir()), "grida-film-command-")
    );
    const cwd = path.join(scratch, "Film fixture");
    const stateDirectory = path.join(scratch, "state");
    const configHome = path.join(scratch, "config");
    const requests: {
      tools: { name: string }[];
      input: { type: string; output?: string }[];
    }[] = [];
    let chat: NativeAgentChat | undefined;
    try {
      await fs.mkdir(cwd, { mode: 0o700 });
      await fs.writeFile(
        path.join(cwd, "composition.timeline"),
        "#timeline 0.9\ncomposition fps 24/1 size 160x90\n[0,48) V1 scene.nothing\n"
      );
      await fs.writeFile(
        path.join(cwd, "scene.nothing"),
        '<scene background="#FF0000FF"/>'
      );
      chat = await NativeAgentChat.start({
        resourcesPath: resources,
        cwd,
        stateDirectory,
        configHome,
        workspace: {
          id: "eac20941e6a410aa",
          primary: { id: "project", name: "Film fixture", path: cwd },
          additionalReadRoots: [],
          protectedPaths: [resources, stateDirectory, configHome],
          allowScopedAccess: true,
        },
        bundledCommands: async () => [n4],
        provider: "responses",
        model: "gpt-6.1-sol",
        endpoint: "http://127.0.0.1:1/v1",
        providerNetwork: {
          prepare: () => async (body) => {
            requests.push(JSON.parse(body.toString()));
            return fixtureResponse(requests.length === 1);
          },
        },
      });
      const session = await chat.create();
      expect((await chat.permissionMode(session)).mode).toBe("restricted");
      await chat.submit(session, "film-cli", "Inspect the saved Film.", "act");
      await vi.waitFor(
        async () => {
          expect((await chat!.observe(session)).latest?.status).toBe(
            "succeeded"
          );
        },
        { timeout: 15_000 }
      );

      expect(requests).toHaveLength(2);
      expect(requests[0].tools).toContainEqual(
        expect.objectContaining({ name: "exec_command" })
      );
      const output = requests[1].input.find(
        ({ type }) => type === "function_call_output"
      )?.output;
      expect(output).toBeDefined();
      const result = JSON.parse(output!);
      expect(result).toMatchObject({ status: "succeeded" });
      const transcript: string = result.content[0];
      expect(transcript).toContain("Process exited with code 0");
      expect(transcript).toMatch(
        /^\/.*\/grida-command-runtime-[^/]+\/bin\/n4\r?$/m
      );
      expect(transcript).toMatch(/^\s+"duration": 48,?\r?$/m);
      const validation = transcript.match(/^\{.*"detail_files".*\}\r?$/m);
      expect(JSON.parse(validation?.[0] ?? "null")).toMatchObject({
        detail_files: { "scene.nothing": "scene.nothing" },
        missingFamilies: [],
      });
    } finally {
      try {
        await chat?.close();
      } finally {
        await fs.rm(scratch, { recursive: true, force: true });
      }
    }
  },
  30_000
);

function fixtureResponse(first: boolean) {
  const item = first
    ? {
        type: "function_call",
        id: "fc_film",
        call_id: "call_film",
        name: "exec_command",
        arguments: JSON.stringify({
          cmd: "command -v n4 && n4 inspect . && n4 validate .",
          access: "read",
        }),
        status: "completed",
      }
    : {
        type: "message",
        id: "film_fixture_message",
        role: "assistant",
        status: "completed",
        content: [
          { type: "output_text", text: "Film checked.", annotations: [] },
        ],
      };
  const frames = [
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        status: "completed",
        usage: { input_tokens: 5, output_tokens: 3 },
      },
    },
  ];
  return new Response(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } }
  );
}
