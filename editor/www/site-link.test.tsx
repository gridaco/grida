import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import SiteLink from "./site-link";

// Both implementations render an anchor. Mark links that opt into Next routing.
vi.mock("next/link", () => ({
  default: (props: React.ComponentProps<"a">) => (
    <a data-next-link="" {...props} />
  ),
}));

describe("SiteLink", () => {
  it.each(["/blog", "/bundle", "/docs", "/examples", "/fx"])(
    "leaves %s and its descendants to the browser",
    (root) => {
      for (const href of [root, root + "/?q=test", root + "/one/two#section"]) {
        const html = renderToStaticMarkup(
          <SiteLink href={href}>Open</SiteLink>
        );
        expect(html).toBe(`<a href="${href}">Open</a>`);
      }
    }
  );

  it.each([
    "/join-slack",
    "/privacy?from=footer",
    "/terms/",
    "/cookies-policy#choices",
    "https://github.com/gridaco",
    "//fonts.grida.co",
    "mailto:hello@grida.co",
  ])("uses a plain anchor for %s", (href) => {
    const html = renderToStaticMarkup(
      <SiteLink href={href} target="_blank" rel="noopener">
        Open
      </SiteLink>
    );
    expect(html).toBe(
      `<a href="${href}" target="_blank" rel="noopener">Open</a>`
    );
  });

  it.each([
    "/",
    "/pricing?from=/examples",
    "/sign-in",
    "/figma/vscode",
    "/svg/examples/default",
    "/examples-other",
    "/docs-preview",
    "/privacy/settings",
  ])("keeps %s on the app router", (href) => {
    const html = renderToStaticMarkup(<SiteLink href={href}>Open</SiteLink>);
    expect(html).toContain("data-next-link");
    expect(html).toContain(`href="${href}"`);
  });
});
