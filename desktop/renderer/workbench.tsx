import { lazy, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { ReplyImageSourceProvider } from "@/kits/agent-chat/reply-images";
import { DesktopImagePolicy } from "@/lib/desktop/image-policy";
import { NATIVE_CHAT_WINDOW_PARAM } from "../src/bridge/native-chat-window";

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
    const profile = session
      ? new URLSearchParams(location.hash.slice(1)).get("chat-profile")
      : null;
    return (
      <WorkspacePage
        workspaceId={params.get("id")}
        renderWorkspace={(workspace) => (
          <NativeChatWindow
            workspace={workspace}
            initialSession={session}
            initialProfileId={profile ?? undefined}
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

const pages = {
  "/desktop": Home,
  "/desktop/welcome": Home,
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
}: {
  route: keyof typeof pages;
}) {
  const Page = pages[route];
  return (
    <ReplyImageSourceProvider sources={imageSources}>
      <Suspense
        fallback={
          <div className="flex h-svh items-center justify-center text-xs text-muted-foreground">
            Loading…
          </div>
        }
      >
        <div className="h-svh overflow-hidden bg-background">
          <Page />
        </div>
      </Suspense>
    </ReplyImageSourceProvider>
  );
}
