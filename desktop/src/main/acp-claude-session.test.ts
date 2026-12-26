// GRIDA-SEC-004 — Check the Claude session and control boundary.
import { describe, expect, it } from "vitest";
import { ClaudeSession, sessionArgs, sessionInput } from "./acp-claude-session";
import { ClientError } from "./acp-client";

const id = "df845d1f-5e8c-4e74-a125-cfea19fc1fa9";
const from = "16fa240b-20c4-4e6c-9864-1f666545ca53";
const at = "2293d086-9dca-42a9-84cf-cbc8250b9c18";

describe("Claude session launch policy", () => {
  it.each(["default", "auto", "acceptEdits", "plan", "dontAsk"])(
    "keeps %s restricted to approved tools and explicit MCP servers",
    (mode) => {
      const args = sessionArgs({ id, mode });
      expect(args).toEqual(
        expect.arrayContaining([
          "--restricted",
          "--strict-mcp-config",
          "--setting-sources=",
          "--permission-prompt-tool=stdio",
          "--permission-mode=" + mode,
          "--session-id=" + id,
        ])
      );
      const tools = args?.filter((arg) => arg.startsWith("--tools="));
      expect(tools).toHaveLength(1);
      expect(tools?.[0].slice("--tools=".length).split(",").sort()).toEqual([
        "Edit",
        "EnterPlanMode",
        "ExitPlanMode",
        "Glob",
        "Grep",
        "Read",
        "TodoWrite",
        "ToolSearch",
        "Write",
      ]);
      expect(args).not.toContain("--allow-dangerously-skip-permissions");
      expect(args).not.toContain("--fork-session");
      expect(args).not.toContainEqual(expect.stringMatching(/^--resume/));
    }
  );

  it("resumes only the host-selected session, optionally at a message", () => {
    const args = sessionArgs({ from, mode: "plan" }, from);
    expect(args).toContain("--restricted");
    expect(args).toContain("--permission-mode=plan");
    expect(args).toContain("--resume=" + from);
    expect(args).not.toContainEqual(expect.stringMatching(/^--session-id/));
    expect(args).not.toContainEqual(
      expect.stringMatching(/^--resume-session-at/)
    );
    expect(sessionArgs({ from, mode: "plan", at }, from)).toContain(
      "--resume-session-at=" + at
    );
  });

  it("rejects mismatched sessions, invented branches and unattached cursors", () => {
    const mode = "default";
    expect(sessionArgs({ from, mode })).toBeUndefined();
    expect(sessionArgs({ from, mode }, id)).toBeUndefined();
    expect(sessionArgs({ id, mode }, from)).toBeUndefined();
    expect(sessionArgs({ id, from, mode }, from)).toBeUndefined();
    expect(sessionArgs({ id, from, mode, fork: true }, from)).toBeUndefined();
    expect(sessionArgs({ id, mode, fork: false })).toBeUndefined();
    expect(sessionArgs({ id, mode, at })).toBeUndefined();
  });

  it("rejects malformed headers, invalid identifiers and unsupported modes", () => {
    for (const header of [null, [], 1, id, {}, { id }, { mode: "plan" }])
      expect(sessionArgs(header)).toBeUndefined();
    for (const value of [
      "",
      "text",
      "--help",
      id + "\n",
      "../" + id,
      1,
      null,
    ]) {
      expect(sessionArgs({ id: value, mode: "plan" })).toBeUndefined();
      expect(
        sessionArgs({ from, at: value, mode: "plan" }, from)
      ).toBeUndefined();
      expect(
        sessionArgs({ from: value, mode: "plan" }, String(value))
      ).toBeUndefined();
    }
    for (const mode of ["bypassPermissions", "full", "plan --help", ["plan"]])
      expect(sessionArgs({ id, mode })).toBeUndefined();
  });

  it("keeps command paths, arguments, settings and environment in Main", () => {
    for (const extra of [
      { cwd: "/tmp" },
      { cli: "/usr/bin/true" },
      { args: ["--help"] },
      { env: { PATH: "/tmp" } },
      { tools: ["Bash", "WebFetch"] },
      { settings: {} },
      { mcpServers: {} },
    ]) {
      expect(sessionArgs({ id, mode: "default", ...extra })).toBeUndefined();
      expect(
        sessionArgs({ from, mode: "plan", ...extra }, from)
      ).toBeUndefined();
    }
  });

  it.runIf(process.platform === "darwin")(
    "rejects a signed system executable that is not Claude",
    async () => {
      await expect(ClaudeSession.verify("/usr/bin/true")).rejects.toThrow(
        ClientError
      );
    }
  );
});

describe("Claude session control", () => {
  const control = (subtype: string, fields = {}) => ({
    type: "control_request",
    request: { subtype, ...fields },
  });
  const init = control("initialize", {
    hooks: {},
    mcpServers: {
      grida: { type: "http", url: "http://127.0.0.1:12345/mcp", headers: {} },
    },
  });
  async function relay(...frames: unknown[]) {
    const stream = sessionInput();
    const lines = frames.map((f) => JSON.stringify(f)).join("\n") + "\n";
    const output = (async () => {
      let text = "";
      for await (const chunk of stream) text += chunk.toString();
      return text
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s));
    })();
    stream.write(lines.slice(0, 7));
    stream.end(lines.slice(7));
    return output;
  }
  it("passes split frames, the Grida bridge, account reads, permissions and model settings", async () => {
    const frames = [
      init,
      control("generate_session_title", {
        description: "Branch",
        persist: true,
      }),
      control("get_usage"),
      control("get_context_usage"),
      control("set_model", { model: "example" }),
      control("apply_flag_settings", { settings: { effortLevel: "low" } }),
      control("set_permission_mode", { mode: "plan" }),
      { type: "user", message: "私のファイル" },
      { type: "control_response", response: {} },
      control("interrupt"),
    ];
    expect(await relay(...frames)).toEqual(frames);
  });
  it("refuses an extra server or settings injected into initialization", async () => {
    for (const fields of [
      { settings: { plugins: {} } },
      { mcpServers: { grida: { type: "stdio", command: "test" } } },
      { mcpServers: { grida: { type: "http", url: "https://example.org/" } } },
      { mcpServers: { other: { type: "http", url: "http://127.0.0.1:12/" } } },
      {
        mcpServers: {
          grida: { type: "http", url: "http://127.0.0.1:12/", command: "test" },
        },
      },
    ])
      await expect(relay(control("initialize", fields))).rejects.toThrow(
        "Invalid Claude session"
      );
  });
  it("rejects new authority and unexpected control frames on a running connection", async () => {
    const user = { type: "user", message: "hi" };
    await expect(relay(user)).rejects.toThrow("Invalid Claude session");
    for (const frame of [
      init,
      control("apply_flag_settings", { settings: { env: {} } }),
      control("set_permission_mode", { mode: "bypassPermissions" }),
      control("mcp_set_servers"),
      { type: "update_environment_variables", variables: {} },
      control("unknown"),
    ]) {
      await expect(relay(init, frame)).rejects.toThrow(
        "Invalid Claude session"
      );
    }
  });
});
