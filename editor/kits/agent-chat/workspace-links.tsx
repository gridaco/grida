"use client";

import {
  createContext,
  useContext,
  type ComponentProps,
  type ReactNode,
} from "react";
import { defaultRehypePlugins, type StreamdownProps } from "streamdown";
import { chatWebLinkIcon } from "@/components/chat-web-link";
import {
  BrowserOpen,
  handleBrowserLinkClick,
  usePagePreview,
} from "@/lib/desktop/browser-open-context";
import { LinkPreviewCard } from "./link-preview-card";
import "@/components/chat-web-link.css";

/**
 * Links in agent replies that point at files in the person's workspace: a
 * relative path such as `poster.svg` or `kit/index.html`, or a `file:` URL.
 *
 * The markdown renderer's link hardening blocks those (it cannot resolve a
 * relative path, and refuses `file:`), showing "[blocked]". This marks them
 * before hardening as links on a reserved, non-routable origin carrying the
 * original path, and renders them as links that open the file in the
 * workspace. The opener validates the path against the workspace; with no
 * opener, the link text is shown without a link. Web links use the host's
 * browser opener when one is supplied.
 */
export namespace workspace_links {
  /** A reserved origin (`.invalid` never resolves) for marked links. */
  const ORIGIN = "https://workspace.invalid/";
  const THREAD_ORIGIN = "https://threads.invalid/";
  const THREAD_PREFIX = "grida://threads/";
  const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

  /** The workspace path a reply's link names, or null for other links. */
  export function path(href: string): string | null {
    const value = href.trim();
    if (!value || value.startsWith("#") || value.startsWith("//")) return null;
    if (/^file:/i.test(value)) {
      try {
        return decodeURIComponent(new URL(value).pathname) || null;
      } catch {
        return null;
      }
    }
    return SCHEME.test(value) ? null : value;
  }

  /**
   * A link path in the agent's workspace form, where `/` is the workspace
   * root: `kit/a.svg` and `./kit/a.svg` become `/kit/a.svg`. A path that
   * climbs out with `..` has none.
   */
  export function workspacePath(path: string): string | null {
    const relative = path.startsWith("/") ? path.slice(1) : path;
    const parts = relative.split("/").filter((part) => part && part !== ".");
    if (parts.length === 0 || parts.includes("..")) return null;
    return "/" + parts.join("/");
  }

  /** Preserve the original destination so media validation can check the
   * file URL authority and encoded segments before URL normalization. */
  export function reference(href: string | undefined): string | null {
    if (!href?.startsWith(ORIGIN)) return null;
    try {
      return decodeURIComponent(href.slice(ORIGIN.length));
    } catch {
      return null;
    }
  }

  /** Decode a Markdown destination once. Mention parsing needs the encoded form. */
  export function filePath(raw: string) {
    if (/^file:/i.test(raw)) return path(raw);
    try {
      return decodeURIComponent(raw);
    } catch {
      // A literal percent is valid in a file name.
      return raw;
    }
  }

  /** The path a marked link carries, after rendering. */
  export function marked(href: string | undefined): string | null {
    const raw = reference(href);
    return raw === null ? null : path(raw);
  }

  type Element = {
    type: string;
    tagName?: string;
    properties?: Record<string, unknown>;
    children?: Element[];
  };

  function rewriteLinks(
    node: Element,
    rewrite: (href: string) => string | null
  ) {
    if (node.type === "element" && node.tagName === "a") {
      const href = node.properties?.href;
      const target = typeof href === "string" ? rewrite(href) : null;
      if (target !== null)
        node.properties = {
          ...node.properties,
          href: target,
        };
    }
    node.children?.forEach((child) => rewriteLinks(child, rewrite));
  }

  /** Marks workspace links; runs before sanitizing and hardening. */
  function markWorkspaceLinks() {
    return (tree: Element) =>
      rewriteLinks(tree, (href) => {
        const target = path(href);
        return target === null || !href.isWellFormed()
          ? null
          : ORIGIN + encodeURIComponent(href.trim());
      });
  }

  function threadId(href: string | undefined, prefix: string): string | null {
    if (!href?.startsWith(prefix)) return null;
    const id = href.slice(prefix.length);
    return id.length === 36 && UUID.test(id) ? id : null;
  }

  /** Preserve exact thread references for the assistant renderer to resolve. */
  export function markThreadLinks() {
    return (tree: Element) =>
      rewriteLinks(tree, (href) => {
        const id = threadId(href, THREAD_PREFIX);
        return id ? THREAD_ORIGIN + id : null;
      });
  }

  /** The renderer's own plugins, with workspace links marked first. */
  export const rehypePlugins: NonNullable<StreamdownProps["rehypePlugins"]> = [
    defaultRehypePlugins.raw,
    markWorkspaceLinks,
    defaultRehypePlugins.sanitize,
    defaultRehypePlugins.harden,
  ];

  /** Opens a workspace path, when the host has a workspace. */
  export const Opener = createContext<((path: string) => void) | null>(null);
  /** Lets the surface render a thread ID from its verified activity. */
  export const ThreadReference = createContext<
    ((id: string, label: ReactNode) => ReactNode) | null
  >(null);

  /** Assistant-only renderer for marked thread references and normal links. */
  export function AssistantLink(
    props: ComponentProps<"a"> & { node?: unknown }
  ) {
    const renderThreadReference = useContext(ThreadReference);
    const id = threadId(props.href, THREAD_ORIGIN);
    if (id && renderThreadReference)
      return renderThreadReference(id, props.children);
    return <Link {...props} />;
  }

  const style = "wrap-anywhere font-medium text-primary underline";

  /** The link renderer for agent replies. */
  export function Link({
    href,
    children,
    className,
    onClick,
    node: _node,
    ...props
  }: ComponentProps<"a"> & { node?: unknown }) {
    const open = useContext(Opener);
    const openWeb = useContext(BrowserOpen);
    const target = marked(href);
    const isDownload = props.download != null && props.download !== false;
    const preview = usePagePreview(
      target === null && !isDownload ? href : undefined
    );
    if (target === null) {
      const icon = chatWebLinkIcon(href);
      const link = (
        <a
          {...props}
          href={href}
          className={className ?? (icon ? undefined : style)}
          data-chat-web-link={icon}
          rel="noreferrer"
          target="_blank"
          onClick={
            openWeb && href
              ? (event) => {
                  onClick?.(event);
                  handleBrowserLinkClick(event, openWeb);
                }
              : onClick
          }
        >
          {children}
        </a>
      );
      return href && icon && preview ? (
        <LinkPreviewCard
          key={href}
          url={href}
          icon={icon}
          openLink={openWeb}
          preview={preview}
        >
          {link}
        </LinkPreviewCard>
      ) : (
        link
      );
    }
    if (!open) return <span>{children}</span>;
    return (
      <FileLink
        {...props}
        href={href}
        title={target}
        className={className}
        onOpen={() => open(filePath(reference(href)!) ?? target)}
      >
        {children}
      </FileLink>
    );
  }

  /** Local destinations are actions. The reserved href must never navigate. */
  export function FileLink({
    onOpen,
    className,
    ...props
  }: ComponentProps<"a"> & { onOpen: () => void }) {
    return (
      <a
        {...props}
        className={className ?? style}
        onAuxClick={(event) => event.preventDefault()}
        onClick={(event) => {
          event.preventDefault();
          onOpen();
        }}
      />
    );
  }

  export const components = { a: Link };
}
