"use client";

import { useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@app/ui/components/alert-dialog";
import { ChatMessageView } from "@/kits/agent-chat";

/** Presents the host-prepared revision in its user-message position. */
export function NativeMessageRevision({
  draft,
  submitting,
  effortAvailable,
  disconnected,
  onChange,
  onCancel,
  onSubmit,
}: {
  draft: {
    messageId: string;
    text: string;
    subsequentMessages: number;
    unverified: boolean;
    reviewExpired?: true;
    effort?: "ultra";
    pausedTurnId?: string;
  };
  submitting: boolean;
  effortAvailable: boolean;
  disconnected: boolean;
  onChange: (text: string) => void;
  onCancel: () => void;
  onSubmit: (confirmPaused?: boolean) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  const later = draft.subsequentMessages;
  const effortUnavailable = draft.effort === "ultra" && !effortAvailable;
  const submitDisabled =
    effortUnavailable || disconnected || draft.reviewExpired;
  return (
    <>
      <ChatMessageView
        message={{
          id: draft.messageId,
          role: "user",
          parts: [{ type: "text", text: draft.text }],
        }}
        edit={{
          text: draft.text,
          submitting,
          readOnly: draft.unverified && !draft.reviewExpired,
          submitDisabled,
          submitLabel: draft.unverified ? "Retry edit" : "Send",
          onChange,
          onCancel,
          onSubmit: () => {
            if (!draft.pausedTurnId) {
              onSubmit();
              return;
            }
            const focused = document.activeElement;
            returnFocus.current =
              focused instanceof HTMLElement ? focused : null;
            setConfirming(true);
          },
          note: (
            <>
              <p>
                {later > 0
                  ? `Replaces this and ${later} later ${later === 1 ? "message" : "messages"}.`
                  : "Replaces this message."}{" "}
                Completed work isn’t undone.
              </p>
              {draft.reviewExpired && (
                <p>
                  This edit needs a fresh review. Copy your text, then cancel
                  and choose Edit and resubmit on the message again.
                </p>
              )}
              {draft.effort === "ultra" && (
                <p>
                  {effortUnavailable
                    ? "This message used Ultra effort, which is unavailable on the current connection."
                    : "This message keeps its original Ultra effort."}
                </p>
              )}
            </>
          ),
        }}
      />
      <AlertDialog
        open={!!draft.pausedTurnId && confirming}
        onOpenChange={setConfirming}
      >
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocus.current?.focus();
            returnFocus.current = null;
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Stop the paused turn?</AlertDialogTitle>
            <AlertDialogDescription>
              Sending this edit ends the paused turn and replaces the
              conversation from this message. Completed workspace changes stay
              in place.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction
              disabled={submitDisabled || submitting}
              onClick={() => onSubmit(true)}
            >
              Stop and send
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
