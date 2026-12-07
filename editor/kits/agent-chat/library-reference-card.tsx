"use client";

import { useCallback, useContext, useState } from "react";
import { DesktopLibrary } from "@grida/desktop-bridge";
import { cn } from "@app/ui/lib/utils";
import {
  ArrowUpRightIcon,
  FileIcon,
  FileTextIcon,
  FilmIcon,
  ImageIcon,
  MusicIcon,
  XIcon,
} from "lucide-react";
import { LibraryReferenceDisplay } from "@/lib/agent-chat/library-reference-display";
import {
  BrowserOpen,
  handleBrowserLinkClick,
} from "@/lib/desktop/browser-open-context";
import { DesktopLibraryClient } from "@/lib/desktop/library-client";
import { AttachmentImagePreview } from "./attachment-image-preview";

const typeIcons = {
  Image: ImageIcon,
  Video: FilmIcon,
  Audio: MusicIcon,
  Document: FileTextIcon,
  File: FileIcon,
};

/** A bounded Library thumbnail, or the asset type when none is available. */
export function LibraryReferenceThumbnail({
  reference,
  className,
}: {
  reference: DesktopLibrary.Reference;
  className?: string;
}) {
  const src = LibraryReferenceDisplay.thumbnail(reference);
  const { id, sha256 } = reference;
  const [failed, setFailed] = useState<string>();
  const loadPreview = useCallback(
    () => DesktopLibraryClient.preview(id, sha256),
    [id, sha256]
  );
  const Icon = typeIcons[LibraryReferenceDisplay.type(reference.mime)];
  const fallback = <Icon className="size-4" />;
  const thumbnailClassName = cn(
    "grid size-8 shrink-0 place-items-center overflow-hidden rounded bg-muted text-muted-foreground",
    className
  );
  if (DesktopLibrary.isHostedPreview(reference)) {
    return (
      <AttachmentImagePreview.Inline
        previewId={id}
        loader={loadPreview}
        className={thumbnailClassName}
        fallback={fallback}
      />
    );
  }
  return (
    <span aria-hidden="true" className={thumbnailClassName}>
      {src && failed !== src ? (
        // eslint-disable-next-line @next/next/no-img-element -- validated Library thumbnail.
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          crossOrigin="anonymous"
          className="size-full object-cover"
          onError={() => setFailed(src)}
        />
      ) : (
        fallback
      )}
    </span>
  );
}

export function LibraryReferenceCard({
  reference,
  onRemove,
}: {
  reference: DesktopLibrary.Reference;
  onRemove?: () => void;
}) {
  const openLink = useContext(BrowserOpen);
  return (
    <div className="inline-flex max-w-full min-w-0 items-center rounded-lg border border-border/70 bg-background shadow-xs">
      <a
        href={reference.href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => handleBrowserLinkClick(event, openLink)}
        className="flex max-w-full min-w-0 items-center gap-2 rounded-[inherit] p-1.5 text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
      >
        <LibraryReferenceThumbnail reference={reference} />
        <span className="flex min-w-0 flex-col text-xs">
          <span className="truncate">{reference.title}</span>
          <span className="text-muted-foreground">
            {LibraryReferenceDisplay.type(reference.mime)}
          </span>
        </span>
        <ArrowUpRightIcon
          aria-hidden
          className="size-3 shrink-0 text-muted-foreground"
        />
      </a>
      {onRemove && (
        <button
          type="button"
          aria-label={`Remove ${reference.title}`}
          onClick={onRemove}
          className="mr-1 grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <XIcon aria-hidden className="size-3.5" />
        </button>
      )}
    </div>
  );
}
