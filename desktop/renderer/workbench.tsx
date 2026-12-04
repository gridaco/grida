import { lazy, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { ReplyImageSourceProvider } from "@/kits/agent-chat/reply-images";
import { DesktopImagePolicy } from "@/lib/desktop/image-policy";
import {
  CHAT_WINDOW_FILM_ENTRY,
  NATIVE_CHAT_WINDOW_PARAM,
} from "../src/bridge/native-chat-window";
import {
  VIDEO_PROJECT_PARAM,
  VIDEO_PROJECTS_PATH,
  VIDEO_WORKSPACE_PARAM,
  type VideoHostBridge,
  type VideoProjectsBridge,
} from "../src/bridge/video-comment";
import { VideoWorkspaceLoading } from "./video-editor/editor-skeleton";
import { VideoProjects } from "./video-projects";

const imageSources = DesktopImagePolicy.sources([
  process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
  "https://library.grida.co",
  ...(process.env.NEXT_PUBLIC_GRIDA_LIBRARY_STORAGE_PROVIDER === "tigris"
    ? [process.env.NEXT_PUBLIC_GRIDA_LIBRARY_ASSET_ORIGIN ?? ""]
    : []),
]);

const WorkspacePage = lazy(() =>
  import("@/scaffolds/desktop/workbench/workspace-page").then((module) => ({
    default: module.WorkspacePage,
  }))
);
const NativeChatWindow = lazy(() => import("./native-chat-window"));

function WorkspaceRoute() {
  const params = useSearchParams();
  if (params.get(NATIVE_CHAT_WINDOW_PARAM) === "1") {
    const session = params.get("session");
    const launch = new URLSearchParams(location.hash.slice(1));
    const profile = launch.get("chat-profile");
    const draftId = launch.get("draft");
    return (
      <WorkspacePage
        workspaceId={params.get("id")}
        renderWorkspace={(workspace) => (
          <NativeChatWindow
            workspace={workspace}
            initialSession={session}
            initialProfileId={profile ?? undefined}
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
        )}
      />
    );
  }
  return (
    <WorkspacePage
      workspaceId={params.get("id")}
      initialActiveRelPath={params.get("path") ?? undefined}
    />
  );
}

const Home = lazy(() => import("@/scaffolds/desktop/home/home-page"));
const VideoWorkspace = lazy(() => import("./video-workspace"));

const pages = {
  "/desktop/onboarding": lazy(
    () => import("@/scaffolds/desktop/onboarding/onboarding-page")
  ),
  "/desktop/workspace": WorkspaceRoute,
  "/desktop/file": lazy(() => import("@/scaffolds/desktop/file/file-page")),
  "/desktop/settings": lazy(
    () => import("@/scaffolds/desktop/settings/settings-page")
  ),
  "/desktop/tools": lazy(() => import("@/scaffolds/desktop/tools/tools-page")),
};

export default function BundledWorkbench({
  route,
  videoHost,
  videoProjects,
}: {
  route: keyof typeof pages | "/desktop" | "/desktop/welcome";
  videoHost?: VideoHostBridge;
  videoProjects?: VideoProjectsBridge;
}) {
  const isHome = route === "/desktop" || route === "/desktop/welcome";
  const Page = isHome ? null : pages[route];
  const params = useSearchParams();
  const isVideo =
    route === "/desktop/workspace" && params.get(VIDEO_WORKSPACE_PARAM) === "1";
  return (
    <ReplyImageSourceProvider sources={imageSources}>
      <Suspense
        fallback={
          isVideo ? (
            <VideoWorkspaceLoading showChat={videoHost?.chatAvailable} />
          ) : (
            <div className="flex h-svh items-center justify-center text-xs text-muted-foreground">
              Loading…
            </div>
          )
        }
      >
        <div className="h-svh overflow-hidden bg-background">
          {isVideo ? (
            videoHost ? (
              <VideoWorkspace
                key={params.get(VIDEO_PROJECT_PARAM)}
                bridge={videoHost}
              />
            ) : (
              <main className="px-6 pt-16 text-sm">
                <p role="alert">This video project couldn’t be opened.</p>
                <a
                  href={VIDEO_PROJECTS_PATH}
                  className="mt-2 inline-block underline"
                >
                  Back to Videos
                </a>
              </main>
            )
          ) : Page ? (
            <Page />
          ) : (
            <Home
              videoPage={
                videoProjects && <VideoProjects bridge={videoProjects} />
              }
            />
          )}
        </div>
      </Suspense>
    </ReplyImageSourceProvider>
  );
}
