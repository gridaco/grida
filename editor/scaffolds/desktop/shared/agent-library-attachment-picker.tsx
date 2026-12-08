"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { DesktopLibrary } from "@grida/desktop-bridge";
import { ImagesIcon, XIcon } from "lucide-react";
import { Button } from "@app/ui/components/button";
import { Input } from "@app/ui/components/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@app/ui/components/dialog";
import { ReferenceGallery } from "@/scaffolds/desktop/home/reference-gallery";
import { LibraryReferenceThumbnail } from "@/kits/agent-chat/library-reference-card";
import {
  LibraryExplorerView,
  type LibraryExplorerItem,
  type LibraryExplorerPageLoader,
  type LibraryExplorerSource,
} from "@/kits/library-explorer";
import { isSupportedImageType } from "@/lib/agent-chat/image-attachment";
import {
  resolveLibraryExplorerPage,
  type DesignLibraryPin,
} from "./design-search";

export function AgentLibraryAttachmentPicker({
  open,
  onOpenChange,
  onAttach,
  referenceMode = false,
  error,
  request,
  loadPage = resolveLibraryExplorerPage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAttach: (pins: DesignLibraryPin[]) => void | boolean | Promise<boolean>;
  referenceMode?: boolean;
  error?: string | null;
  loadPage?: LibraryExplorerPageLoader;
  request?: {
    initialQuery: string;
    busy: boolean;
    error: string | null;
    skip: () => void;
    retry?: () => void;
  };
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<DesignLibraryPin[]>([]);
  const [query, setQuery] = useState(request?.initialQuery ?? "");
  const [draftQuery, setDraftQuery] = useState(query);
  const [attaching, setAttaching] = useState(false);
  const [selectionError, setSelectionError] = useState<string>();
  const source = useMemo<LibraryExplorerSource>(
    () => (query ? { kind: "search", query } : { kind: "browse" }),
    [query]
  );
  const busy = attaching || request?.busy === true;
  const fixed = busy || !!request?.retry;
  const visibleError = selectionError ?? request?.error ?? error;
  const selectedIds = useMemo(
    () => new Set(picked.map((pin) => pin.id)),
    [picked]
  );

  const toggle = useCallback(
    (pin: DesignLibraryPin) => {
      setSelectionError(undefined);
      setPicked((current) => {
        if (current.some((item) => item.id === pin.id))
          return current.filter((item) => item.id !== pin.id);
        if (!referenceMode) return [pin];
        return current.length < DesktopLibrary.maxReferences
          ? [...current, pin]
          : current;
      });
    },
    [referenceMode]
  );
  const toggleSearchResult = useCallback(
    (pin: LibraryExplorerItem) => {
      if (fixed) return;
      if (referenceMode && !DesktopLibrary.parseReference(pin)) {
        setSelectionError(
          `“${pin.title}” can’t be shared by this Library service.`
        );
        return;
      }
      if (
        typeof pin.mime === "string" &&
        (referenceMode || isSupportedImageType(pin.mime))
      ) {
        toggle({ ...pin, mime: pin.mime });
      }
    },
    [fixed, referenceMode, toggle]
  );

  const setOpen = useCallback(
    (next: boolean) => {
      if (busy) return;
      if (!next) setPicked([]);
      onOpenChange(next);
    },
    [busy, onOpenChange]
  );

  const attach = useCallback(async () => {
    if (fixed || picked.length === 0) return;
    setAttaching(true);
    setSelectionError(undefined);
    try {
      const accepted = await onAttach(picked);
      if (!request && accepted !== false) setOpen(false);
    } catch {
      setSelectionError("Couldn’t use these Library references.");
    } finally {
      setAttaching(false);
    }
  }, [fixed, onAttach, picked, request, setOpen]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        data-testid="dialog-agent-library-attachment-picker"
        className="flex h-[min(800px,88vh)] w-[calc(100vw-2rem)] max-w-[1400px] flex-col gap-0 overflow-hidden p-0 sm:max-w-[1400px]"
      >
        <DialogHeader className="shrink-0 px-5 pb-3 pt-5">
          <DialogTitle className="flex items-center gap-2">
            <ImagesIcon className="size-4" />
            {request
              ? referenceMode
                ? "Choose Library references"
                : "Choose a Library reference"
              : "Add from Library"}
          </DialogTitle>
          <DialogDescription>
            {referenceMode
              ? "Select the Library items you want to share."
              : request
                ? "Choose one image to send to the agent for this request."
                : "Choose one image reference to include with your next message."}
          </DialogDescription>
          {(request || referenceMode) && (
            <form
              className="flex gap-2 pt-2"
              onSubmit={(event) => {
                event.preventDefault();
                const next = draftQuery.trim();
                if (next === query || (!next && !referenceMode)) return;
                setQuery(next);
                if (scrollRef.current) scrollRef.current.scrollTop = 0;
              }}
            >
              <Input
                type="search"
                aria-label="Search the Library"
                value={draftQuery}
                onChange={(event) => setDraftQuery(event.target.value)}
                disabled={fixed}
                maxLength={2048}
              />
              <Button type="submit" variant="outline" disabled={fixed}>
                Search
              </Button>
            </form>
          )}
        </DialogHeader>
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-5">
          {request || referenceMode ? (
            <LibraryExplorerView
              key={query}
              initialSource={source}
              loadPage={loadPage}
              onToggle={toggleSearchResult}
              selectedIds={selectedIds}
              scrollContainerRef={scrollRef}
              disabled={fixed}
              compact
            />
          ) : (
            <ReferenceGallery
              onPick={toggle}
              selectedIds={selectedIds}
              scrollContainerRef={scrollRef}
              compact
              attachmentImagesOnly
            />
          )}
        </div>
        <div className="shrink-0 px-5 pb-4 pt-3">
          {picked.length > 0 && (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {picked.map((pin) => {
                const reference = referenceMode
                  ? DesktopLibrary.parseReference(pin)
                  : undefined;
                if (referenceMode && !reference) return null;
                return (
                  <div
                    key={pin.id}
                    className="group relative size-11 shrink-0 overflow-hidden rounded-md bg-muted shadow-sm"
                  >
                    {reference ? (
                      <LibraryReferenceThumbnail
                        reference={reference}
                        className="size-full"
                      />
                    ) : (
                      // eslint-disable-next-line @next/next/no-img-element -- legacy image picker.
                      <img
                        src={pin.url}
                        alt=""
                        className="size-full object-cover"
                      />
                    )}
                    <button
                      type="button"
                      disabled={fixed}
                      onClick={() => toggle(pin)}
                      aria-label={`Remove ${pin.title}`}
                      className="absolute right-0.5 top-0.5 flex size-4 items-center justify-center rounded-full bg-background/85 text-foreground opacity-0 shadow transition group-hover:opacity-100 focus-visible:opacity-100"
                    >
                      <XIcon className="size-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {referenceMode && picked.length === DesktopLibrary.maxReferences && (
            <p className="pt-2 text-xs text-muted-foreground">
              You can share up to {DesktopLibrary.maxReferences} references.
            </p>
          )}
          {visibleError && (
            <p role="alert" className="pt-2 text-xs text-destructive">
              {visibleError}
            </p>
          )}
          <DialogFooter className="mt-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setOpen(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            {request && !request.retry && (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={request.skip}
              >
                Skip
              </Button>
            )}
            <Button
              type="button"
              disabled={busy || (!request?.retry && picked.length === 0)}
              onClick={request?.retry ?? (() => void attach())}
            >
              {request
                ? request.retry
                  ? "Retry answer"
                  : picked.length > 1
                    ? `Use ${picked.length} references`
                    : "Use reference"
                : `Add ${picked.length > 0 ? picked.length : ""} reference${picked.length === 1 ? "" : "s"}`}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
