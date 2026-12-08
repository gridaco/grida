import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "@app/ui/components/button";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@app/ui/components/popover";
import {
  copyAbsolutePaths,
  revealInFinder,
} from "@/scaffolds/desktop/workbench/workbench-file-actions";
import { VideoCommentComposer } from "./comment-composer";
import { VideoCommentPin } from "./comment-pin";
import type { MediaContext } from "./media-pane";
import type {
  VideoContextDismissal,
  VideoContextRetarget,
} from "./context-dismissal";

type MediaCommentDraft = {
  label: string;
  send(text: string): string | undefined;
};

export type PrepareMediaComment = (
  targets: MediaContext["targets"],
  at: [number, number]
) => Promise<MediaCommentDraft>;

type CommentCapture = { draft?: MediaCommentDraft; error?: string };

function commentError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

type MediaMenu = {
  id: number;
  open: boolean;
  tile?: HTMLButtonElement;
  sources: string[];
  at: [number, number];
  initialText: string;
  capture?: CommentCapture;
};

export function VideoMediaContextMenu({
  projectRoot,
  readContext,
  prepareComment,
  contextDismissal,
}: {
  projectRoot?: string;
  readContext(target: Element, at?: [number, number]): MediaContext | undefined;
  prepareComment?: PrepareMediaComment;
  contextDismissal?: VideoContextDismissal;
}) {
  const [menu, setMenu] = useState<MediaMenu>();
  const anchor = useRef({ getBoundingClientRect: () => new DOMRect() });
  const nextId = useRef(0);
  const outsideDismissal = useRef<number>(undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const reveal = useRef<HTMLButtonElement>(null);
  const copy = useRef<HTMLButtonElement>(null);
  const releaseContext = useRef<() => void>(undefined);
  useLayoutEffect(() => () => releaseContext.current?.(), []);
  const requestMenu = useRef(openMenu);
  requestMenu.current = openMenu;
  useLayoutEffect(
    () =>
      contextDismissal?.onRetarget(
        (intent) =>
          intent.input === "contextmenu" &&
          requestMenu.current(intent.target, intent.at, intent)
      ),
    [contextDismissal]
  );

  function closeMenu(id: number) {
    if (id !== nextId.current) return;
    releaseContext.current?.();
    releaseContext.current = undefined;
    setMenu((current) =>
      current?.id === id ? { ...current, open: false } : current
    );
  }

  function openMenu(
    target: EventTarget | null,
    point?: [number, number],
    intent?: VideoContextRetarget
  ) {
    if (!(target instanceof Element) || (!projectRoot && !prepareComment))
      return false;
    const context = readContext(target, intent?.at);
    if (!context) return false;
    const { card, targets } = context;
    const bounds = (card ?? target).getBoundingClientRect();
    const at: [number, number] = point ?? [
      bounds.left + bounds.width / 2,
      bounds.top + bounds.height / 2,
    ];
    const show = (text: string) => {
      const id = ++nextId.current;
      const close = () => closeMenu(id);
      const release = contextDismissal?.open({
        kind: "media",
        readText: () => input.current?.value ?? text,
        dismiss: close,
        close,
      });
      releaseContext.current?.();
      releaseContext.current = release;
      anchor.current = {
        getBoundingClientRect: () => new DOMRect(at[0], at[1]),
      };
      setMenu({
        id,
        open: true,
        tile: card,
        sources: targets.map(({ item }) => item.source),
        at,
        initialText: text,
        capture: prepareComment && {},
      });
      const updateCapture = (capture: CommentCapture) =>
        setMenu((current) =>
          current?.id === id && current.open ? { ...current, capture } : current
        );
      void prepareComment?.(targets, at).then(
        (draft) => updateCapture({ draft }),
        (error: unknown) => updateCapture({ error: commentError(error) })
      );
    };
    if (intent) return intent.moveTo("media", show);
    show("");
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
    <Popover
      open={menu?.open ?? false}
      onOpenChange={(open) => {
        if (!open && menu) closeMenu(menu.id);
      }}
    >
      <PopoverAnchor virtualRef={anchor} />
      <aside
        className="media-pane select-none"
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
          data-role="video-media-actions"
          align="start"
          className="flex w-max max-w-[var(--radix-popover-content-available-width)] flex-col items-start gap-2 border-0 bg-transparent p-0 shadow-none"
          onKeyDown={moveFocus}
          onPointerDownOutside={(event) => {
            if (contextDismissal?.owns(event.detail.originalEvent.target)) {
              // Keep the backdrop mounted until it receives the whole click.
              event.preventDefault();
              return;
            }
            outsideDismissal.current = menu.id;
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (input.current ?? reveal.current)?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (
              nextId.current === menu.id &&
              outsideDismissal.current !== menu.id &&
              document.activeElement === document.body
            )
              menu.tile?.focus({ preventScroll: true });
          }}
        >
          {menu.capture && (
            <MediaCommentForm
              inputRef={input}
              capture={menu.capture}
              initialText={menu.initialText}
              open={menu.open}
              onClose={() => closeMenu(menu.id)}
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
                onClick={async () => {
                  closeMenu(menu.id);
                  for (const source of menu.sources)
                    await revealInFinder({ root: projectRoot }, source);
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
                  void copyAbsolutePaths({ root: projectRoot }, menu.sources);
                  closeMenu(menu.id);
                }}
              >
                {menu.sources.length > 1 ? "Copy paths" : "Copy path"}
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
  initialText,
  open,
  onClose,
}: {
  inputRef: Ref<HTMLTextAreaElement>;
  capture: CommentCapture;
  initialText: string;
  open: boolean;
  onClose(): void;
}) {
  const [text, setText] = useState(initialText);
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
