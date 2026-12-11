import { useEffect, useRef, useState, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@app/ui/components/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@app/ui/components/popover";

type PreviewError = { name?: string; message: string };

function describeError(error: unknown): PreviewError {
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    const name =
      "name" in error && typeof error.name === "string"
        ? error.name.trim()
        : "";
    return {
      name: name && name !== "Error" ? name : undefined,
      message: error.message,
    };
  }
  return { message: String(error) };
}

function CopyError({
  text,
  buttonRef,
}: {
  text: string;
  buttonRef: Ref<HTMLButtonElement>;
}) {
  const [label, setLabel] = useState("Copy");
  return (
    <Button
      ref={buttonRef}
      type="button"
      variant="outline"
      size="xs"
      className="justify-self-end"
      aria-live="polite"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setLabel("Copied");
        } catch {
          setLabel("Copy failed");
        }
      }}
    >
      {label}
    </Button>
  );
}

function ErrorIndicator({ error }: { error: PreviewError }) {
  const [open, setOpen] = useState(false);
  const openedByHover = useRef(false);
  const closeTimer = useRef<number>(undefined);
  const copyButton = useRef<HTMLButtonElement>(null);
  const text = error.name ? `${error.name}\n${error.message}` : error.message;

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  const keepOpen = () => window.clearTimeout(closeTimer.current);
  const closeAfterHover = () => {
    keepOpen();
    if (openedByHover.current)
      closeTimer.current = window.setTimeout(() => setOpen(false), 150);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) openedByHover.current = false;
        keepOpen();
        setOpen(nextOpen);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Preview error details"
          onPointerEnter={(event) => {
            if (event.pointerType === "touch") return;
            keepOpen();
            if (open) return;
            openedByHover.current = true;
            setOpen(true);
          }}
          onPointerLeave={closeAfterHover}
          onClick={(event) => {
            if (!open || !openedByHover.current) return;
            event.preventDefault();
            openedByHover.current = false;
            keepOpen();
            if (event.detail === 0) copyButton.current?.focus();
          }}
        >
          <span
            aria-hidden="true"
            className="size-2 rounded-full bg-destructive ring-1 ring-background"
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label="Preview error details"
        align="start"
        className="grid w-80 max-w-[calc(100vw-1rem)] gap-2 p-3 text-xs"
        onPointerEnter={keepOpen}
        onPointerLeave={closeAfterHover}
        onOpenAutoFocus={(event) => {
          if (openedByHover.current) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          if (openedByHover.current) event.preventDefault();
        }}
      >
        {error.name && (
          <p className="wrap-anywhere font-medium">{error.name}</p>
        )}
        <p className="max-h-48 overflow-auto wrap-anywhere whitespace-pre-wrap select-text">
          {error.message}
        </p>
        <CopyError key={text} text={text} buttonRef={copyButton} />
      </PopoverContent>
    </Popover>
  );
}

export function mountPreviewError(container: HTMLElement) {
  const root = createRoot(container);
  const render = (error?: PreviewError) =>
    root.render(
      <>
        <span role="status" className="sr-only">
          {error?.message}
        </span>
        {error && <ErrorIndicator error={error} />}
      </>
    );
  render();
  return {
    show: (error: unknown) => render(describeError(error)),
    clear: () => render(),
    dispose: () => root.unmount(),
  };
}
