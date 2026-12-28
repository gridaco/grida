import { isDesktopVoiceReady } from "@grida/desktop-bridge";
import { ArrowUpIcon, LoaderCircleIcon } from "lucide-react";
import { EditorSelectionIndicator } from "@/kits/agent-chat/editor-selection-indicator";
import {
  DictationActivity,
  DictationToggle,
  useComposerVoice,
} from "@/scaffolds/desktop/shared/composer-dictation-controls";
import { ComposerVoice } from "@/scaffolds/desktop/shared/composer-voice";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import type { VideoCommentDraft } from "./comments";

export function VideoCommentComposer({
  className = "",
  draft,
  error,
  inputRef,
  initialText,
  onSent,
  ...form
}: Pick<ComponentProps<"form">, "className" | "hidden"> & {
  draft?: VideoCommentDraft;
  error?: string;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  initialText?: string;
  onSent?(): void;
}) {
  const labelId = useId();
  const localInput = useRef<HTMLTextAreaElement>(null);
  const field = inputRef ?? localInput;
  const [refusal, setRefusal] = useState<string>();
  const { voice, state: voiceState } = useComposerVoice(
    draft ? ComposerVoice.desktopHost : undefined
  );
  const voiceReady =
    draft && voiceState.supported && isDesktopVoiceReady(voiceState.settings);
  const { sendPending, state } = voiceState;
  const canStop = state.phase === "starting" || state.phase === "recording";
  const sendDisabled = !draft || state.phase === "starting";

  useLayoutEffect(() => {
    setRefusal(undefined);
    if (!draft || draft.signal?.aborted) return;
    draft.signal?.addEventListener("abort", voice.cancel, { once: true });
    return () => {
      draft.signal?.removeEventListener("abort", voice.cancel);
      voice.cancel();
    };
  }, [draft, voice]);

  function startDictation(event: MouseEvent<HTMLButtonElement>) {
    const button = event.currentTarget;
    const input = field.current;
    if (!input || draft?.signal?.aborted) return;
    if (event.detail > 0) input.focus({ preventScroll: true });
    void voice.start(false, (transcript) => {
      if (!input.isConnected || draft?.signal?.aborted) return false;
      const separator = input.value && !/\s$/.test(input.value) ? " " : "";
      const value = input.value + separator + transcript;
      if (value.length > input.maxLength) return false;
      input.value = value;
      if (document.activeElement === button)
        input.focus({ preventScroll: true });
      return true;
    });
  }

  function requestSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = field.current;
    const current = voice.getSnapshot();
    if (
      !draft ||
      draft.signal?.aborted ||
      !input ||
      current.sendPending ||
      current.state.phase === "starting"
    )
      return;
    const submit = draft.prepareSend();
    const send = () => {
      if (!input.isConnected || draft.signal?.aborted) return;
      const message = submit(input.value.trim());
      if (message === undefined) onSent?.();
      else setRefusal(message);
    };
    if (!current.active) return send();
    input.focus({ preventScroll: true });
    voice.stopAndSend(send);
  }

  return (
    <form
      {...form}
      onSubmit={requestSend}
      data-dictating={canStop || undefined}
      onKeyDownCapture={(event) => {
        if (
          event.key !== "Escape" ||
          (!canStop && !event.repeat) ||
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) voice.stop();
      }}
      className={`w-72 max-w-full ${className}`}
      data-role="comment-composer"
      aria-label="Video comment"
      noValidate
    >
      <div className="flex flex-col gap-1 rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-md focus-within:border-ring">
        <div className="mx-2 mt-1 min-w-0">
          <EditorSelectionIndicator
            label={
              <span id={labelId} data-role="comment-target">
                {draft?.label ?? "Media"}
              </span>
            }
          />
        </div>
        <div className="flex items-end gap-1 pl-2">
          <textarea
            ref={field}
            name="comment"
            data-role="comment-text"
            aria-label="Comment"
            aria-describedby={labelId}
            className="min-h-8 max-h-28 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-sm/5 font-[375] text-[color:color-mix(in_srgb,var(--foreground)_90%,var(--popover))] outline-none placeholder:text-muted-foreground/50 [field-sizing:content]"
            rows={1}
            maxLength={4000}
            placeholder="Add an optional comment…"
            defaultValue={initialText}
            onKeyDown={(event) => {
              if (
                event.defaultPrevented ||
                event.key !== "Enter" ||
                event.shiftKey ||
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229
              )
                return;
              event.preventDefault();
              const input = event.currentTarget;
              if (
                !event.repeat &&
                !input.readOnly &&
                !sendDisabled &&
                !sendPending
              )
                input.form?.requestSubmit();
            }}
          />
          {voiceReady && (
            <DictationToggle
              state={voiceState}
              onStop={voice.stop}
              onStart={startDictation}
            />
          )}
          <button
            type="submit"
            data-role="comment-open-chat"
            aria-label={sendPending ? "Sending…" : "Send to Chat"}
            aria-busy={sendPending}
            aria-disabled={sendPending || undefined}
            title={sendPending ? "Sending…" : "Send to Chat (Enter)"}
            className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-full bg-primary text-primary-foreground outline-none transition-colors hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 aria-disabled:opacity-50"
            disabled={sendDisabled}
          >
            {sendPending ? (
              <LoaderCircleIcon
                aria-hidden="true"
                className="size-4 animate-spin motion-reduce:animate-none"
              />
            ) : (
              <ArrowUpIcon aria-hidden="true" className="size-4" />
            )}
          </button>
        </div>
        {voiceState.active && (
          <DictationActivity
            state={state}
            cancel={() => {
              voice.cancel();
              field.current?.focus({ preventScroll: true });
            }}
          />
        )}
        {voiceState.notice && (
          <p role="status" className="px-2 pb-1 text-xs text-muted-foreground">
            {voiceState.notice.text}
          </p>
        )}
      </div>
      <p
        data-role="comment-error"
        role="status"
        className="mt-1.5 rounded-lg border border-border bg-popover px-3 py-1.5 text-xs text-destructive shadow-md empty:hidden"
      >
        {refusal ?? error}
      </p>
    </form>
  );
}
