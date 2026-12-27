"use client";

import type { ComponentProps, ReactNode, Ref } from "react";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@app/ui/ai-elements/conversation";
import { ComposerDropArea } from "@/kits/composer/composer-drop-area";
import { ComposerAgent, type AgentChoice } from "../shared/composer-agent";
import layout from "./native-chat-layout.module.css";

/** The swipe viewport owns the full pane. A runtime can opt in to chat-wide drops. */
export function ChatSurface({
  children,
  ...props
}: Omit<ComponentProps<typeof ComposerDropArea>, "children" | "className"> & {
  children: ReactNode;
}) {
  return (
    <ComposerDropArea
      {...props}
      data-chat-list-swipe-surface=""
      className={`flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground ${layout.chatListSwipeSurface}`}
    >
      {(dropOverlay) => (
        <>
          <div aria-hidden className={layout.chatListSwipeSpacer} />
          <div
            className={`relative flex min-h-0 flex-1 flex-col ${layout.chatListSwipeViewport}`}
          >
            {children}
            {dropOverlay}
          </div>
        </>
      )}
    </ComposerDropArea>
  );
}

/** Keep the title, body and composer in the same places when changing agents. */
export function ChatPaneLayout({
  ref,
  choice,
  inert,
  header,
  composer,
  children,
}: {
  ref?: Ref<HTMLDivElement>;
  inert?: boolean;
  choice?: AgentChoice | null;
  header: ReactNode;
  composer: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      ref={ref}
      inert={inert}
      className="relative flex min-h-0 flex-1 flex-col"
    >
      <div className="min-w-0 shrink-0">{header}</div>
      <ComposerAgent value={choice ?? null}>
        {children}
        <div className={`shrink-0 pt-3 pb-4 ${layout.contentInset}`}>
          {composer}
        </div>
      </ComposerAgent>
    </div>
  );
}

export function ChatComposerSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading composer"
      className="h-[calc(6.5rem+2px)] rounded-2xl bg-muted"
    />
  );
}

export function ChatPrompts({ children }: { children: ReactNode }) {
  // The scroll viewport's padding leaves room for the card shadows.
  return (
    <div
      className={`relative z-10 -my-1 flex min-h-0 max-h-[75%] flex-col gap-3 overflow-y-auto py-3 empty:hidden [&>[data-question-prompt]:not(:only-child)]:min-h-44 ${layout.contentInset}`}
    >
      {children}
    </div>
  );
}

/** Keep navigation and search inside the conversation's scroll context. */
export function ChatTranscript({
  running,
  working,
  questions,
  navigator,
  find,
  children,
}: {
  running: boolean;
  working: boolean;
  questions: boolean;
  navigator: ReactNode;
  find: ReactNode;
  children: ReactNode;
}) {
  return (
    <Conversation
      className={questions ? "min-h-8 flex-1" : "min-h-0 flex-1"}
      initial="instant"
      resize={running ? "smooth" : "instant"}
    >
      {/* See test/desktop-agent-chat-scrollbar.md. */}
      <ConversationContent
        scrollbar="custom"
        className={`gap-4 pb-4 ${layout.contentInset} ${layout.transcript}`}
        scrollClassName="desktop-native-drag-scroll-viewport scroll-fade-y scroll-fade-4 scroll-py-5"
      >
        {children}
      </ConversationContent>
      {navigator}
      <ConversationScrollButton working={working} />
      {find}
    </Conversation>
  );
}
