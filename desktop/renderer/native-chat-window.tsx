import { useCallback, useEffect, useState } from "react";
import type { Workspace } from "@/lib/desktop/bridge";
import type { NativeChatWindowDraft } from "@grida/desktop-bridge";
import { TitleBar } from "@/scaffolds/desktop/chrome/title-bar";
import { AgentPane } from "@/scaffolds/desktop/workbench/agent-pane";
import { inlineSubagentPlacement } from "@/scaffolds/desktop/workbench/native-agent-activity";
import { ReturnChatToMainWindowButton } from "@/scaffolds/desktop/workbench/native-chat-controls";
import {
  SideChatInlinePlacement,
  SideChatInlineRegion,
} from "@/scaffolds/desktop/workbench/side-chat-inline-placement";

const appliedLaunchKey = "grida.nativeChatWindow.appliedLaunch";

export default function NativeChatWindow({
  workspace,
  initialSession,
  initialProfileId,
  windowDraft,
}: {
  workspace: Workspace;
  initialSession: string | null;
  initialProfileId?: string;
  windowDraft?: NativeChatWindowDraft;
}) {
  const [sideChats] = useState(() => new SideChatInlinePlacement());
  const [startup] = useState(() => {
    const launch = window.location.href;
    const applied = sessionStorage.getItem(appliedLaunchKey) === launch;
    return {
      launch,
      session: applied ? null : initialSession,
      profile: applied ? undefined : initialProfileId,
      draft: windowDraft && { ...windowDraft, applied },
    };
  });
  const markLaunchApplied = useCallback(() => {
    // Keep the address stable because Main binds the attachment to it.
    sessionStorage.setItem(appliedLaunchKey, startup.launch);
  }, [startup.launch]);

  useEffect(() => {
    const previous = document.title;
    document.title = `${workspace.name} · Chat`;
    return () => {
      document.title = previous;
    };
  }, [workspace.name]);

  return (
    <main
      className="flex h-full min-h-0 flex-col bg-background"
      aria-label="Chat window"
      data-testid="native-chat-window"
    >
      <TitleBar className="border-b-0" navigationDisabled>
        <h1 className="truncate font-medium text-foreground">
          {workspace.name}
        </h1>
        <ReturnChatToMainWindowButton />
      </TitleBar>
      <AgentPane
        className="min-h-0 flex-1"
        workspace={workspace}
        initialSession={startup.session}
        initialProfileId={startup.profile}
        onInitialSessionOpened={markLaunchApplied}
        persistenceScope={startup.draft ? "draft-chat-window" : "chat-window"}
        windowDraft={startup.draft}
        nativeOnly
        sideChatPlacement={sideChats}
        subagentPlacement={inlineSubagentPlacement}
      />
      <SideChatInlineRegion
        placement={sideChats}
        className="h-[40%] shrink-0 border-t"
      />
    </main>
  );
}
