"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import type { StreamdownProps } from "streamdown";
import { FullscreenImagePreview } from "@/kits/image-preview";
import { AudioPlayer } from "@/kits/audio-player";
import { VideoPlayer } from "@/kits/video-player";
import { PlaybackFile } from "@/lib/file/playback";
import {
  BrowserOpen,
  handleBrowserLinkClick,
} from "@/lib/desktop/browser-open-context";
import { DesktopImagePolicy } from "@/lib/desktop/image-policy";
import { WorkspaceArtifact } from "@/lib/desktop/workspace-artifact";
import { TranscriptActivity } from "@/lib/agent-chat/transcript-activity";
import { AttachmentImagePreview } from "./retained-media-preview";
import { workspace_links } from "./workspace-links";

type Node = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
};

/** Media in assistant Markdown and project files attached to a chat. */
export namespace reply_media {
  type Resolve = (
    reference: string,
    kind?: "image" | "playable"
  ) => { path: string; url: () => string | undefined } | undefined;
  const MEDIA_MARKER = "https://reply-image.invalid/";
  const RASTER = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/i;
  const FILE_URL = /^file:\/\/(?:localhost)?(\/[^/].*)$/i;
  const WINDOWS_DRIVE = /^[a-z]:\//i;
  const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

  export const Workspace = createContext<Resolve | undefined>(undefined);
  export const Retained = createContext<
    | {
        lookup: TranscriptActivity.ImageLookup;
        readImage: AttachmentImagePreview.ReadImage;
      }
    | undefined
  >(undefined);
  export const WebSources = createContext<readonly string[] | undefined>(
    undefined
  );

  function isWorkspaceReference(src: string) {
    return (
      /^file:/i.test(src) ||
      WINDOWS_DRIVE.test(src) ||
      (!SCHEME.test(src) && !src.startsWith("//"))
    );
  }

  /** The host still checks canonical containment before reading the file. */
  export function workspaceResolver(
    root: string,
    mediaUrl: (path: string) => string | undefined
  ): Resolve {
    const directory = root.replaceAll("\\", "/").replace(/\/+$/, "");
    const prefix = `${directory}/`;
    return (reference, kind = "image") => {
      if (!isWorkspaceReference(reference) || /[?#]/.test(reference)) return;
      const file = FILE_URL.exec(reference);
      if (!file && /^file:/i.test(reference)) return;

      let path: string;
      try {
        // Decode once, before checking dot segments. URL parsing would hide
        // traversal by normalizing those segments before we can reject them.
        path = decodeURIComponent(file?.[1] ?? reference);
      } catch {
        return;
      }
      if (WINDOWS_DRIVE.test(directory) && /^\/[a-z]:\//i.test(path)) {
        path = path.slice(1);
      }
      if (file || path.startsWith("/") || WINDOWS_DRIVE.test(path)) {
        if (!root || !path.startsWith(prefix)) return;
        path = path.slice(prefix.length);
      } else {
        path = path.replace(/^(?:\.\/)+/, "");
      }

      const relative = WorkspaceArtifact.normalizeRelativePath(path);
      if (
        relative &&
        (kind === "playable"
          ? PlaybackFile.kind(relative)
          : RASTER.test(relative))
      ) {
        return { path: relative, url: () => mediaUrl(relative) };
      }
    };
  }

  type Playable = { src: string; path: string; kind: "audio" | "video" };

  /** An attachment path is already decoded, unlike a Markdown destination. */
  export function playableFile(
    resolve: Resolve | undefined,
    path: unknown,
    mimeType?: string
  ): Playable | undefined {
    if (
      !resolve ||
      typeof path !== "string" ||
      !path.isWellFormed() ||
      !WorkspaceArtifact.normalizeRelativePath(path)
    )
      return;
    const kind = PlaybackFile.kind(path, mimeType);
    if (!kind) return;
    const src = resolve(
      "./" + path.split("/").map(encodeURIComponent).join("/"),
      "playable"
    )?.url();
    if (src) return { src, path, kind };
  }

  function visitImages(
    node: Node,
    visit: (image: Node, src: string, linked: boolean) => void,
    linked = false
  ) {
    if (node.type === "element" && node.tagName === "img") {
      const src = node.properties?.src;
      if (typeof src === "string") visit(node, src, linked);
    }
    node.children?.forEach((child) =>
      visitImages(child, visit, linked || node.tagName === "a")
    );
  }

  function markReplyImages() {
    return (tree: Node) =>
      visitImages(tree, (node, src) => {
        if (isWorkspaceReference(src) || /^(?:https?:|\/\/)/i.test(src)) {
          node.properties = {
            src:
              MEDIA_MARKER +
              (src.isWellFormed() ? encodeURIComponent(src) : ""),
            alt: node.properties?.alt,
          };
        }
      });
  }

  function renderReplyMedia() {
    return (tree: Node) => {
      visitImages(tree, (node, src, linked) => {
        if (!src.startsWith(MEDIA_MARKER)) return;
        let reference = "";
        try {
          reference = decodeURIComponent(src.slice(MEDIA_MARKER.length));
        } catch {
          // Keep an unavailable label for a malformed marker.
        }
        // The reserved URL passes hardening, then disappears before rendering.
        // The renderer resolves local paths or admits the actual web URL.
        node.tagName = "grida-reply-image";
        node.properties = { reference, alt: node.properties?.alt, linked };
      });
      linkMedia(tree);
    };
  }

  // Put linked clips below the paragraph. Keep its prose, file action and
  // thread references intact, without nesting playback controls in a link.
  function linkMedia(node: Node, clips = new Set<string>()) {
    if (!node.children) return;
    const block =
      node.type === "root" ||
      ["p", "li", "td", "th", "blockquote"].includes(node.tagName ?? "");
    const players = block ? new Set<string>() : clips;
    if (node.tagName === "a" && typeof node.properties?.href === "string") {
      const path = workspace_links.reference(node.properties.href);
      if (path && PlaybackFile.kind(path)) players.add(path);
      // Preserve the authored link contents, including explicit thumbnails.
      if (path && RASTER.test(path)) {
        node.tagName = "grida-reply-image-link";
        node.properties = { href: node.properties.href };
      }
    }
    for (const child of node.children) linkMedia(child, players);
    if (block)
      for (const reference of players) {
        node.children.push({
          type: "element",
          tagName: "grida-reply-player",
          properties: { reference },
          children: [],
        });
      }
  }

  type RetainedSource = {
    digest: string;
    mime: string;
    name: string;
    readImage: AttachmentImagePreview.ReadImage;
  };

  // Hash only a candidate name. A match authorizes displaying the saved
  // result for this reply, never reading the path from the Markdown.
  function useRetainedImage(reference: string | undefined) {
    const retained = useContext(Retained);
    const path =
      retained && TranscriptActivity.imageReference(reference, "url");
    const [match, setMatch] = useState<{ path: string; key: string }>();
    useEffect(() => {
      if (!path) return;
      let current = true;
      void crypto.subtle
        .digest("SHA-256", new TextEncoder().encode(path))
        .then((bytes) => {
          if (current) setMatch({ path, key: new Uint8Array(bytes).toHex() });
        })
        .catch(() => {
          if (current) setMatch({ path, key: "" });
        });
      return () => {
        current = false;
      };
    }, [path]);
    if (!retained || !path) return;
    // Don't offer a different action until the lookup for this path settles.
    if (match?.path !== path) return "pending";
    const image = match.key && retained.lookup(match.key);
    if (image)
      return {
        ...image,
        name: path.split("/").at(-1)!,
        readImage: retained.readImage,
      };
  }

  function RetainedImage({
    reference,
    alt,
    linked,
  }: {
    reference: string;
    alt: string;
    linked: boolean;
  }) {
    const image = useRetainedImage(reference);
    if (image === "pending") return null;
    if (!image) return <Unavailable alt={alt} />;
    return (
      <AttachmentImagePreview.Retained
        {...image}
        name={alt || image.name}
        linked={linked}
      />
    );
  }

  // The action describes the host's capability, not whether a particular
  // file opens. A refused tab request must never retry through the viewer.
  export type ImageLinkAction =
    | { kind: "host"; path: string; open: () => void }
    | { kind: "project-preview"; src: string; name: string }
    | { kind: "retained-preview"; image: RetainedSource }
    | { kind: "unavailable" };

  export function imageLinkAction({
    project,
    open,
    retained,
    reference,
  }: {
    project: ReturnType<Resolve>;
    open: ((path: string) => void) | null;
    retained?: RetainedSource;
    reference: string;
  }): ImageLinkAction {
    if (retained) return { kind: "retained-preview", image: retained };
    // An unqualified /path can still be a virtual workspace path. The host
    // checks admission. Never reinterpret a rejected file URL this way.
    const path =
      project?.path ??
      (reference.startsWith("/") ? workspace_links.filePath(reference) : null);
    if (open && path && workspace_links.workspacePath(path))
      return { kind: "host", path, open: () => open(path) };
    const src = project?.url();
    if (project && src)
      return {
        kind: "project-preview",
        src,
        name: project.path.split("/").at(-1)!,
      };
    return { kind: "unavailable" };
  }

  function LinkedImage({
    href,
    children,
  }: Record<string, unknown> & { children?: ReactNode }) {
    const resolve = useContext(Workspace);
    const open = useContext(workspace_links.Opener);
    const reference = workspace_links.reference(
      typeof href === "string" ? href : undefined
    );
    const project = reference ? resolve?.(reference) : undefined;
    const retained = useRetainedImage(
      project ? undefined : (reference ?? undefined)
    );
    if (!reference || typeof href !== "string" || retained === "pending")
      return children;
    if (!resolve && !retained)
      return (
        <workspace_links.Link href={href}>{children}</workspace_links.Link>
      );
    const action = imageLinkAction({ reference, project, open, retained });
    const trigger = (show: () => void) => (
      <workspace_links.FileLink href={href} onOpen={show}>
        {children}
      </workspace_links.FileLink>
    );
    switch (action.kind) {
      case "host":
        return (
          <workspace_links.FileLink
            href={href}
            title={action.path}
            onOpen={action.open}
          >
            {children}
          </workspace_links.FileLink>
        );
      case "project-preview":
        return (
          <FullscreenImagePreview
            key={action.src}
            src={action.src}
            alt={action.name}
            title={`Preview ${action.name}`}
            allowTransfer={false}
            referrerPolicy="no-referrer"
            trigger={trigger}
          />
        );
      case "retained-preview":
        return (
          <AttachmentImagePreview.Retained
            key={action.image.digest}
            {...action.image}
            trigger={trigger}
          />
        );
      case "unavailable":
        return <span>{children}</span>;
    }
    action satisfies never;
  }

  export function Player({
    file,
    label,
    poster,
    fallback,
  }: {
    file: Playable;
    label: string;
    poster?: string;
    fallback?: ReactNode;
  }) {
    const [failed, setFailed] = useState(false);
    const open = useContext(workspace_links.Opener);
    if (file.kind === "audio")
      return (
        <AudioPlayer
          visualization="compact"
          source={file.src}
          title={label}
          titleHref={file.src}
          onTitleClick={open ? () => open(file.path) : undefined}
          className="my-1.5 max-w-xl"
        />
      );
    if (failed)
      return (
        fallback ?? (
          <span className="block text-xs text-muted-foreground">
            Video unavailable
          </span>
        )
      );
    return (
      <VideoPlayer
        src={file.src}
        label={label}
        className="my-1.5 max-h-96 max-w-xl"
        poster={poster}
        onError={() => setFailed(true)}
      />
    );
  }

  function LinkedPlayer({ reference, alt }: Record<string, unknown>) {
    const resolve = useContext(Workspace);
    if (typeof reference !== "string") return null;
    const kind = PlaybackFile.kind(reference);
    const src = kind && resolve?.(reference, "playable")?.url();
    if (!kind || !src) {
      if (alt === undefined) return null;
      const status =
        kind === "audio" ? "Audio unavailable" : "Video unavailable";
      return (
        <span className="text-muted-foreground">
          {alt ? `${status}: ${alt}` : status}
        </span>
      );
    }
    // Successful workspace resolution checked percent escapes and containment.
    const path = workspace_links.filePath(reference) ?? reference;
    const label = typeof alt === "string" && alt ? alt : path.split("/").pop()!;
    return <Player key={src} file={{ kind, src, path }} label={label} />;
  }

  function Unavailable({
    alt,
    web,
    blocked = false,
    linked = false,
  }: {
    alt: string;
    web?: URL;
    blocked?: boolean;
    linked?: boolean;
  }) {
    const open = useContext(BrowserOpen);
    const status = blocked ? "External image" : "Image unavailable";
    const label = alt || web?.hostname;
    return (
      <span className="text-muted-foreground">
        {label ? `${status}: ${label}` : status}
        {web && !linked && (
          <>
            {" · "}
            <a
              href={web.href}
              target="_blank"
              rel="noreferrer"
              className="text-primary underline underline-offset-2"
              onClick={(event) => handleBrowserLinkClick(event, open)}
            >
              Open image
            </a>
          </>
        )}
      </span>
    );
  }

  function Preview({
    src,
    alt,
    linked,
    web,
  }: {
    src: string;
    alt: string;
    linked: boolean;
    web?: URL;
  }) {
    const [failed, setFailed] = useState(false);
    if (failed) return <Unavailable alt={alt} web={web} linked={linked} />;
    const image = (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        className="max-h-[28rem] max-w-full rounded-md object-contain"
        onError={() => setFailed(true)}
      />
    );
    return linked ? (
      image
    ) : (
      <FullscreenImagePreview
        src={src}
        alt={alt}
        title={alt || "Open image preview"}
        allowTransfer={false}
        referrerPolicy="no-referrer"
      >
        {image}
      </FullscreenImagePreview>
    );
  }

  function Image({ reference, alt, linked }: Record<string, unknown>) {
    const resolve = useContext(Workspace);
    const sources = useContext(WebSources);
    const label = typeof alt === "string" ? alt : "";
    const inLink = linked === true;
    if (typeof reference !== "string") return <Unavailable alt={label} />;
    if (isWorkspaceReference(reference) && PlaybackFile.kind(reference)) {
      return inLink ? (
        <span>{label}</span>
      ) : (
        <LinkedPlayer reference={reference} alt={label} />
      );
    }
    const web = DesktopImagePolicy.webUrl(reference);
    if (
      web &&
      (!sources ||
        !DesktopImagePolicy.allows(web, sources, globalThis.location?.origin))
    ) {
      return <Unavailable alt={label} web={web} blocked linked={inLink} />;
    }
    const src = web?.href ?? resolve?.(reference)?.url();
    return src ? (
      <Preview key={src} src={src} alt={label} linked={inLink} web={web} />
    ) : (
      <RetainedImage reference={reference} alt={label} linked={inLink} />
    );
  }

  /** Assistant-only opt-in, with Streamdown handling other image schemes. */
  export const markdown = {
    rehypePlugins: [
      // Insert after raw HTML expansion, before link marking and sanitizing.
      ...workspace_links.rehypePlugins.slice(0, 1),
      markReplyImages,
      ...workspace_links.rehypePlugins.slice(1),
      renderReplyMedia,
    ],
    components: {
      ...workspace_links.components,
      "grida-reply-image": Image,
      "grida-reply-image-link": LinkedImage,
      "grida-reply-player": LinkedPlayer,
    },
  } satisfies Pick<StreamdownProps, "rehypePlugins" | "components">;
}

/** Desktop routes pass the exact server-side sources used to build their CSP. */
export function ReplyImageSourceProvider({
  sources,
  children,
}: {
  sources: readonly string[];
  children: ReactNode;
}) {
  return (
    <reply_media.WebSources value={sources}>{children}</reply_media.WebSources>
  );
}
