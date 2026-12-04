import { useRef, useState, type KeyboardEvent, type Ref } from "react";
import { createPortal } from "react-dom";
import { Button } from "@app/ui/components/button";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@app/ui/components/popover";
import {
  copyAbsolutePath,
  revealInFinder,
} from "@/scaffolds/desktop/workbench/workbench-file-actions";
import { VideoCommentComposer } from "./comment-composer";
import { VideoCommentPin } from "./comment-pin";

type MediaCommentDraft = {
  label: string;
  send(text: string): string | undefined;
};

export type PrepareMediaComment = (
  tile: HTMLButtonElement,
  at: [number, number]
) => Promise<MediaCommentDraft>;

type CommentCapture = { draft?: MediaCommentDraft; error?: string };

function commentError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

type MediaMenu = {
  id: number;
  open: boolean;
  tile: HTMLButtonElement;
  source: string;
  at: [number, number];
  capture?: CommentCapture;
};

export function VideoMediaContextMenu({
  projectRoot,
  prepareComment,
}: {
  projectRoot?: string;
  prepareComment?: PrepareMediaComment;
}) {
  const [menu, setMenu] = useState<MediaMenu>();
  const anchor = useRef({ getBoundingClientRect: () => new DOMRect() });
  const nextId = useRef(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const reveal = useRef<HTMLButtonElement>(null);
  const copy = useRef<HTMLButtonElement>(null);

  function setOpen(open: boolean, id?: number) {
    setMenu((current) =>
      current && (id === undefined || current.id === id)
        ? { ...current, open }
        : current
    );
  }

  function openMenu(target: EventTarget | null, point?: [number, number]) {
    if (!(target instanceof Element) || (!projectRoot && !prepareComment))
      return false;
    const tile = target.closest<HTMLButtonElement>(
      "button[data-role='video-media-item']"
    );
    const source = tile?.dataset.source;
    if (!tile || !source) return false;
    const bounds = tile.getBoundingClientRect();
    const at: [number, number] = point ?? [
      bounds.left + bounds.width / 2,
      bounds.top + bounds.height / 2,
    ];
    const id = ++nextId.current;
    anchor.current = {
      getBoundingClientRect: () => new DOMRect(at[0], at[1]),
    };
    setMenu({
      id,
      open: true,
      tile,
      source,
      at,
      capture: prepareComment && {},
    });
    const updateCapture = (capture: CommentCapture) =>
      setMenu((current) =>
        current?.id === id ? { ...current, capture } : current
      );
    void prepareComment?.(tile, at).then(
      (draft) => updateCapture({ draft }),
      (error: unknown) => updateCapture({ error: commentError(error) })
    );
    return true;
  }

  function moveFocus(event: KeyboardEvent) {
    const step =
      event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (
      !step ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    const target = event.target;
    const stops = [input.current, reveal.current, copy.current].filter(
      (element) => element !== null
    );
    const from =
      target instanceof Element && target.closest("form")
        ? input.current
        : target;
    const index = stops.findIndex((element) => element === from);
    const next = index < 0 ? undefined : stops[index + step];
    if (!next) return;
    event.preventDefault();
    next.focus();
  }

  return (
    <Popover open={menu?.open ?? false} onOpenChange={setOpen}>
      <PopoverAnchor virtualRef={anchor} />
      <aside
        className="media-pane"
        data-role="media"
        aria-label="Media"
        onContextMenu={(event) => {
          if (event.defaultPrevented) return;
          const { clientX, clientY } = event;
          if (
            openMenu(
              event.target,
              clientX || clientY ? [clientX, clientY] : undefined
            )
          )
            event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (event.defaultPrevented || event.repeat) return;
          if (
            event.key !== "ContextMenu" &&
            !(event.shiftKey && event.key === "F10")
          )
            return;
          if (openMenu(event.target)) event.preventDefault();
        }}
      />
      {menu?.open &&
        menu.capture &&
        createPortal(
          <VideoCommentPin
            className="fixed z-50"
            style={{ left: menu.at[0], top: menu.at[1] }}
          />,
          document.body
        )}
      {menu && (
        <PopoverContent
          key={menu.id}
          aria-label="Media actions"
          align="start"
          className="flex w-max max-w-[var(--radix-popover-content-available-width)] flex-col items-start gap-2 border-0 bg-transparent p-0 shadow-none"
          onKeyDown={moveFocus}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (input.current ?? reveal.current)?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (
              nextId.current === menu.id &&
              document.activeElement === document.body
            )
              menu.tile.focus({ preventScroll: true });
          }}
        >
          {menu.capture && (
            <MediaCommentForm
              inputRef={input}
              capture={menu.capture}
              open={menu.open}
              onClose={() => setOpen(false, menu.id)}
            />
          )}
          {projectRoot && (
            <div className="min-w-40 rounded-xl border border-border bg-popover p-1 shadow-md">
              <Button
                ref={reveal}
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start text-xs"
                onClick={() => {
                  void revealInFinder({ root: projectRoot }, menu.source);
                  setOpen(false);
                }}
              >
                Reveal in Finder
              </Button>
              <Button
                ref={copy}
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start text-xs"
                onClick={() => {
                  void copyAbsolutePath({ root: projectRoot }, menu.source);
                  setOpen(false);
                }}
              >
                Copy path
              </Button>
            </div>
          )}
        </PopoverContent>
      )}
    </Popover>
  );
}

function MediaCommentForm({
  inputRef,
  capture,
  open,
  onClose,
}: {
  inputRef: Ref<HTMLTextAreaElement>;
  capture: CommentCapture;
  open: boolean;
  onClose(): void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");

  return (
    <VideoCommentComposer
      inputRef={inputRef}
      label={capture.draft?.label ?? "Media"}
      text={text}
      error={error || capture.error}
      sendDisabled={!open || !capture.draft}
      onTextChange={setText}
      onSubmit={(event) => {
        event.preventDefault();
        if (!capture.draft) return;
        const refusal = capture.draft.send(text.trim());
        if (refusal === undefined) onClose();
        else setError(refusal);
      }}
    />
  );
}
