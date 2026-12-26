import { describe, expect, it } from "vitest";
import { ToolReport } from "./tool-report";

describe("ToolReport", () => {
  it("requires a strict bounded history projection, including nested values", () => {
    const report = {
      kind: "web",
      action: "search",
      query: "editor",
      hits: [{ title: "Docs", url: "https://grida.co/docs" }],
    };
    expect(ToolReport.valid(report)).toBe(true);
    for (const invalid of [
      { ...report, rawInput: {} },
      { ...report, action: "run" },
      { ...report, hits: [{ ...report.hits[0], id: "wire-id" }] },
      { ...report, hits: Array(9).fill(report.hits[0]) },
      { ...report, query: "x ".repeat(256) },
      { kind: "command", output: "x ".repeat(2049) },
      { kind: "wait", durationMs: -1 },
      { kind: "other", name: "<script>" },
      {
        kind: "edit",
        files: [{ path: "a.ts", before: "ok", after: "unsafe\u202e" }],
      },
      { kind: "mcp", name: "lookup", progress: "API_KEY=abc" },
    ])
      expect(ToolReport.valid(invalid)).toBe(false);
  });
  it("keeps public https links without query strings, fragments or credentials", () => {
    expect(ToolReport.link("https://grida.co/docs?ref=abc#title")).toBe(
      "https://grida.co/docs"
    );
    for (const url of [
      "javascript:alert(1)",
      "file:///home/private",
      "http://grida.co/",
      "https://me:pass@grida.co/",
      "https://127.0.0.1/",
      "https://[::1]/",
      "https://169.254.169.254/",
      "https://a.local/",
      "https://intranet/",
      "https://a.internal/",
      "https://grida.co:8080/",
      "https://grida.co/.env",
      "https://grida.co/%2e%2e/file",
      "https://grida.co/secret",
    ])
      expect(ToolReport.link(url)).toBeUndefined();
    expect(
      ToolReport.valid({
        kind: "web",
        action: "open",
        url: "https://grida.co/?query=abc",
      })
    ).toBe(false);
  });
  it("bounds path labels and drops sensitive or active text from every operation", () => {
    expect(ToolReport.path("docs/Chapter 1.md")).toBe(true);
    for (const value of [
      ".env",
      "../keys",
      "legal/.keys",
      "/home/user",
      "C:\\Users\\user",
      "cert.pem",
      "credentials.json",
      "a\u202eb",
    ]) {
      expect(ToolReport.path(value)).toBe(false);
      expect(
        ToolReport.valid({ kind: "file", action: "read", path: value })
      ).toBe(false);
    }
    for (const value of [
      "cat ~/.ssh/config",
      "cd /Users/a/Documents",
      "cat .env",
      "cat src/.config",
      "printenv",
      "curl -u abc:def",
      "cat ../../foo",
      "cd /tmp",
      "cat ~/.aws/config",
      "Bearer xyz",
      "ghp_123",
      "sk-example",
      "https://grida.co",
      "a@grida.co",
      "printf \u0000",
    ]) {
      expect(ToolReport.valid({ kind: "command", command: value })).toBe(false);
      expect(
        ToolReport.valid({
          kind: "edit",
          files: [{ path: "a", before: "", after: value }],
        })
      ).toBe(false);
    }
  });
});
