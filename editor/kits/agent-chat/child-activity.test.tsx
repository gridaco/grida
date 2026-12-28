import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ChildActivity } from "@/lib/agent-chat/child-activity";
import { ChildActivityView } from "./child-activity";

// Include the disclosure body in server-rendered assertions. The real
// ActivityGroup and trigger still supply the identity, labels and semantics.
vi.mock("@app/ui/ai-elements/task", async (load) => {
  const elements = await load<typeof import("@app/ui/ai-elements/task")>();
  return {
    ...elements,
    Task: (props: import("@app/ui/ai-elements/task").TaskProps) => (
      <elements.Task {...props} defaultOpen />
    ),
  };
});

const child: ChildActivity = {
  id: "371b0679-c962-4b33-a772-aa56b4c8d055",
  name: "Reviewer",
  status: "running",
  text: "",
  tools: [],
};

function render(changes: Partial<ChildActivity>, active = true) {
  return renderToStaticMarkup(
    <ChildActivityView child={{ ...child, ...changes }} active={active} />
  );
}

describe("Child activity", () => {
  it("identifies the parent and child and preserves the order of public text and tools", () => {
    const html = render(
      {
        parentId: "a6b81753-7a80-4976-91f1-b13ac5f0b720",
        parentName: "Writer",
        assignment: "Check the title",
        text: "Inspecting title.Heading <a>here</a>",
        status: "completed",
        tools: [
          {
            id: "86d6e910-502e-4b59-a97b-371c228c00de",
            title: "Read file",
            status: "completed",
            textOffset: "Inspecting title.".length,
          },
        ],
      },
      false
    );
    expect(html).toContain("Writer › Reviewer finished");
    expect(html).toContain('data-child-identity="' + child.id + '"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toMatch(
      /Check the title.*Inspecting title.*Read file.*Heading &lt;a&gt;here/
    );
    expect(html).not.toMatch(/<form|<a[\s>]|<img/);
  });

  it("reports waiting only while live and never claims success for interrupted work", () => {
    const waiting = render({ waiting: true });
    expect(waiting).toContain("Reviewer is waiting for input");
    expect(waiting).not.toContain("<button");
    const saved = render(
      {
        waiting: true,
        tools: [
          {
            id: "86d6e910-502e-4b59-a97b-371c228c00de",
            title: "Fetch",
            status: "running",
          },
        ],
        truncated: true,
      },
      false
    );
    expect(saved).toContain("Reviewer · status unknown");
    expect(saved).toContain("Status unknown");
    expect(saved).toContain("Only part");
    expect(saved).not.toMatch(/is waiting|Running|finished/i);
  });

  it("distinguishes cancelled and failed assignments", () => {
    expect(render({ status: "cancelled" })).toContain("Reviewer stopped");
    expect(render({ status: "failed" })).toContain("Reviewer failed");
  });
});
