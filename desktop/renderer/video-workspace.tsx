import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { FilmIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import {
  ResizablePanel,
  ResizablePanelGroup,
} from "@app/ui/components/resizable";
import type { Workspace } from "@/lib/desktop/bridge";
import { DESKTOP_WINDOW_CONTROLS_RIGHT_INSET } from "@/scaffolds/desktop/chrome/title-bar";
import { AgentPane } from "@/scaffolds/desktop/workbench/agent-pane";
import { inlineSubagentPlacement } from "@/scaffolds/desktop/workbench/native-agent-activity";
import { useNativeChatWindowState } from "@/scaffolds/desktop/workbench/use-native-chat-window-state";
import {
  ChatPaneResizeHandle,
  WORKBENCH_CHAT_PANEL_SIZE,
  WorkbenchTitleBar,
} from "@/scaffolds/desktop/workbench/workbench-layout";
import workbenchStyles from "@/scaffolds/desktop/workbench/workspace-workbench.module.css";
import { PanelIsPresented } from "@/scaffolds/desktop/workbench/workbench-panel-content";
import {
  SideChatInlinePlacement,
  SideChatInlineRegion,
} from "@/scaffolds/desktop/workbench/side-chat-inline-placement";
import {
  VIDEO_PROJECTS_PATH,
  type VideoHostBridge,
} from "../src/bridge/video-comment";
import {
  videoEditorFrameClassName,
  VideoEditorSkeleton,
} from "./video-editor/editor-skeleton";
import { FilmChatContext } from "@/lib/desktop/film-chat-context";
import "./video-editor/style.css";
import { VideoExportDialog } from "./video-editor/export-dialog";
import { VideoCommentNotice } from "./video-comment-notice";
import { VideoWorkspaceController } from "./video-workspace-controller";

// Load the editor alongside the workspace lookup. Chat only needs the latter.
const videoEditor = import("./video-editor/video-editor").then(
  ({ VideoEditorSurface }) => ({ default: VideoEditorSurface }),
  (error: unknown) => {
    console.error("Could not load the video editor.", error);
    return { default: VideoEditorLoadError };
  }
);
const VideoEditorSurface = lazy(() => videoEditor);

export default function VideoWorkspace({
  bridge,
}: {
  bridge: VideoHostBridge;
}) {
  const router = useRouter();
  const [host] = useState(() => new VideoWorkspaceController(bridge));
  const state = useSyncExternalStore(host.subscribe, host.read, host.read);
  const [readyProject, setReadyProject] = useState<string>();
  const { poppedOut, capturedInputChannel, known } = useNativeChatWindowState();
  const showChat = state.loaded ? state.chatOpen : bridge.chatAvailable;
  const framed = !poppedOut;
  const canComment =
    state.chatOpen && state.workspace && state.chatScope && !state.error;
  const navigation = (
    <WorkbenchTitleBar
      className={
        state.projectId && (!showChat || poppedOut) ? "max-w-[45%]" : undefined
      }
      navigationScope="window"
      onHome={() => router.push("/desktop/welcome")}
      reserveRightWindowControls={state.loaded && !state.projectId}
    />
  );
  useEffect(() => host.mount(), [host]);
  useLayoutEffect(() => {
    if (known) host.setCommentWindow(poppedOut, capturedInputChannel);
  }, [host, poppedOut, capturedInputChannel, known]);

  return (
    <main
      className={`flex h-svh min-h-0 flex-col overflow-hidden bg-background ${workbenchStyles.workbench}`}
      aria-label="Videos"
    >
      {state.loaded && !state.projectId ? (
        <>
          {navigation}
          <div className="p-6 text-sm">
            <p role="alert">{state.error}</p>
            <a
              href={VIDEO_PROJECTS_PATH}
              className="mt-2 inline-block underline"
            >
              Back to Videos
            </a>
          </div>
        </>
      ) : (
        <div className="min-h-0 flex-1">
          <ResizablePanelGroup
            orientation="horizontal"
            resizeTargetMinimumSize={{ fine: 10, coarse: 10 }}
          >
            {(showChat || poppedOut) && (
              <>
                <ResizablePanel
                  id="video-chat"
                  {...WORKBENCH_CHAT_PANEL_SIZE}
                  hidden={poppedOut}
                  inert={poppedOut}
                  className="flex min-h-0 flex-col"
                >
                  {!poppedOut && navigation}
                  <aside
                    aria-label="Video chat"
                    data-testid="video-chat"
                    className={`flex min-h-0 min-w-0 flex-1 flex-col ${workbenchStyles.chatPane}`}
                  >
                    {state.error && (
                      <p
                        role="alert"
                        className="px-4 py-2 text-xs text-destructive"
                      >
                        {state.error}
                      </p>
                    )}
                    {state.workspace && state.chatScope ? (
                      <PanelIsPresented.Provider value={!poppedOut}>
                        <VideoChat
                          key={state.workspace.id}
                          host={host}
                          workspace={state.workspace}
                          persistenceScope={state.chatScope}
                          showMainChat={!poppedOut}
                          firstRequestGuidance={FilmChatContext.firstRequestGuidance(
                            state.chatProjectEntry
                          )}
                        />
                      </PanelIsPresented.Provider>
                    ) : (
                      !state.error && (
                        <p
                          role="status"
                          className="px-4 py-2 text-xs text-muted-foreground"
                        >
                          Opening chat…
                        </p>
                      )
                    )}
                  </aside>
                </ResizablePanel>
                <ChatPaneResizeHandle
                  label="Resize chat and video"
                  hidden={poppedOut}
                />
              </>
            )}
            <ResizablePanel
              key="video-editor"
              id="video-editor"
              minSize="360px"
              className="flex min-h-0 min-w-0 flex-col"
            >
              <header
                className={`desktop-drag-area desktop-title-bar-height relative flex shrink-0 items-center${poppedOut ? ` ${workbenchStyles.titleBarDivider}` : ""}`}
                style={{ paddingRight: DESKTOP_WINDOW_CONTROLS_RIGHT_INSET }}
              >
                {(!showChat || poppedOut) && navigation}
                {state.projectTitle && (
                  <div
                    role="tablist"
                    aria-label="Open editors"
                    className="flex min-w-0 items-center"
                  >
                    <div
                      id="video-project-tab"
                      role="tab"
                      tabIndex={0}
                      aria-selected="true"
                      aria-controls="video-project-panel"
                      className="desktop-no-drag flex h-7 min-w-0 max-w-64 select-none items-center gap-1.5 rounded-md bg-muted px-2 text-xs font-medium text-foreground shadow-xs focus-visible:outline-ring"
                    >
                      <FilmIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0"
                      />
                      <span className="truncate">{state.projectTitle}</span>
                    </div>
                  </div>
                )}
                {state.projectId && (
                  <VideoExportDialog
                    key={state.projectId}
                    bridge={bridge}
                    projectId={state.projectId}
                    available={state.exportAvailable === true}
                    disabled={readyProject !== state.projectId}
                  />
                )}
              </header>
              <VideoCommentNotice submission={host.commentSubmission} />
              <div
                id="video-project-panel"
                role="tabpanel"
                aria-labelledby={
                  state.projectTitle ? "video-project-tab" : undefined
                }
                className={`min-h-0 min-w-0 flex-1 overflow-hidden ${framed ? videoEditorFrameClassName : ""}`}
              >
                {state.projectId ? (
                  <Suspense fallback={<VideoEditorSkeleton />}>
                    <VideoEditorSurface
                      key={state.projectId}
                      projectId={state.projectId}
                      projectRoot={state.projectRoot}
                      projectEntry={state.chatProjectEntry}
                      bridge={bridge}
                      onReady={setReadyProject}
                      captureSubmit={
                        canComment
                          ? host.commentSubmission.captureSubmit
                          : undefined
                      }
                    />
                  </Suspense>
                ) : (
                  <VideoEditorSkeleton />
                )}
              </div>
            </ResizablePanel>
          </ResizablePanelGroup>
        </div>
      )}
    </main>
  );
}

function VideoEditorLoadError() {
  return (
    <p role="alert" className="p-4 text-sm text-destructive">
      Could not load the video editor.
    </p>
  );
}

function VideoChat({
  host,
  workspace,
  persistenceScope,
  showMainChat,
  firstRequestGuidance,
}: {
  host: VideoWorkspaceController;
  workspace: Workspace;
  persistenceScope: string;
  showMainChat: boolean;
  firstRequestGuidance?: string;
}) {
  const [sideChat] = useState(() => new SideChatInlinePlacement());
  return (
    <>
      <AgentPane
        className="min-h-0 flex-1"
        workspace={workspace}
        initialSession={null}
        allowChatWindow
        persistenceScope={persistenceScope}
        showMainChat={showMainChat}
        autofocus={false}
        firstRequestGuidance={firstRequestGuidance}
        sideChatPlacement={sideChat}
        subagentPlacement={inlineSubagentPlacement}
        bindCapturedInput={showMainChat ? host.commentChat.bind : undefined}
      />
      <SideChatInlineRegion
        placement={sideChat}
        className="h-[40%] shrink-0 border-t"
      />
    </>
  );
}
