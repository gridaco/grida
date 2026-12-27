/**
 * Workspace agent pane — the native agent's chat over the user's workspace.
 *
 * Mounts native chat and the external-agent panel when Desktop offers one.
 * The host supplies the startup session or first message for this workspace.
 */

"use client";

import { useContext, useMemo } from "react";
import { WorkspaceChatHost } from "./workspace-chat-host";
import type { WorkspaceChatSurfaces } from "./chat-workbench-handoff";
import { cn } from "@app/ui/lib/utils";
import {
  useDesktopBridge,
  workspaces,
  type Workspace,
} from "@/lib/desktop/bridge";
import { reply_images } from "@/kits/agent-chat/reply-images";
import type { NativeChatController } from "@/lib/agent-chat/native-chat-controller";
import type { SideChatPlacement } from "./side-chat-placement";
import {
  NativeAgentPaneGate,
  type NativeFirstMessage,
  type NativeSubagentPlacement,
} from "./native-agent-pane";
import { NativeExternalAgentPanel } from "./native-external-agent-panel";
import type { NativeBackgroundProcessController } from "@/lib/agent-chat/native-background-process-controller";
import type { NativeChatWindowDraft } from "@grida/desktop-bridge";

export type CapturedChatInput = Pick<
  NativeChatController,
  "capturedInputScope" | "submitCapturedInput" | "subscribe"
> & {
  read(): Pick<ReturnType<NativeChatController["read"]>, "scope" | "selected">;
};
export type AgentPaneProps = {
  workspace: Workspace;
  initialSession: string | null;
  initialProfileId?: string;
  onInitialSessionOpened?: () => void;
  firstMessage?: NativeFirstMessage;
  firstRequestGuidance?: string;
  /** Offers the native window action for an attached saved chat. */
  allowChatWindow?: boolean;
  /** Keeps this presentation's selection and composer drafts independent. */
  persistenceScope?: string;
  windowDraft?: NativeChatWindowDraft & { applied: boolean };
  /** Shows the native chat without the external-agent panel. */
  nativeOnly?: boolean;
  /** Whether to mount the primary chat presentation owned by this pane. */
  showMainChat?: boolean;
  /** Focus the primary composer's editor on mount and draft restore. */
  autofocus?: boolean;
  /** The workspace Processes panel uses the chat's live process controls. */
  showBackgroundProcesses?: boolean;
  /** Connects an optional host-owned input source to this pane's chat. */
  bindCapturedInput?: (controller: CapturedChatInput) => () => void;
  /** Artifact presentation supplied by the host. */
  surfaceHost?: WorkspaceChatSurfaces;
  onProjectOnly?: () => void;
  /** Where the chat's side chat is shown in this workbench. */
  sideChatPlacement: SideChatPlacement;
  subagentPlacement?: NativeSubagentPlacement;
  onProcessesChange?: (
    processes: NativeBackgroundProcessController | null
  ) => void;
  className?: string;
};

export function AgentPane(props: AgentPaneProps) {
  const host = useContext(WorkspaceChatHost);
  if (!props.nativeOnly && host)
    return <host.Pane key={props.workspace.id} {...props} />;
  return <GridaAgentPane {...props} />;
}

export function GridaAgentPane({
  workspace,
  initialSession,
  initialProfileId,
  onInitialSessionOpened,
  firstMessage,
  firstRequestGuidance,
  allowChatWindow,
  persistenceScope,
  windowDraft,
  nativeOnly,
  showMainChat,
  autofocus,
  showBackgroundProcesses,
  bindCapturedInput,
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
            firstRequestGuidance={firstRequestGuidance}
            allowChatWindow={allowChatWindow}
            showMainChat={showMainChat}
            autofocus={autofocus}
            showBackgroundProcesses={showBackgroundProcesses}
            bindCapturedInput={bindCapturedInput}
            onProjectOnly={onProjectOnly}
            onProcessesChange={onProcessesChange}
          />
        </reply_images.Workspace>
      )}
    </div>
  );
}
