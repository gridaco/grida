import { isDesktopVoiceReady } from "@grida/desktop-bridge";
import {
  ArrowUpIcon,
  LoaderCircleIcon,
  MicIcon,
  SquareIcon,
} from "lucide-react";
import { EditorSelectionIndicator } from "@/kits/agent-chat/editor-selection-indicator";
import {
  DictationActivity,
  DictationButton,
  useComposerVoice,
} from "@/scaffolds/desktop/shared/composer-dictation-controls";
import { ComposerVoice } from "@/scaffolds/desktop/shared/composer-voice";
import {
  useId,
  useLayoutEffect,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from "react";

export function VideoCommentComposer({
  className = "",
  label,
  error,
  inputRef,
  text,
  sendDisabled = true,
  draftSignal,
  onTextChange,
  ...form
}: Pick<ComponentProps<"form">, "className" | "hidden" | "onSubmit"> & {
  label?: ReactNode;
  error?: string;
  inputRef?: Ref<HTMLTextAreaElement>;
  text?: string;
  sendDisabled?: boolean;
  draftSignal?: AbortSignal;
  onTextChange?(value: string): void;
}) {
  const labelId = useId();
  const { voice, state: voiceState } = useComposerVoice(
    sendDisabled ? undefined : ComposerVoice.desktopHost
  );
  const voiceReady =
    !sendDisabled &&
    voiceState.supported &&
    isDesktopVoiceReady(voiceState.settings);
  const transcribing = voiceState.state.phase === "finishing";

  useLayoutEffect(() => {
    if (sendDisabled || draftSignal?.aborted) return;
    draftSignal?.addEventListener("abort", voice.cancel, { once: true });
    return () => {
      draftSignal?.removeEventListener("abort", voice.cancel);
      voice.cancel();
    };
  }, [draftSignal, sendDisabled, voice]);

  function toggleDictation(button: HTMLButtonElement) {
    if (transcribing) return;
    if (voiceState.active) {
      voice.stop();
      return;
    }
    const input = button.form?.elements.namedItem("comment");
    if (!(input instanceof HTMLTextAreaElement) || draftSignal?.aborted) return;
    void voice.start(false, (transcript) => {
      if (!input.isConnected || draftSignal?.aborted) return false;
      const separator = input.value && !/\s$/.test(input.value) ? " " : "";
      const value = input.value + separator + transcript;
      if (value.length > input.maxLength) return false;
      if (onTextChange) onTextChange(value);
      else input.value = value;
      if (document.activeElement === button)
        input.focus({ preventScroll: true });
      return true;
    });
  }

  return (
    <form
      {...form}
      onSubmitCapture={(event) => {
        if (voiceState.active) {
          event.preventDefault();
          event.stopPropagation();
        }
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
                {label}
              </span>
            }
          />
        </div>
        <div className="flex items-end gap-1 pl-2">
          <textarea
            ref={inputRef}
            name="comment"
            data-role="comment-text"
            aria-label="Comment"
            aria-describedby={labelId}
            className="min-h-8 max-h-28 min-w-0 flex-1 resize-none bg-transparent py-1.5 text-sm/5 font-[375] text-[color:color-mix(in_srgb,var(--foreground)_90%,var(--popover))] outline-none placeholder:text-muted-foreground/50 [field-sizing:content]"
            rows={1}
            maxLength={4000}
            placeholder="Add an optional comment…"
            value={text}
            onChange={
              onTextChange && ((event) => onTextChange(event.target.value))
            }
            onKeyDown={(event) => {
              if (
                event.defaultPrevented ||
                event.key !== "Enter" ||
                event.shiftKey ||
                event.nativeEvent.isComposing
              )
                return;
              event.preventDefault();
              const input = event.currentTarget;
              if (
                !event.repeat &&
                !input.readOnly &&
                !sendDisabled &&
                !voiceState.active
              )
                input.form?.requestSubmit();
            }}
          />
          {voiceReady && (
            <DictationButton
              label={
                transcribing
                  ? "Transcribing…"
                  : voiceState.active
                    ? "Stop dictation"
                    : "Dictate"
              }
              aria-disabled={transcribing || undefined}
              className="aria-disabled:opacity-50"
              onClick={(event) => toggleDictation(event.currentTarget)}
            >
              {transcribing ? (
                <LoaderCircleIcon
                  aria-hidden="true"
                  className="size-4 animate-spin motion-reduce:animate-none"
                />
              ) : voiceState.active ? (
                <SquareIcon
                  aria-hidden="true"
                  className="size-3 fill-current"
                />
              ) : (
                <MicIcon aria-hidden="true" className="size-4" />
              )}
            </DictationButton>
          )}
          <button
            type="submit"
            data-role="comment-open-chat"
            aria-label="Send to Chat"
            title="Send to Chat (Enter)"
            className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-full bg-primary text-primary-foreground outline-none transition-colors hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
            disabled={sendDisabled || voiceState.active}
          >
            <ArrowUpIcon aria-hidden="true" className="size-4" />
          </button>
        </div>
        {voiceState.active && (
          <DictationActivity state={voiceState.state} cancel={voice.cancel} />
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
        {error}
      </p>
    </form>
  );
}
