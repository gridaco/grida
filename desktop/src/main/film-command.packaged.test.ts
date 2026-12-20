import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { resolveFilmHost, supportsFilm } from "../../film-extension.mjs";
import { FilmCommand } from "./film-command";
import { NativeAgentChat } from "./native-agent-chat";

const resourcesPath = process.env.GRIDA_DESKTOP_TEST_NATIVE_RESOURCES;

type CommandOutcome = {
  status: string;
  content: [string];
  structured: unknown;
};

// Keep the render case. Film Chat needs to render frames under Default
// access. Inspect and validate passed in the affected release, so exercise
// the GPU through the packaged command and check the resulting pixels.
// https://github.com/gridaco/grida/issues/1232
it
  .runIf(
    !!resourcesPath &&
      process.platform !== "win32" &&
      supportsFilm(process.platform, process.arch)
  )
  .for([
    {
      name: "inspects and validates a Film project",
      command: {
        cmd: "command -v nothing && nothing inspect . && nothing check .",
        access: "read",
      },
      verify: verifyInspection,
    },
    {
      name: "renders a Film frame through Seatbelt",
      command: {
        cmd: "nothing render . --frames 1 --out frames",
        access: "read_write",
      },
      requiresMetal: true,
      verify: verifyRender,
    },
  ])(
  "$name with the packaged Nothing CLI in Default Chat",
  { timeout: 45_000 },
  async ({ command, requiresMetal, verify }, { skip }) => {
    skip(
      requiresMetal === true &&
        (process.platform !== "darwin" || process.arch !== "arm64"),
      "Metal rendering requires macOS on Apple Silicon"
    );
    const resources = await fs.realpath(resourcesPath!);
    const runtime = await resolveFilmHost({
      isPackaged: true,
      resourcesPath: resources,
    });
    const commandPin = await FilmCommand.resolve(runtime);
    if (!commandPin) throw new Error("The packaged Film CLI was not admitted.");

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
      if (requiresMetal) {
        skip(
          !hostHasAppleSiliconMetal(scratch),
          "Host does not expose native Apple Silicon Metal"
        );
      }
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
        bundledCommands: async () => [commandPin],
        provider: "responses",
        model: "gpt-6.1-sol",
        endpoint: "http://127.0.0.1:1/v1",
        providerNetwork: {
          prepare: () => async (body) => {
            requests.push(JSON.parse(body.toString()));
            return fixtureResponse(requests.length === 1 ? command : undefined);
          },
        },
      });
      const session = await chat.create();
      const permission = await chat.permissionMode(session);
      expect(permission.mode).toBe("restricted");
      await chat.submit(session, "film-cli", "Check the saved Film.", "act");
      await vi.waitFor(
        async () => {
          expect((await chat!.observe(session)).latest?.status).toBe(
            "succeeded"
          );
        },
        { timeout: 15_000 }
      );

      expect(await chat.permissionMode(session)).toEqual(permission);
      expect(requests).toHaveLength(2);
      expect(requests[0].tools).toContainEqual(
        expect.objectContaining({ name: "exec_command" })
      );
      const output = requests[1].input.find(
        ({ type }) => type === "function_call_output"
      )?.output;
      expect(output).toBeDefined();
      const result = JSON.parse(output!) as CommandOutcome;
      expect(result).toMatchObject({
        status: "succeeded",
        content: [expect.stringContaining("Process exited with code 0")],
      });
      verify(result, cwd);
    } finally {
      try {
        await chat?.close();
      } finally {
        await fs.rm(scratch, { recursive: true, force: true });
      }
    }
  }
);

function verifyInspection({ content: [transcript] }: CommandOutcome) {
  expect(transcript).toMatch(
    /^\/.*\/grida-command-runtime-[^/]+\/bin\/nothing\r?$/m
  );
  expect(transcript).toMatch(/^\s+"duration": 48,?\r?$/m);
  const validation = transcript.match(/^\{.*"detail_files".*\}\r?$/m);
  expect(JSON.parse(validation?.[0] ?? "null")).toMatchObject({
    detail_files: { "scene.nothing": "scene.nothing" },
    missingFamilies: [],
  });
}

function verifyRender({ structured }: CommandOutcome, cwd: string) {
  expect(structured).toMatchObject({
    backend: "seatbelt",
    completion: { kind: "exited", code: 0 },
  });
  const frame = path.join(cwd, "frames", "000-f0001.png");
  expect(readFrame(frame)).toEqual({
    width: 160,
    height: 90,
    rgba: [1, 0, 0, 1],
  });
}

function hostHasAppleSiliconMetal(scratch: string) {
  const source = fileURLToPath(
    new URL(
      "../../../crates/agent-kit-sandbox/tests/fixtures/metal_probe.m",
      import.meta.url
    )
  );
  const probe = path.join(scratch, "metal-probe");
  execFileSync(
    "/usr/bin/clang",
    [
      "-fobjc-arc",
      "-framework",
      "Foundation",
      "-framework",
      "Metal",
      source,
      "-o",
      probe,
    ],
    { timeout: 15_000 }
  );
  const result = spawnSync(probe, ["--detect"], { timeout: 5_000 });
  if (result.error) throw result.error;
  if (result.status === 77) return false;
  if (result.status !== 0) {
    throw new Error(
      `Metal probe exited with ${result.status}. ${result.stderr.toString()}`
    );
  }
  return true;
}

function readFrame(frame: string): unknown {
  const script = `
    ObjC.import("AppKit");
    function run([file]) {
      const image = $.NSBitmapImageRep.imageRepWithContentsOfFile(file);
      const width = Number(image.pixelsWide);
      const height = Number(image.pixelsHigh);
      const pixel = image.colorAtXY(Math.floor(width / 2), Math.floor(height / 2));
      return JSON.stringify({
        width, height,
        rgba: [pixel.redComponent, pixel.greenComponent, pixel.blueComponent, pixel.alphaComponent],
      });
    }
  `;
  return JSON.parse(
    execFileSync(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", script, frame],
      {
        encoding: "utf8",
        timeout: 10_000,
      }
    )
  );
}

function fixtureResponse(command?: { cmd: string; access: string }) {
  const item = command
    ? {
        type: "function_call",
        id: "fc_film",
        call_id: "call_film",
        name: "exec_command",
        arguments: JSON.stringify(command),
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
