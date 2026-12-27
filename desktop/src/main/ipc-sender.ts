/**
 * GRIDA-SEC-004 — IPC sender admission and safe diagnostics.
 *
 * Sender URLs can contain credentials in their query or fragment. Admission
 * needs the full parsed URL, but diagnostics expose only a web origin and
 * pathname.
 */
import { URL } from "node:url";
import type {
  WebContents,
  WebContentsDidStartNavigationEventParams,
} from "electron";
import {
  isBundledRendererRoute,
  isBundledRendererUrl,
} from "./bundled-renderer-origin";

export namespace ipc_sender {
  export function isAllowed(
    raw: string | undefined,
    editorOrigin: string
  ): boolean {
    const url = parse(raw);
    if (!url || !matchesOrigin(url, editorOrigin)) return false;
    if (isBundledRendererUrl(url)) return isBundledRendererRoute(url.pathname);
    return url.pathname === "/desktop" || url.pathname.startsWith("/desktop/");
  }

  export function isSameOrigin(raw: string, expected: string): boolean {
    const url = parse(raw);
    return !!url && matchesOrigin(url, expected);
  }

  export function pathname(raw: string | undefined): string | null {
    return parse(raw)?.pathname ?? null;
  }

  export function isDocument(raw: string, docId: string): boolean {
    const url = parse(raw);
    return (
      url?.pathname === "/desktop/file" &&
      !url.hash &&
      url.searchParams.size === 1 &&
      url.searchParams.get("docId") === docId
    );
  }

  export function documentId(raw: string | undefined): string | null {
    const id = parse(raw)?.searchParams.get("docId");
    return raw &&
      id &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
        id
      ) &&
      isDocument(raw, id)
      ? id
      : null;
  }

  export function rootDeckId(raw: string | undefined): string | null {
    const url = parse(raw);
    if (url?.pathname !== "/desktop/file" || url.hash) return null;
    const id = url.searchParams.get("id");
    return url.searchParams.size === 1 && id && /^[a-f0-9]{16}$/.test(id)
      ? id
      : null;
  }

  export function nestedDeck(raw: string | undefined) {
    const url = parse(raw);
    if (
      url?.pathname !== "/desktop/file" ||
      url.hash ||
      url.searchParams.size !== 2
    )
      return null;
    const workspaceId = url.searchParams.get("id");
    const relativePath = url.searchParams.get("path");
    return workspaceId && /^[a-f0-9]{16}$/.test(workspaceId) && relativePath
      ? { workspaceId, relativePath }
      : null;
  }

  export function diagnostic(raw: string | undefined): string {
    if (!raw) return "<no frame>";
    const url = parse(raw);
    if (!url) return "<invalid URL>";
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return `<${url.protocol.slice(0, -1)} URL>`;
    }
    return `${url.origin}${url.pathname}`;
  }

  /**
   * GRIDA-SEC-016 — pending browser data management loses authority on
   * navigation or teardown, including while its native confirmation is open.
   * Revoke a retained main-frame capability on navigation or teardown.
   * An owner may explicitly recognize its own same-document continuations.
   */
  export function watchNavigation(
    sender: WebContents,
    revoke: () => void,
    permitSameDocument?: (url: string, stage: "start" | "commit") => boolean
  ): () => void {
    let group = navigationObservers.get(sender);
    if (!group) {
      group = observeNavigation(sender);
      navigationObservers.set(sender, group);
    }
    const owner = { revoke, permitSameDocument };
    group.owners.add(owner);
    return () => {
      if (!group.owners.delete(owner) || group.owners.size) return;
      navigationObservers.delete(sender);
      group.stop();
    };
  }

  // Several chat, editor and browser capabilities share the same frame. One
  // Electron subscription fans out to independent revocation decisions. Take
  // a snapshot because revoking one capability can release another.
  const navigationObservers = new WeakMap<
    WebContents,
    ReturnType<typeof observeNavigation>
  >();
  function observeNavigation(sender: WebContents) {
    const owners = new Set<{
      revoke: () => void;
      permitSameDocument?: (url: string, stage: "start" | "commit") => boolean;
    }>();
    function revokeAll(url?: string, stage?: "start" | "commit") {
      const snapshot = [...owners];
      for (const owner of snapshot) {
        try {
          if (
            stage &&
            url !== undefined &&
            owner.permitSameDocument?.(url, stage)
          )
            continue;
        } catch {
          // A failed admission check cannot extend a capability.
        }
        try {
          owner.revoke();
        } catch {
          // One failed cleanup must not skip the remaining owners. The
          // thrown error may contain a full URL or private project details.
          console.error("[grida] Frame capability cleanup failed.");
        }
      }
    }
    const navigating = (details: WebContentsDidStartNavigationEventParams) => {
      if (!details.isMainFrame) return;
      if (details.isSameDocument) revokeAll(details.url, "start");
      else revokeAll();
    };
    const inPage = (_event: unknown, url: string, isMainFrame: boolean) => {
      if (isMainFrame) revokeAll(url, "commit");
    };
    const revoke = () => revokeAll();
    sender.on("did-start-navigation", navigating);
    sender.on("did-navigate-in-page", inPage);
    sender.on("did-navigate", revoke);
    sender.on("destroyed", revoke);
    sender.on("render-process-gone", revoke);
    return {
      owners,
      stop() {
        sender.off("did-start-navigation", navigating);
        sender.off("did-navigate-in-page", inPage);
        sender.off("did-navigate", revoke);
        sender.off("destroyed", revoke);
        sender.off("render-process-gone", revoke);
      },
    };
  }
}

function matchesOrigin(url: URL, expected: string): boolean {
  const origin = parse(expected);
  if (!origin || url.username || url.password) return false;
  // Node treats custom scheme URLs as opaque. Explicitly check their
  // authority rather than comparing two serialized "null" origins.
  if (isBundledRendererUrl(origin)) return isBundledRendererUrl(url);
  return (
    (origin.protocol === "http:" || origin.protocol === "https:") &&
    url.protocol === origin.protocol &&
    url.origin === origin.origin
  );
}

function parse(raw: string | undefined): URL | null {
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}
