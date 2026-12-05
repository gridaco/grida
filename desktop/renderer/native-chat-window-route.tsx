import { useDeferredModule } from "@/scaffolds/desktop/shared/use-deferred-module";
import {
  WorkspaceGate,
  WorkspaceLoading,
} from "@/scaffolds/desktop/workbench/workspace-gate";
import { CHAT_WINDOW_FILM_ENTRY } from "../src/bridge/native-chat-window";

const loadChatWindow = () => import("./native-chat-window");

export function NativeChatWindowRoute({ params }: { params: URLSearchParams }) {
  const workspaceId = params.get("id");
  const launch = new URLSearchParams(location.hash.slice(1));
  const draftId = launch.get("draft");
  const chatWindow = useDeferredModule(loadChatWindow, "Couldn’t load Chat.");

  return (
    <div className="h-svh overflow-hidden bg-background">
      <WorkspaceGate key={workspaceId} workspaceId={workspaceId}>
        {(workspace) => {
          if (!chatWindow) return <WorkspaceLoading />;
          if (chatWindow === "error")
            return (
              <p role="alert" className="p-6 text-sm text-muted-foreground">
                Couldn’t load Chat.
              </p>
            );
          const NativeChatWindow = chatWindow.default;
          return (
            <NativeChatWindow
              workspace={workspace}
              initialSession={params.get("session")}
              initialProfileId={launch.get("chat-profile") ?? undefined}
              filmEntry={launch.get(CHAT_WINDOW_FILM_ENTRY) ?? undefined}
              windowDraft={
                draftId
                  ? {
                      id: draftId,
                      checkpoint: {
                        document: launch.get("draft-document"),
                        attachment: launch.get("draft-attachment"),
                      },
                      scope: launch.get("draft-scope") ?? undefined,
                    }
                  : undefined
              }
            />
          );
        }}
      </WorkspaceGate>
    </div>
  );
}
