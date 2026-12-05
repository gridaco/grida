import type { ComponentProps } from "react";
import { WorkspaceWorkbench } from "@/scaffolds/desktop/workbench/workspace-workbench";
import { DesktopReplyImages } from "./reply-images";

export default function DockedWorkspace(
  props: ComponentProps<typeof WorkspaceWorkbench>
) {
  return (
    <DesktopReplyImages>
      <WorkspaceWorkbench {...props} />
    </DesktopReplyImages>
  );
}
