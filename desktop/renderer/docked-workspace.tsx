import type { ComponentProps } from "react";
import { WorkspaceWorkbench } from "@/scaffolds/desktop/workbench/workspace-workbench";
import { DesktopReplyMedia } from "./reply-media";

export default function DockedWorkspace(
  props: ComponentProps<typeof WorkspaceWorkbench>
) {
  return (
    <DesktopReplyMedia>
      <WorkspaceWorkbench {...props} />
    </DesktopReplyMedia>
  );
}
