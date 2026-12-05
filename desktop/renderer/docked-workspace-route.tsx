import { useDeferredModule } from "@/scaffolds/desktop/shared/use-deferred-module";
import {
  WorkspaceGate,
  WorkspaceLoading,
} from "@/scaffolds/desktop/workbench/workspace-gate";

const loadWorkbench = () => import("./docked-workspace");

export function DockedWorkspaceRoute({
  workspaceId,
  initialActiveRelPath,
}: {
  workspaceId: string | null;
  initialActiveRelPath?: string;
}) {
  const workbench = useDeferredModule(
    loadWorkbench,
    "Couldn’t load the workbench."
  );

  return (
    <div className="h-svh overflow-hidden bg-background">
      <WorkspaceGate key={workspaceId} workspaceId={workspaceId} reuseOpening>
        {(workspace) => {
          if (!workbench) return <WorkspaceLoading />;
          if (workbench === "error")
            return (
              <p role="alert" className="p-6 text-sm text-muted-foreground">
                Couldn’t load the workbench.
              </p>
            );
          const DockedWorkspace = workbench.default;
          return (
            <DockedWorkspace
              workspace={workspace}
              initialActiveRelPath={initialActiveRelPath}
            />
          );
        }}
      </WorkspaceGate>
    </div>
  );
}
