import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, vi } from "vitest";
import { resolveFilmHost, supportsFilm } from "../../film-extension.mjs";
import { FilmCommand } from "./film-command";
import { NativeAgentChat } from "./native-agent-chat";
import { NativeCommandProfiles } from "./native-agent-command-profile";

// Login capture is cached for the lifetime of Main. Give these scenarios one
// clean home, with no developer shell settings or release runner credentials.
beforeAll(async () => {
  // The package store must sit outside Act's shared /tmp write grant.
  const home = await fs.mkdtemp(
    path.join(await fs.realpath(os.homedir()), ".grida-command-home-")
  );
  const shell = path.join(home, "login-shell");
  await fs.writeFile(
    shell,
    '#!/bin/sh\nexec /usr/bin/env -i -0 PATH=/usr/bin:/bin HOME="${0%/*}"\n',
    { mode: 0o700 }
  );
  vi.stubEnv("HOME", home);
  vi.stubEnv("SHELL", shell);
  return async () => {
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  };
});

export type CommandOutcome = {
  status: string;
  content: [string];
  structured: unknown;
};

type Command = {
  cmd: string;
  access: string;
  directory?: string;
  yield_time_ms?: number;
};

/** Only the provider is simulated. Main and the packaged host admit and confine the command. */
export async function runPackagedCommand({
  resourcesPath,
  command,
  mode = "act",
  retainUntilStop = false,
  packageApproval,
  prepare,
  verify,
}: {
  resourcesPath: string;
  command: Command;
  mode?: "act" | "plan";
  retainUntilStop?: boolean;
  packageApproval?: {
    decision: "approve_once" | "decline";
    destinations?: readonly string[];
  };
  prepare?: (cwd: string, scratch: string) => Promise<void>;
  verify?: (result: CommandOutcome, cwd: string) => Promise<void> | void;
}) {
  const resources = await fs.realpath(resourcesPath);
  // Act can write to shared /tmp as well as the project. The probe needs a
  // parent outside both grants to distinguish the two sides of the boundary.
  const scratch = await fs.mkdtemp(
    path.join(await fs.realpath(os.homedir()), ".grida-packaged-command-")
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
    const env = await NativeCommandProfiles.programEnvironment();
    expect(Object.keys(env).sort()).toEqual(["HOME", "PATH"]);
    await fs.mkdir(cwd, { mode: 0o700 });
    expect(env.HOME).toBe(os.homedir());
    await prepare?.(cwd, scratch);
    chat = await NativeAgentChat.start({
      resourcesPath: resources,
      cwd,
      stateDirectory,
      configHome,
      workspace: {
        id: randomBytes(8).toString("hex"),
        primary: { id: "project", name: "Film fixture", path: cwd },
        additionalReadRoots: [],
        protectedPaths: [resources, stateDirectory, configHome],
        allowScopedAccess: true,
      },
      bundledCommands: async () => {
        if (!supportsFilm(process.platform, process.arch)) return [];
        const runtime = await resolveFilmHost({
          isPackaged: true,
          resourcesPath: resources,
        });
        const commandPin = await FilmCommand.resolve(runtime);
        if (!commandPin)
          throw new Error("The packaged Film CLI was not admitted.");
        return [commandPin];
      },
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
    await chat.submit(session, "run-command", "Check the project.", mode);
    if (packageApproval) {
      const root = path.join(env.HOME, ".grida-python");
      // The directory grant covers one command. Its HTTPS connections
      // receive separate reviews while that same process is running.
      for (const host of [undefined, ...(packageApproval.destinations ?? [])]) {
        const review = await vi.waitFor(
          async () => {
            const snapshot = await chat!.observe(session);
            const pending = await chat!.approvals(session, snapshot);
            expect(pending).toHaveLength(1);
            return pending[0];
          },
          { timeout: 15_000 }
        );
        expect(review).toMatchObject({
          tool: "exec_command",
          command: command.cmd,
          directory: "python-packages",
          access: "read_write",
          root,
          cwd: root,
          managedNetwork: true,
          scope: {
            resolvedCwd: root,
            writeRoots: expect.arrayContaining([root]),
          },
        });
        if (host)
          expect(review).toMatchObject({ network: { host, port: 443 } });
        else expect(review).not.toHaveProperty("network");
        await chat.answerApproval(session, review, packageApproval.decision);
      }
    }
    await vi.waitFor(
      async () => {
        expect((await chat!.observe(session)).latest?.status).toBe("succeeded");
      },
      { timeout: 15_000 + (command.yield_time_ms ?? 0) }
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
    if (packageApproval?.decision === "decline") {
      expect(output).toContain("permission_declined");
      return;
    }
    const result = JSON.parse(output!) as CommandOutcome;
    expect(result).toMatchObject({
      status: "succeeded",
      content: [
        expect.stringContaining(
          retainUntilStop
            ? "Process running with session ID"
            : "Process exited with code 0"
        ),
      ],
    });
    await verify?.(result, cwd);
    if (retainUntilStop) {
      const running = await chat.listBackgroundProcesses(session);
      expect(running).toMatchObject([
        { command: command.cmd, state: "running" },
      ]);
      const ids = [running[0].processId];
      expect(await chat.stopBackgroundProcesses(session, ids)).toEqual(ids);
      expect(await chat.listBackgroundProcesses(session)).toMatchObject([
        { processId: ids[0], state: "ended" },
      ]);
    }
  } finally {
    try {
      await chat?.close();
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }
}

function fixtureResponse(command?: Command) {
  const item = command
    ? {
        type: "function_call",
        id: "fc_command",
        call_id: "call_command",
        name: "exec_command",
        arguments: JSON.stringify(command),
        status: "completed",
      }
    : {
        type: "message",
        id: "command_fixture_message",
        role: "assistant",
        status: "completed",
        content: [
          { type: "output_text", text: "Project checked.", annotations: [] },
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

export function hostHasAppleSiliconMetal(scratch: string) {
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
