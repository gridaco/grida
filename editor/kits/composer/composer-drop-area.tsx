"use client";

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { cn } from "@app/ui/lib/utils";
import { ComposerDropZone } from "./composer-drop-zone";
import {
  ComposerReferenceDrop,
  type ComposerReferenceReceiver,
} from "./composer-reference-drop";
import type { ComposerTransfer } from "./composer-transfer";

/**
 * A surface that accepts operating-system file and folder drops anywhere
 * inside it and forwards them through the composer's transfer intake. Behaviour
 * lives in {@link ComposerDropZone}; this component only attaches it and draws
 * the highlight while a file drag is over the surface.
 */
export function ComposerDropArea({
  onTransfer,
  onReferenceDrop,
  label = "Drop to attach",
  className,
  children,
  ...props
}: Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  /** Receives dropped resources. Omit when this surface does not accept drops. */
  onTransfer?: (event: ComposerTransfer.Event) => void;
  onReferenceDrop?: ComposerReferenceReceiver;
  label?: string;
  /** A render function can place the overlay inside a positioned descendant. */
  children?: ReactNode | ((overlay: ReactNode) => ReactNode);
}) {
  const surface = useRef<HTMLDivElement>(null);
  const onTransferRef = useRef(onTransfer);
  onTransferRef.current = onTransfer;
  const referenceDropRef = useRef(onReferenceDrop);
  referenceDropRef.current = onReferenceDrop;
  const acceptsDrops = onTransfer !== undefined;
  const acceptsReferenceDrops = onReferenceDrop !== undefined;
  const [zone] = useState(
    () => new ComposerDropZone((event) => onTransferRef.current?.(event))
  );
  useEffect(() => {
    const element = surface.current;
    if (!acceptsDrops || !element) return;
    return zone.connect(element, window);
  }, [acceptsDrops, zone]);
  useEffect(() => {
    const element = surface.current;
    if (!acceptsReferenceDrops || !element) return;
    return ComposerReferenceDrop.bind(element, {
      accepts: () => referenceDropRef.current?.accepts() ?? false,
      receive: (references) =>
        referenceDropRef.current?.receive(references) ?? false,
      hover: zone.setReferenceOver,
    });
  }, [acceptsReferenceDrops, zone]);
  const active = useSyncExternalStore(
    zone.subscribe,
    zone.getSnapshot,
    zone.getSnapshot
  );
  const overlay =
    (acceptsDrops || acceptsReferenceDrops) && active ? (
      <ComposerDropOverlay label={label} />
    ) : null;
  return (
    <div ref={surface} className={cn("relative", className)} {...props}>
      {typeof children === "function" ? (
        children(overlay)
      ) : (
        <>
          {children}
          {overlay}
        </>
      )}
    </div>
  );
}

/** The purely visual highlight; it never receives pointer or drag events. */
export function ComposerDropOverlay({ label }: { label: string }) {
  return (
    <div
      aria-hidden
      data-composer-drop-overlay=""
      className="pointer-events-none absolute inset-1 z-50 flex items-center justify-center rounded-xl border-2 border-dashed border-muted-foreground/40 bg-muted/80"
    >
      <span className="rounded-full border border-border bg-background px-3 py-1 text-sm font-medium text-foreground shadow-sm">
        {label}
      </span>
    </div>
  );
}
