import type { NativeChatMessage } from "@grida/desktop-bridge";
import { describe, expect, it } from "vitest";
import { transcript_find_text } from "./transcript-find-text";

function assistant(text: string) {
  return transcript_find_text.of({ messageId: "a", role: "assistant", text });
}

function user(text: string, context?: Partial<NativeChatMessage>) {
  return transcript_find_text.of({
    messageId: "u",
    role: "user",
    text,
    ...context,
  });
}

describe("transcript_find_text.normalize", () => {
  it("collapses whitespace without changing case or Unicode", () => {
    expect(
      transcript_find_text.normalize("  東京 🗺️\n\tGrida   한국어  ")
    ).toBe("東京 🗺️ Grida 한국어");
  });
});

describe("transcript_find_text.of", () => {
  it("preserves inline adjacency across emphasis, links, escapes and code", () => {
    const text =
      "Re**view** [the *draft*](https://internal.invalid) &amp; `cmd+f`.";
    expect(assistant(text)).toBe("Review the draft & cmd+f.");
    expect(user(text)).toBe("Review the draft & cmd+f.");
  });

  it("separates paragraphs, list items, tables and code without indexing Markdown syntax", () => {
    const text = [
      "# Results",
      "",
      "- **Orange**",
      "- ~~Yellow~~",
      "",
      "| A | B |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      "```ts",
      "const x = '[name](url)';",
      "```",
    ].join("\n");
    expect(assistant(text)).toBe(
      "Results Orange Yellow A B 1 2 const x = '[name](url)';"
    );
  });

  it("matches rendered line breaks and leaves literal composer markup alone", () => {
    expect(assistant("red<br>blue<BR />green")).toBe("red blue green");
    expect(user("red<br>blue")).toBe("red<br>blue");
  });

  it("keeps unsupported composer syntax literal", () => {
    expect(user("# **Heading**\n\n- [x] boxed\n\n~~raw~~")).toBe(
      "# **Heading** - [x] boxed ~~raw~~"
    );
  });

  it("keeps pasted code literal and respects separate fenced blocks", () => {
    const code = "```md\n[visible](literal)\n```";
    expect(assistant(code)).toBe("[visible](literal)");
    expect(assistant(code + "\n**between**\n" + code)).toBe(
      "[visible](literal) between [visible](literal)"
    );
    const graph = "```mermaid\ngraph LR\n```";
    expect(user(graph)).toBe("```mermaid graph LR ```");
  });

  it("includes visible workspace and bound skill labels without their paths or identifiers", () => {
    const uri = "grida-skill:slides@" + "1".repeat(64);
    const text =
      "Use [$slides](" +
      uri +
      ') on [Plan.md](<./private/Plan.md> "Workspace file").';
    expect(
      user(text, {
        displayParts: [
          { kind: "skill", version: 1, data: { name: "slides", uri } },
        ],
      })
    ).toBe("Use slides on Plan.md.");
    expect(user("Use $slides.")).toBe("Use $slides.");
  });

  it("uses quoted prompts and formatted answers in display order without duplicate fallback text", () => {
    expect(
      user("**Print**", {
        questionReply: { waitId: "w", question: "Which *format*?" },
      })
    ).toBe("Which *format*? Print");
    expect(
      user("Plain fallback", {
        questionReplies: [
          {
            waitId: "w",
            id: "one",
            question: "Which format?",
            answer: "**Print**",
          },
          {
            waitId: "w",
            id: "two",
            question: "Which color?",
            answer: "Not shown",
            skipped: true,
          },
        ],
      })
    ).toBe("Which format? Print Which color? Skipped");
  });

  it("omits assistant link metadata, inline images and detached attachment labels", () => {
    expect(
      assistant(
        "See [notes][n] ![preview](secret.svg)\n\n[n]: https://secret.invalid"
      )
    ).toBe("See notes");
    expect(user("", { attachments: [{ name: "secret.svg" }] })).toBe("");
  });

  it("keeps occurrences beyond the chat tab preview limit", () => {
    expect(assistant("a".repeat(20000) + " **last**")).toMatch(/ last$/);
  });
});
