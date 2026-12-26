import type { NativeEditorSelection } from "@grida/desktop-bridge";

export type AcpSelectionBridge = {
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
