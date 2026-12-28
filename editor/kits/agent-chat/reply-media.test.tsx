import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ChatMessageView } from "./message";
import { DesktopImagePolicy } from "@/lib/desktop/image-policy";
import { native_message_parts } from "@/lib/agent-chat/native-message-parts";
import { reply_media, ReplyImageSourceProvider } from "./reply-media";

const ROOT = "/Users/me/Grida Projects";
const CONTACT_SHEET = "Event Poster Kit.canvas/previews/contact-sheet.png";
const REFERENCE = encodeURI(CONTACT_SHEET);
const MEDIA_URL = `grida-workspace://workspace/current/${REFERENCE}`;
type Resolve = ReturnType<typeof reply_media.workspaceResolver>;

function render(
  text: string,
  resolve?: Resolve,
  role: "assistant" | "user" = "assistant",
  sources?: readonly string[]
) {
  const message = (
    <reply_media.Workspace value={resolve}>
      <ChatMessageView
        message={{ id: "reply", role, parts: [{ type: "text", text }] }}
      />
    </reply_media.Workspace>
  );
  return renderToStaticMarkup(
    sources ? (
      <ReplyImageSourceProvider sources={sources}>
        {message}
      </ReplyImageSourceProvider>
    ) : (
      message
    )
  );
}

describe("workspace reply images", () => {
  it("preserves the transcript table scroller and Copy with image resolution enabled", () => {
    const html = render(
      "| Slide | Status |\n| --- | --- |\n| Intro | Ready |",
      reply_media.workspaceResolver(ROOT, () => MEDIA_URL)
    );

    expect(html).toContain('data-transcript-table-viewport=""');
    expect(html).toContain('data-streamdown="table-wrapper"');
    expect(html).toContain('data-streamdown="table"');
    expect(html).toContain('aria-label="Copy table as Markdown"');
  });

  it.each([
    REFERENCE,
    `./${REFERENCE}`,
    `${encodeURI(ROOT)}/${REFERENCE}`,
    `file://${encodeURI(ROOT)}/${REFERENCE}`,
  ])("renders %s with current workspace media", (reference) => {
    const mediaUrl = vi.fn<(path: string) => string>(() => MEDIA_URL);
    const html = render(
      `![Event posters](${reference})`,
      reply_media.workspaceResolver(ROOT, mediaUrl)
    );

    expect(mediaUrl).toHaveBeenCalledWith(CONTACT_SHEET);
    expect(html).toContain(`<img src="${MEDIA_URL}" alt="Event posters"`);
    expect(html).toContain('aria-haspopup="dialog"');
  });

  it.each([
    "../secret.png",
    "%2e%2e/secret.png",
    "./%2e%2e%2fsecret.png",
    "%5csecret.png",
    "broken%ZZ.png",
    "/outside/poster.png",
    `file://${encodeURI(ROOT)}-other/poster.png`,
    `file://${encodeURI(ROOT)}/%2e%2e/poster.png`,
    `file://elsewhere${encodeURI(ROOT)}/poster.png`,
    "poster.svg",
  ])("keeps the caption for refused paths without reading %s", (reference) => {
    const mediaUrl = vi.fn<(path: string) => string>();
    const html = render(
      `![Poster](${reference})`,
      reply_media.workspaceResolver(ROOT, mediaUrl)
    );

    expect(mediaUrl).not.toHaveBeenCalled();
    expect(html).toContain("Image unavailable: Poster");
    expect(html).not.toContain("<img");
  });

  it("blocks raw privileged media URLs", () => {
    const mediaUrl = vi.fn<(path: string) => string>();
    const html = render(
      `![Other workspace](grida-workspace://workspace/other/cover.png)`,
      reply_media.workspaceResolver(ROOT, mediaUrl)
    );

    expect(mediaUrl).not.toHaveBeenCalled();
    expect(html).not.toContain('src="grida-workspace:');
  });

  it("keeps rendering the reply when raw image markup contains malformed Unicode", () => {
    const html = render(
      '<img src="poster\uD800.png" alt="Poster">',
      reply_media.workspaceResolver(ROOT, () => undefined)
    );
    expect(html).toContain("Image unavailable: Poster");
  });

  it("keeps the enclosing link as the action for a linked image", () => {
    const html = render(
      `[![Poster](${REFERENCE})](https://example.com/)`,
      reply_media.workspaceResolver(ROOT, () => MEDIA_URL)
    );
    expect(html).toMatch(/<a [^>]*href="https:\/\/example\.com\/"/);
    expect(html).toContain(`<img src="${MEDIA_URL}" alt="Poster"`);
    expect(html).not.toContain('aria-haspopup="dialog"');
  });

  // Every destination needs an explicit host, fallback or unsupported case.
  // Keep this exhaustive so a new action requires a development fixture.
  const project = reply_media.workspaceResolver(
    ROOT,
    () => MEDIA_URL
  )(REFERENCE);
  const outside = "file:///outside/cover.png";
  const open = vi.fn<(path: string) => void>();
  const readImage = vi.fn<(digest: string) => Promise<Uint8Array>>();
  const routes = {
    host: { reference: REFERENCE, project, open },
    "project-preview": { reference: REFERENCE, project, open: null },
    "retained-preview": {
      reference: outside,
      project: undefined,
      open,
      retained: {
        name: "cover.png",
        digest: "a".repeat(64),
        mime: "image/png",
        readImage,
      },
    },
    unavailable: { reference: outside, project: undefined, open },
  } satisfies Record<
    reply_media.ImageLinkAction["kind"],
    Parameters<typeof reply_media.imageLinkAction>[0]
  >;

  it.each(Object.entries(routes))("routes image links to %s", (kind, input) => {
    expect(reply_media.imageLinkAction(input).kind).toBe(kind);
    expect(open).not.toHaveBeenCalled();
    expect(readImage).not.toHaveBeenCalled();
  });

  it("keeps image links inline as text and renders only explicit embeds", () => {
    const resolve = reply_media.workspaceResolver(ROOT, () => MEDIA_URL);
    const html = render(`[Open poster](${REFERENCE})`, resolve);
    expect(html).toMatch(/<a [^>]*>Open poster<\/a>/);
    expect(html).not.toContain("<img");
    expect(html).not.toContain(MEDIA_URL);
    expect(html).toContain('aria-haspopup="dialog"');
    const thumbnail = render(
      `[![Poster](${REFERENCE})](${REFERENCE})`,
      resolve
    );
    expect(thumbnail.match(/<img\b/g)).toHaveLength(1);
    expect(render("[Outside](/outside/cover.png)", resolve)).not.toContain(
      "<img"
    );
    expect(render("`[Example](cover.png)`", resolve)).not.toContain("<img");
  });

  it("uses the fallback without a media URL and leaves ordinary rendering opt-in", () => {
    const markdown = `![Poster](${REFERENCE})`;
    const resolve = vi.fn<Resolve>();
    expect(render(markdown, resolve)).toContain("Image unavailable: Poster");
    expect(render(markdown)).toContain("[Image blocked: Poster]");
    resolve.mockClear();
    render(markdown, resolve, "user");
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("playable workspace media", () => {
  const url = (path: string) =>
    "grida-workspace://workspace/current/" + encodeURI(path);
  const resolve = reply_media.workspaceResolver(ROOT, url);

  it("keeps prose and renders a clip once below its paragraph, even without a file opener", () => {
    const html = render(
      "[First](./A%20clip.mp4) and [second](./A%20clip.mp4) are the same clip.",
      reply_media.workspaceResolver("", url)
    );
    expect(html.match(/<video\b/g)).toHaveLength(1);
    expect(html).toContain(
      'src="grida-workspace://workspace/current/A%20clip.mp4"'
    );
    expect(html.indexOf("same clip.")).toBeLessThan(html.indexOf("<video"));
    expect(html).toContain('aria-label="Fullscreen"');
  });

  it("plays image-style embeds and audio links with shared controls", () => {
    const html = render(
      "![Draft](./film.WebM)\n\n[Mix](./audio/take.wav)",
      resolve
    );
    expect(html).toContain('aria-label="Draft"');
    expect(html).toContain("<video");
    expect(html).toContain("<audio");
    expect(html).toContain('aria-label="Track position"');
    expect(html).toContain(
      'href="grida-workspace://workspace/current/audio/take.wav"'
    );
  });

  it("keeps web links, code, arbitrary user links and outside paths out of players", () => {
    const mediaUrl = vi.fn<typeof url>(url);
    const local = reply_media.workspaceResolver(ROOT, mediaUrl);
    const html = render(
      [
        "[Web](https://example.org/song.mp3)",
        "`[Example](./film.mp4)`",
        "[Blocked](%2e%2e/a.mov)",
        `[Foreign](file://elsewhere${encodeURI(ROOT)}/mix.mp3)`,
        `[Traversal](file://${encodeURI(ROOT)}/bad/%2e%2e/film.mp4)`,
        "![Gone](file:///outside.mp4)",
      ].join("\n\n"),
      local
    );
    expect(html).not.toMatch(/<(video|audio)\b/);
    expect(html).toContain("Video unavailable: Gone");
    expect(render("[User](./clip.mp4)", local, "user")).not.toContain("<video");
    expect(mediaUrl).not.toHaveBeenCalled();
  });

  it("previews file mentions and verified references, preserving literal escapes and unknown files", () => {
    const mediaUrl = vi.fn<typeof url>(url);
    const html = renderToStaticMarkup(
      <reply_media.Workspace
        value={reply_media.workspaceResolver(ROOT, mediaUrl)}
      >
        <ChatMessageView
          message={{
            id: "sent",
            role: "user",
            parts: native_message_parts.of({
              messageId: "sent",
              role: "user",
              text: '[clip.mp4](<./exports/clip.mp4> "Workspace file")',
              attachments: [
                {
                  name: "%20.webm",
                  mimeType: "audio/webm",
                  workspacePath: "mix/%20.webm",
                },
                { name: "outside.mov", mimeType: "video/quicktime" },
              ],
            }),
          }}
        />
      </reply_media.Workspace>
    );
    expect(mediaUrl.mock.calls).toEqual([
      ["mix/%20.webm"],
      ["exports/clip.mp4"],
    ]);
    expect(html).toContain("<audio");
    expect(html).toContain("<video");
    expect(html).toContain("outside.mov");
  });
});

describe("web reply images", () => {
  const sources = DesktopImagePolicy.sources("https://library.example.com");
  const renderImage = (url: string) =>
    render(`![Poster](${url})`, undefined, "assistant", sources);

  it.each([
    "https://images.unsplash.com/photo-1470770841072-f978cf4d019e?w=800",
    "https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png",
    "https://fx-cdn.grida.co/showcase/card.webp",
    "https://library.example.com/cover.png",
  ])("renders allowlisted %s without a referrer", (url) => {
    const html = renderImage(url);
    expect(html).toContain(`<img src="${url}" alt="Poster"`);
    expect(html).toMatch(/referrerpolicy="no-referrer"/i);
  });

  it.each([
    "https://example.com/cover.png",
    "https://images.unsplash.com.example.com/cover.png",
    "https://images.unsplash.com:8443/cover.png",
    "http://images.unsplash.com/cover.png",
    "https://fx-cdn.grida.co/other/card.webp",
  ])("offers an explicit link without loading %s", (url) => {
    const html = renderImage(url);
    expect(html).toContain("External image: Poster");
    expect(html).toContain(`href="${url}"`);
    expect(html).toContain("Open image</a>");
    expect(html).not.toContain("<img");
  });

  it("omits image data with URL credentials and strips alternate image sources", () => {
    expect(
      renderImage("https://user:password@images.unsplash.com/cover.png")
    ).not.toContain("user:password");
    const html = render(
      '<img alt="Poster" src="https://images.unsplash.com/cover.png" srcset="https://example.com/pixel.png">',
      undefined,
      "assistant",
      sources
    );
    expect(html).toContain('src="https://images.unsplash.com/cover.png"');
    expect(html).not.toContain("example.com/pixel.png");
  });

  it("keeps web images on other chat surfaces independent of the Desktop policy", () => {
    expect(render("![Poster](https://example.com/cover.png)")).toContain(
      'src="https://example.com/cover.png"'
    );
  });
});
