/**
 * Workspace agent pane — the native agent's chat over the user's workspace.
 *
 * Mounts native chat and the external-agent panel when Desktop offers one.
 * The host supplies the startup session or first message for this workspace.
 */

"use client";

import { useMemo } from "react";
import { cn } from "@app/ui/lib/utils";
import {
  useDesktopBridge,
  workspaces,
  type Workspace,
} from "@/lib/desktop/bridge";
import { reply_images } from "@/kits/agent-chat/reply-images";
import type {
  NativeChatController,
  NativeChatEditorSurfaces,
} from "@/lib/agent-chat/native-chat-controller";
import type { SideChatPlacement } from "./side-chat-placement";
import type { SubagentPlacement } from "./subagent-placement";
import {
  NativeAgentPaneGate,
  type NativeFirstMessage,
} from "./native-agent-pane";
import { NativeExternalAgentPanel } from "./native-external-agent-panel";
import type { NativeBackgroundProcessController } from "@/lib/agent-chat/native-background-process-controller";
import type { NativeChatWindowDraft } from "@grida/desktop-bridge";

export type AgentPaneProps = {
  workspace: Workspace;
  initialSession: string | null;
  initialProfileId?: string;
  onInitialSessionOpened?: () => void;
  firstMessage?: NativeFirstMessage;
  /** Offers the native window action for an attached saved chat. */
  allowChatWindow?: boolean;
  /** Keeps this presentation's selection and composer drafts independent. */
  persistenceScope?: string;
  windowDraft?: NativeChatWindowDraft & { applied: boolean };
  /** Shows the native chat without the external-agent panel. */
  nativeOnly?: boolean;
  /** Whether to mount the primary chat presentation owned by this pane. */
  showMainChat?: boolean;
  /** The workspace Processes panel uses the chat's live process controls. */
  showBackgroundProcesses?: boolean;
  /** Connects an optional host-owned input source to this pane's chat. */
  bindCapturedInput?: (controller: NativeChatController) => () => void;
  /** An input source is currently using the chat even without its view. */
  needsCapturedInput?: boolean;
  /** Artifact presentation supplied by the host. */
  surfaceHost?: NativeChatEditorSurfaces;
  onProjectOnly?: () => void;
  /** Where the chat's side chat is shown in this workbench. */
  sideChatPlacement: SideChatPlacement;
  subagentPlacement?: SubagentPlacement;
  onProcessesChange?: (
    processes: NativeBackgroundProcessController | null
  ) => void;
  className?: string;
};

export function AgentPane({
  workspace,
  initialSession,
  initialProfileId,
  onInitialSessionOpened,
  firstMessage,
  allowChatWindow,
  persistenceScope,
  windowDraft,
  nativeOnly,
  showMainChat,
  showBackgroundProcesses,
  bindCapturedInput,
  needsCapturedInput,
  surfaceHost,
  onProjectOnly,
  sideChatPlacement,
  subagentPlacement,
  onProcessesChange,
  className,
}: AgentPaneProps) {
  const bridge = useDesktopBridge();
  const chat = bridge?.nativeChat;
  const workspaceId = workspace.id;
  const workspaceRoot = workspace.root;
  const persistenceKey = persistenceScope
    ? `${workspaceId}/${persistenceScope}`
    : workspaceId;
  const resolveImage = useMemo(
    () =>
      reply_images.workspaceResolver(workspaceRoot, (path) =>
        workspaces.mediaUrl(workspaceId, path)
      ),
    [workspaceId, workspaceRoot]
  );
  return (
    <div className={cn("flex h-full flex-col bg-background", className)}>
      {!nativeOnly && chat && bridge?.nativeExternalAgent && (
        <NativeExternalAgentPanel
          key={`local/${workspace.id}`}
          bridge={bridge.nativeExternalAgent}
        />
      )}
      {bridge && !chat && (
        // An installed Desktop older than the native agent has no chat
        // bridge; say so instead of leaving the pane empty.
        <p
          data-testid="workspace-agent-update-required"
          className="m-3 text-sm text-muted-foreground"
        >
          Update Grida Desktop to use the agent.{" "}
          <a
            href="https://grida.co/downloads"
            target="_blank"
            rel="noreferrer"
            className="underline"
          >
            Download the latest version
          </a>
        </p>
      )}
      {chat && (
        <reply_images.Workspace value={resolveImage}>
          <NativeAgentPaneGate
            key={workspaceId}
            bridge={chat}
            selectionKey={persistenceKey}
            draftScope={
              windowDraft
                ? windowDraft.scope
                  ? `${workspaceId}/${windowDraft.scope}`
                  : workspaceId
                : persistenceKey
            }
            windowDraft={windowDraft}
            workspaceId={workspaceId}
            workingDirectory={workspaceRoot}
            initialSession={initialSession}
            initialProfileId={initialProfileId}
            onInitialSessionOpened={onInitialSessionOpened}
            editorSurfaces={surfaceHost}
            sideChatPlacement={sideChatPlacement}
            subagentPlacement={subagentPlacement}
            firstMessage={firstMessage}
            allowChatWindow={allowChatWindow}
            showMainChat={showMainChat}
            showBackgroundProcesses={showBackgroundProcesses}
            bindCapturedInput={bindCapturedInput}
            needsCapturedInput={needsCapturedInput}
            onProjectOnly={onProjectOnly}
            onProcessesChange={onProcessesChange}
          />
        </reply_images.Workspace>
      )}
    </div>
  );
}
