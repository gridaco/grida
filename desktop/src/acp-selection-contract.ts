import type { NativeEditorSelection } from "@grida/desktop-bridge";

export type AcpWorkbenchRequest =
  | { type: "activate" | "prepare" | "forget"; id: string }
  | { type: "cancel" }
  | { type: "open"; id: string; path: string; expiresAtMs: number };

export type AcpSelectionBridge = {
  workbench(
    handle: (request: AcpWorkbenchRequest) => Promise<boolean>
  ): () => void;
  publish(label?: string): void;
  listen(
    handle: (
      command: "capture" | "clear" | "invoke",
      request?: NativeEditorSelection.Request
    ) =>
      | NativeEditorSelection.Capture
      | NativeEditorSelection.Result
      | undefined
  ): () => void;
};
