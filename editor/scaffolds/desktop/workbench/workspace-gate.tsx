"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { FolderXIcon } from "lucide-react";
import { getDesktopBridge, type Workspace } from "@/lib/desktop/bridge";
import { Button } from "@app/ui/components/button";
import { WorkspaceOpening } from "./workspace-workbench-url";

export function WorkspaceGate({
  workspaceId,
  reuseOpening = false,
  children,
}: {
  workspaceId: string | null;
  reuseOpening?: boolean;
  children: (workspace: Workspace) => ReactNode;
}) {
  const [opening] = useState(() =>
    reuseOpening ? WorkspaceOpening.peek(workspaceId) : undefined
  );
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "ready"; workspace: Workspace }
    | { kind: "not-found" }
    | { kind: "error"; message: string }
  >(() =>
    opening ? { kind: "ready", workspace: opening } : { kind: "loading" }
  );

  useEffect(() => {
    if (opening) {
      WorkspaceOpening.arrived(opening);
      return;
    }
    if (!workspaceId) {
      setState({ kind: "not-found" });
      return;
    }
    const workspaces = getDesktopBridge()?.workspaces;
    if (!workspaces) return;
    let active = true;
    const resolve = async () => {
      try {
        const workspace = await workspaces.current();
        if (!active) return;
        setState(
          workspace?.id === workspaceId
            ? { kind: "ready", workspace }
            : { kind: "not-found" }
        );
      } catch (err) {
        if (!active) return;
        setState({
          kind: "error",
          message:
            err instanceof Error ? err.message : "Couldn't load workspace.",
        });
      }
    };
    void resolve();
    return () => {
      active = false;
    };
  }, [attempt, opening, workspaceId]);

  if (state.kind === "loading") {
    return <WorkspaceLoading />;
  }
  if (state.kind === "not-found") {
    return <NotFoundScreen />;
  }
  if (state.kind === "error") {
    return (
      <ErrorScreen
        message={state.message}
        onRetry={() => {
          setState({ kind: "loading" });
          setAttempt((value) => value + 1);
        }}
      />
    );
  }
  return children(state.workspace);
}

export function WorkspaceLoading() {
  return (
    <div className="flex min-h-svh items-center justify-center text-xs text-muted-foreground">
      Loading workspace…
    </div>
  );
}

function NotFoundScreen() {
  return (
    <div className="mx-auto flex min-h-svh max-w-md flex-col items-center justify-center gap-4 px-6 text-center">
      <FolderXIcon className="size-10 text-muted-foreground" />
      <div>
        <h1 className="text-base font-semibold">Workspace not found</h1>
        <p className="mt-1 text-xs text-muted-foreground">
          That workspace id isn't in the registry. It may have been forgotten,
          or you came here from a stale link.
        </p>
      </div>
      <Link href="/desktop/welcome" className="inline-block">
        <Button size="sm">Back to welcome</Button>
      </Link>
    </div>
  );
}

function ErrorScreen({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div className="mx-auto flex min-h-svh max-w-md flex-col items-center justify-center gap-4 px-6 text-center">
      <h1 className="text-base font-semibold text-destructive">
        Couldn't open workspace
      </h1>
      <p className="text-xs text-muted-foreground">{message}</p>
      <Button size="sm" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
