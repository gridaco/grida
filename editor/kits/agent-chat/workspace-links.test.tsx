import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown } from "streamdown";
import { workspace_links } from "./workspace-links";

function render(markdown: string, open: ((path: string) => void) | null) {
  return renderToStaticMarkup(
    <workspace_links.Opener.Provider value={open}>
      <Streamdown
        mode="static"
        rehypePlugins={workspace_links.rehypePlugins}
        components={workspace_links.components}
      >
        {markdown}
      </Streamdown>
    </workspace_links.Opener.Provider>
  );
}

describe("workspace_links", () => {
  it("opens the same file for a relative link and its file URL, decoding once", () => {
    expect(workspace_links.filePath("mix%20%2520.mp3")).toBe("mix %20.mp3");
    expect(workspace_links.filePath("file:///music/mix%20%2520.mp3")).toBe(
      "/music/mix %20.mp3"
    );
  });

  it("recognizes workspace paths and leaves web links alone", () => {
    expect(workspace_links.path("make-space-for-wonder.svg")).toBe(
      "make-space-for-wonder.svg"
    );
    expect(workspace_links.path("kit/site/index.html")).toBe(
      "kit/site/index.html"
    );
    expect(workspace_links.path("./poster.svg")).toBe("./poster.svg");
    expect(workspace_links.path("file:///Users/me/My%20Kit/a.svg")).toBe(
      "/Users/me/My Kit/a.svg"
    );
    for (const href of [
      "https://grida.co",
      "mailto:hi@example.com",
      "#section",
      "//cdn.example.com/a.js",
      "javascript:alert(1)",
      "",
    ])
      expect(workspace_links.path(href)).toBeNull();
  });

  it("names files in the workspace's root-relative form", () => {
    expect(workspace_links.workspacePath("make-space-for-wonder.svg")).toBe(
      "/make-space-for-wonder.svg"
    );
    expect(workspace_links.workspacePath("./kit/./index.html")).toBe(
      "/kit/index.html"
    );
    expect(workspace_links.workspacePath("/kit/index.html")).toBe(
      "/kit/index.html"
    );
    expect(workspace_links.workspacePath("../secret.txt")).toBeNull();
    expect(workspace_links.workspacePath("kit/../../x")).toBeNull();
  });

  it("renders a relative file link as an openable link instead of blocking it", () => {
    const html = render(
      "Created [Make Space for Wonder](make-space-for-wonder.svg).",
      () => {}
    );
    expect(html).not.toContain("[blocked]");
    expect(html).toContain('title="make-space-for-wonder.svg"');
    expect(html).toContain("Make Space for Wonder</a>");
  });

  it("shows workspace file links as text when the host cannot open them", () => {
    const html = render(
      "See [the kit](kit/index.html) and [the poster](file:///fixture/poster.svg).",
      null
    );
    expect(html).not.toContain("[blocked]");
    expect(html).not.toContain("<a");
    expect(html).toContain("the kit");
    expect(html).toContain("the poster");
  });

  it("keeps web links and still refuses unsafe ones", () => {
    const html = render(
      "[Grida](https://grida.co), [GitHub](https://github.com/gridaco/grida), [other](https://github.com.example.org), and [bad](javascript:alert(1))",
      () => {}
    );
    expect(html).toContain(
      'href="https://grida.co/" data-chat-web-link="grida"'
    );
    expect(html).toContain(
      'href="https://github.com/gridaco/grida" data-chat-web-link="github"'
    );
    expect(html).toContain(
      'href="https://github.com.example.org/" data-chat-web-link="globe"'
    );
    expect(html).not.toContain("javascript:");
  });

  it.each([
    ["https://gist.github.com/user/example", "github"],
    ["https://www.figma.com/design/example", "figma"],
    ["https://linear.app/workspace/issue/ENG-123", "linear"],
    ["https://docs.google.com/document/u/0/d/example/edit", "google-drive"],
    ["https://docs.google.com/spreadsheets/d/example/edit", "google-drive"],
    ["https://docs.google.com/forms/d/example/edit", "globe"],
    ["https://drive.google.com/drive/folders/example", "google-drive"],
    ["https://workspace.slack.com/archives/example", "slack"],
    ["https://www.notion.com/templates/example", "notion"],
    ["https://workspace.notion.site/example", "notion"],
    ["https://slack.com.example.org/archives/example", "globe"],
  ])("uses the matching icon for %s", (href, icon) => {
    const html = render(`[Example](${href})`, null);
    expect(html).toContain(`href="${href}" data-chat-web-link="${icon}"`);
  });
});
