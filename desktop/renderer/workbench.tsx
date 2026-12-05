import { lazy, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import {
  VIDEO_PROJECT_PARAM,
  VIDEO_PROJECTS_PATH,
  type VideoHostBridge,
  type VideoProjectsBridge,
} from "../src/bridge/video-comment";
import { VideoWorkspaceLoading } from "./video-editor/editor-skeleton";
import { VideoProjects } from "./video-projects";
import { DesktopReplyImages } from "./reply-images";

const Home = lazy(() => import("@/scaffolds/desktop/home/home-page"));
const VideoWorkspace = lazy(() => import("./video-workspace"));

const pages = {
  "/desktop/onboarding": lazy(
    () => import("@/scaffolds/desktop/onboarding/onboarding-page")
  ),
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
  route:
    | keyof typeof pages
    | "/desktop"
    | "/desktop/welcome"
    | "/desktop/workspace";
  videoHost?: VideoHostBridge;
  videoProjects?: VideoProjectsBridge;
}) {
  const isHome = route === "/desktop" || route === "/desktop/welcome";
  const isVideo = route === "/desktop/workspace";
  const Page = isHome || isVideo ? null : pages[route];
  const params = useSearchParams();
  return (
    <DesktopReplyImages>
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
    </DesktopReplyImages>
  );
}
