import {
  lazy,
  Suspense,
  Fragment,
  type ComponentType,
  type PropsWithChildren,
  type ReactNode,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceChatHost } from "@/scaffolds/desktop/workbench/workspace-chat-host";
import type { ContextType } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { Button } from "@app/ui/components/button";
import { Toaster } from "@app/ui/components/sonner";
import { TooltipProvider } from "@app/ui/components/tooltip";
import { ThemeProvider } from "@/components/theme-provider";
import type { DesktopBridge } from "@grida/desktop-bridge";
import { NATIVE_CHAT_WINDOW_PARAM } from "../src/bridge/native-chat-window";
import {
  isVideoWorkspaceUrl,
  VIDEO_WORKSPACE_PARAM,
  type VideoHostBridge,
  type VideoProjectsBridge,
} from "../src/bridge/video-comment";
import logo from "../../editor/public/brand/grida-symbol-240.png";
import { DockedWorkspaceRoute } from "./docked-workspace-route";
import { NativeChatWindowRoute } from "./native-chat-window-route";
import { VideoWorkspaceLoading } from "./video-editor/editor-skeleton";
import "./app.css";

const Workbench = lazy(() => import("./workbench"));

function DesktopPage({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-svh flex-col">
      <div className="desktop-drag-area h-11 shrink-0" aria-hidden="true" />
      {children}
    </div>
  );
}

function SignIn({ start }: { start?: () => Promise<void> }) {
  const [phase, setPhase] = useState<"idle" | "starting" | "waiting">("idle");
  const [error, setError] = useState<string | null>(() =>
    new URLSearchParams(location.search).has("auth_error")
      ? "Sign-in could not be completed. Please try again."
      : null
  );

  async function signIn() {
    if (!start) return;
    setError(null);
    setPhase("starting");
    try {
      await start();
      setPhase("waiting");
    } catch {
      setError("Couldn't open the browser to sign in. Please try again.");
      setPhase("idle");
    }
  }

  return (
    <DesktopPage>
      <main
        data-testid="desktop-sign-in"
        className="flex flex-1 items-center justify-center"
      >
        <div className="flex w-full max-w-xs flex-col items-center gap-6 px-6 py-12 text-center">
          <img className="size-8 dark:invert" src={logo} alt="" />
          <div>
            <h1 className="text-lg font-semibold">Sign in to Grida</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Your account connects this app to Grida.
            </p>
          </div>
          {phase === "waiting" ? (
            <div className="flex flex-col items-center gap-3">
              <p role="status" className="text-sm text-muted-foreground">
                Finish signing in from your browser. This window will continue
                automatically.
              </p>
              <Button variant="ghost" size="sm" onClick={() => void signIn()}>
                Try again
              </Button>
            </div>
          ) : (
            <Button
              className="w-full"
              disabled={!start || phase === "starting"}
              onClick={() => void signIn()}
            >
              Sign in with browser
            </Button>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
      </main>
    </DesktopPage>
  );
}

function App({
  bridge,
  videoHost,
  videoProjects,
}: {
  bridge: DesktopBridge | undefined;
  videoHost?: VideoHostBridge;
  videoProjects?: VideoProjectsBridge;
}) {
  const pathname = usePathname();
  const params = useSearchParams();
  if (bridge) {
    switch (pathname) {
      case "/desktop/auth/sign-in":
        return <SignIn start={bridge.account?.start_sign_in} />;
      case "/desktop":
      case "/desktop/welcome":
        return <Workbench route={pathname} videoProjects={videoProjects} />;
      case "/desktop/onboarding":
      case "/desktop/file":
      case "/desktop/settings":
      case "/desktop/tools":
        return <Workbench route={pathname} />;
      case "/desktop/workspace":
        if (params.get(VIDEO_WORKSPACE_PARAM) === "1") {
          return <Workbench route={pathname} videoHost={videoHost} />;
        }
        if (params.get(NATIVE_CHAT_WINDOW_PARAM) === "1") {
          return (
            <NativeChatWindowRoute key={params.get("launch")} params={params} />
          );
        }
        return (
          <DockedWorkspaceRoute
            workspaceId={params.get("id")}
            initialActiveRelPath={params.get("path") ?? undefined}
          />
        );
    }
  }

  return (
    <DesktopPage>
      <main className="p-6" role="alert">
        This screen couldn’t be opened.
      </main>
    </DesktopPage>
  );
}

export function renderDesktop(
  chatHost: ContextType<typeof WorkspaceChatHost> = null,
  Shell: ComponentType<PropsWithChildren> = Fragment
) {
  const root = document.getElementById("root");
  if (!root) throw new Error("Desktop renderer root is missing");
  const desktop = window as Window & {
    grida?: DesktopBridge;
    gridaVideoHost?: VideoHostBridge;
    gridaVideoProjects?: VideoProjectsBridge;
  };
  createRoot(root).render(
    <ThemeProvider disableTransitionOnChange={false}>
      <WorkspaceChatHost value={chatHost}>
        <TooltipProvider>
          <Suspense
            fallback={
              isVideoWorkspaceUrl(new URL(location.href)) ? (
                <VideoWorkspaceLoading
                  showChat={desktop.gridaVideoHost?.chatAvailable}
                />
              ) : (
                <DesktopPage>
                  <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                    Loading…
                  </div>
                </DesktopPage>
              )
            }
          >
            <Shell>
              <App
                bridge={desktop.grida}
                videoHost={desktop.gridaVideoHost}
                videoProjects={desktop.gridaVideoProjects}
              />
            </Shell>
          </Suspense>
          <Toaster />
        </TooltipProvider>
      </WorkspaceChatHost>
    </ThemeProvider>
  );
}
