import { describe, expect, it } from "vitest";
import type { ToolReport } from "../../../editor/lib/agent-chat/tool-report";
import { AcpToolReport } from "./acp-tool-report";

type Update = Parameters<typeof AcpToolReport.read>[1];
function read(update: Partial<Update>, previous?: ToolReport) {
  return AcpToolReport.read(
    "/project",
    { ...update, sessionUpdate: "tool_call_update", toolCallId: "private-id" },
    previous
  );
}

describe("ACP tool disclosures", () => {
  it("recognizes the login-shell command and subsequent subagent wait without retaining private thread data", () => {
    const command = read({
      kind: "execute",
      name: "exec_command",
      title: "wc -l beta.md",
      rawInput: { command: "/bin/zsh -lc 'wc -l beta.md'", cwd: "/project" },
    });
    expect(
      read(
        {
          status: "completed",
          _meta: {
            terminal_output: { data: "       1 beta.md" },
            terminal_exit: { exit_code: 0 },
          },
        },
        command
      )
    ).toEqual({
      kind: "command",
      command: "wc -l beta.md",
      output: "       1 beta.md",
      exitCode: 0,
    });
    const rawInput = {
      senderThreadId: "root",
      receiverThreadIds: ["private-child"],
      agentsStates: { child: { message: "private" } },
      prompt: "delegated text",
    };
    const wait = read({ kind: "other", title: "wait", rawInput });
    expect(wait).toEqual({ kind: "agents", action: "wait", count: 1 });
    expect(read({ status: "completed" }, wait)).toEqual(wait);
    expect(
      read({
        title: "Wait for agent activity",
        rawInput: { receiverThreadIds: [] },
      })
    ).toEqual({ kind: "agents", action: "wait" });
    expect(read({ title: "sendInput", rawInput })).toEqual({
      kind: "agents",
      action: "send",
      count: 1,
    });
    expect(read({ title: "wait", kind: "other" })).toBeUndefined();
    expect(
      read({ name: "ToolSearch", rawInput: { query: "select:TodoWrite" } })
    ).toEqual({ kind: "tools", query: "select:TodoWrite" });
  });

  it("projects Codex search, open and find live or replayed without leaking identifiers", () => {
    expect(
      read({
        kind: "search",
        rawInput: {
          type: "webSearch",
          id: "wire-id",
          action: { type: "search", queries: ["tools", "editor"] },
        },
      })
    ).toEqual({ kind: "web", action: "search", query: "tools, editor" });
    const url = "https://grida.co/docs";
    expect(
      read({
        kind: "search",
        title: "Open page: ...",
        rawInput: { action: { type: "openPage", url } },
      })
    ).toEqual({ kind: "web", action: "open", url });
    expect(
      read({
        rawInput: {
          type: "webSearch",
          action: { type: "findInPage", pattern: "layers", url },
        },
      })
    ).toEqual({ kind: "web", action: "find", query: "layers", url });
  });
  it("collects only declared web sources and discards Claude response prose", () => {
    const start = read({ name: "WebSearch", rawInput: { query: "design" } });
    const web = read(
      {
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Results:\nGrida (https://grida.co/?id=123)\nPrivate (http://localhost/private)\nnot a source",
            },
          },
          {
            type: "content",
            content: {
              type: "resource_link",
              name: "Docs",
              uri: "https://grida.co/docs",
            },
          },
        ],
      },
      start
    );
    expect(web).toEqual({
      kind: "web",
      action: "search",
      query: "design",
      hits: [
        { title: "Grida", url: "https://grida.co/" },
        { title: "Docs", url: "https://grida.co/docs" },
      ],
    });
    expect(read({ status: "completed" }, web)).toEqual(web);
    expect(
      read({
        name: "WebFetch",
        rawInput: { url: "https://grida.co", prompt: "private" },
      })
    ).toEqual({ kind: "web", action: "open", url: "https://grida.co/" });
  });
  it("accepts complete bounded command transcripts, never isolated chunks, titles or raw payloads", () => {
    const start = read({
      kind: "execute",
      title: "unsafe",
      rawInput: { command: "/bin/zsh -lc 'git status'", cwd: "/project" },
    });
    expect(start).toEqual({ kind: "command", command: "git status" });
    expect(
      read({ _meta: { terminal_output: { data: "partial" } } }, start)
    ).toEqual(start);
    expect(
      read({
        kind: "execute",
        rawInput: { command: "/bin/bash -c 'cat /Users/work/project/data'" },
      })
    ).toBeUndefined();
    expect(
      read(
        {
          _meta: {
            terminal_exit: { exit_code: 0 },
            terminal_output: { data: "partial" },
          },
          content: [
            { type: "content", content: { type: "text", text: "complete" } },
          ],
        },
        start
      )
    ).toEqual({ ...start, output: "complete", exitCode: 0 });
    const done = read(
      {
        _meta: {
          terminal_output: { data: "ok\n".repeat(1800) },
          terminal_exit: { exit_code: 0 },
        },
      },
      start
    );
    expect(done).toEqual({
      ...start,
      output: "ok\n".repeat(1800).slice(0, 4096),
      exitCode: 0,
      truncated: true,
    });
    expect(
      read(
        {
          _meta: {
            terminal_output: { data: "ok\n".repeat(1800) + "secret" },
            terminal_exit: { exit_code: 1 },
          },
        },
        start
      )
    ).toEqual({ ...start, exitCode: 1 });
    expect(
      read({
        kind: "execute",
        title: "git status",
        rawOutput: { command: "echo unsafe" },
      })
    ).toBeUndefined();
    expect(
      read({ kind: "execute", rawInput: { command: "cat .env" } })
    ).toBeUndefined();
    expect(
      read({
        rawInput: { command: "echo ok" },
        _meta: { claudeCode: { toolName: "Bash" } },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "\x60\x60\x60console\nok\n\x60\x60\x60",
            },
          },
        ],
      })
    ).toEqual({ kind: "command", command: "echo ok", output: "ok" });
  });
  it("retains workspace-relative whole changes, clears empty snapshots and skips mixed or sensitive blocks", () => {
    const diff = {
      type: "diff" as const,
      path: "/project/src/a.ts",
      oldText: "one",
      newText: "two",
    };
    const report = read({
      content: [
        diff,
        { ...diff, path: "/project/.env" },
        { ...diff, newText: "password" },
      ],
    });
    expect(report).toEqual({
      kind: "edit",
      files: [{ path: "src/a.ts", before: "one", after: "two" }],
      truncated: true,
    });
    expect(read({ content: null }, report)).toEqual(report);
    expect(read({ content: [] }, report)).toBeUndefined();
    expect(
      read({
        content: [
          diff,
          { type: "content", content: { type: "text", text: "unrelated" } },
        ],
      })
    ).toBeUndefined();
  });
  it("classifies named file operations and recognized structured labels", () => {
    expect(
      read({ kind: "read", title: "List files in '/project/docs'" })
    ).toEqual({ kind: "file", action: "list", path: "docs" });
    expect(
      read({ kind: "search", title: "Search for 'theme' in src" })
    ).toEqual({ kind: "file", action: "search", query: "theme", path: "src" });
    expect(
      read({ name: "Read", rawInput: { file_path: "/project/README.md" } })
    ).toEqual({ kind: "file", action: "read", path: "README.md" });
    expect(
      read({ name: "Grep", rawInput: { pattern: "theme", path: "../outside" } })
    ).toEqual({ kind: "file", action: "search", query: "theme" });
  });
  it("reports extension names and progress without arguments, raw results or actions", () => {
    const named = { kind: "mcp", name: "lookup", server: "docs" };
    const start = read({
      _meta: { is_mcp_tool_call: true },
      rawInput: {
        server: "docs",
        tool: "lookup",
        arguments: { secret: "private" },
      },
    });
    expect(start).toEqual(named);
    expect(
      read({ name: "mcp__docs__lookup", rawOutput: { data: "private" } })
    ).toEqual(named);
    expect(
      read({ _meta: { mcp_output_delta: { data: "Almost done" } } }, start)
    ).toEqual({ ...named, progress: "Almost done" });
    expect(read({ name: "Skill", rawInput: { skill: "video" } })).toEqual({
      kind: "skill",
      name: "video",
    });
    expect(
      read({ name: "mcp__grida__read_skill", rawInput: { name: "video" } })
    ).toEqual({ kind: "skill", name: "video" });
    expect(read({ name: "Checklist", rawInput: { data: "private" } })).toEqual({
      kind: "other",
      name: "Checklist",
    });
    expect(read({ title: "Sleep 3s", rawInput: { durationMs: 3000 } })).toEqual(
      { kind: "wait", durationMs: 3000 }
    );
    const review = read({
      title: "Guardian Review",
      rawInput: {
        review: { status: "pending" },
        action: { command: "private" },
      },
    });
    expect(
      read(
        {
          rawOutput: {
            review: {
              status: "approved",
              riskLevel: "low",
              rationale: "Read only",
            },
          },
        },
        review
      )
    ).toEqual({
      kind: "review",
      status: "approved",
      risk: "low",
      reason: "Read only",
    });
  });
});
