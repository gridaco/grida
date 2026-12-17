import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentApprovalPrompt } from "./agent-approval";

describe("AgentApprovalPrompt", () => {
  it.each([
    { tool: "create_thread", title: "Lighting", speed: "fast" },
    { tool: "send_message_to_thread", threadId: "other-id", ownerId: "a1" },
  ] as const)("shows the exact $tool action before a decision", (action) => {
    const html = renderToStaticMarkup(
      <AgentApprovalPrompt
        approval={{
          reviewId: "once",
          root: "/project",
          cwd: "/project",
          message: "yes\n\u202e<unsafe>",
          model: "model-1",
          reasoningEffort: "high",
          ...action,
        }}
        recipient={<span>Colour pass</span>}
        onDecision={() => {}}
      />
    );
    expect(html).toContain("/project");
    expect(html).toContain("model-1");
    expect(html).toContain("Reasoning high");
    expect(html).toContain("yes\\n\\u202e&lt;unsafe&gt;");
    expect(html).toContain("Allow once");
    expect(html).toContain("Decline");
    if (action.tool === "create_thread") {
      expect(html).not.toContain("Colour pass");
      expect(html).toContain("Lighting");
      expect(html).toContain("Speed fast");
    } else {
      expect(html).toContain("Colour pass");
      expect(html).toContain("other-id");
      expect(html).toContain("a1");
    }
  });

  it.each([true, false])(
    "shows the effective filesystem rights for a command with a listener (%s)",
    (listener) => {
      const html = renderToStaticMarkup(
        <AgentApprovalPrompt
          approval={{
            reviewId: "review",
            tool: "exec_command",
            root: "/project",
            command: "next start --hostname 127.0.0.1 --port 43123",
            cwd: "/project",
            executable: "/bin/sh",
            sandboxPermissions: "require_escalated",
            justification: "Start the requested local preview",
            environmentNames: ["PATH"],
            access: "read_write",
            network: listener
              ? { kind: "listen", port: 43123 }
              : { kind: "denied" },
            scope: {
              diskRead: true,
              resolvedExecutable: "/bin/sh",
              resolvedCwd: "/project",
              readRoots: [],
              writeRoots: ["/project"],
              runtimeRoots: [],
              privateTempWrite: true,
              environmentNames: ["PATH"],
            },
          }}
          onDecision={() => {}}
        />
      );
      expect(html).toContain("except protected locations");
      expect(html).toContain("keep running after this turn");
      expect(html).toContain("Start the requested local preview");
      expect(html).toContain("next start --hostname 127.0.0.1");
      expect(html).toContain("PATH");
      if (listener) {
        expect(html).toContain("Incoming TCP on port 43123.");
        expect(html).toContain("The command chooses the listen address.");
        expect(html).not.toContain("version-control metadata");
        expect(html).not.toContain("Network access denied");
      } else {
        expect(html).toContain("Network access denied");
        expect(html).toContain(
          "can change version-control metadata in the project"
        );
      }
      expect(html).not.toContain("disabled=");
    }
  );

  it("offers only decline for an escalation without verified permissions", () => {
    const html = renderToStaticMarkup(
      <AgentApprovalPrompt
        approval={{
          reviewId: "old-review",
          tool: "exec_command",
          root: "/project",
          command: "next start --hostname 127.0.0.1",
          executable: "/bin/sh",
          cwd: "/project",
          sandboxPermissions: "require_escalated",
          justification: "Start the requested local preview",
          environmentNames: [],
          access: "read",
          scope: {
            diskRead: true,
            resolvedExecutable: "/bin/sh",
            resolvedCwd: "/project",
            readRoots: [],
            writeRoots: ["/project"],
            runtimeRoots: [],
            privateTempWrite: true,
            environmentNames: [],
          },
        }}
        onDecision={() => {}}
      />
    );
    expect(html).toContain("could not verify");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Allow once/);
  });

  it("provides an action-specific explanation for a folder search", () => {
    const html = renderToStaticMarkup(
      <AgentApprovalPrompt
        approval={{
          reviewId: "read",
          tool: "search_text",
          root: "/reference",
          relativePath: "notes",
          query: "colour",
        }}
        onDecision={() => {}}
      />
    );
    expect(html).toContain(
      "The agent is asking for permission to search this folder."
    );
    expect(html).toContain('aria-label="File and permissions"');
    expect(html).toContain("Search &quot;colour&quot;");
  });
});
