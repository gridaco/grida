import { randomUUID } from "node:crypto";
import type { WebContents, WebFrameMain } from "electron";
import { NativeEditorSelection } from "@grida/desktop-bridge";
import type { DesktopSelectedSvgSelection } from "./desktop-selected-svg-selection";

type Pending = {
  frame: WebFrameMain;
  finish(value?: unknown): void;
};

// (see test/desktop-agent-chat-selection-pop-out.md)
/** Only the project frame can capture or apply an editor operation. The chat
 * window sees a presentation label and has no editor request or reply channel. */
export class AcpSelectionHost {
  private readonly pending = new Map<string, Pending>();
  private generation = 0;
  private published?: { frame: WebFrameMain; label: string };

  constructor(
    private readonly contents: WebContents,
    private readonly href: string,
    private readonly current: () => boolean,
    private readonly changed: () => void
  ) {}

  private live(frame: WebFrameMain) {
    return (
      this.current() &&
      !this.contents.isDestroyed() &&
      !this.contents.isLoadingMainFrame() &&
      this.contents.mainFrame === frame &&
      !frame.detached &&
      frame.url === this.href
    );
  }

  get label() {
    return this.published && this.live(this.published.frame)
      ? this.published.label
      : undefined;
  }

  publish(frame: WebFrameMain, label: unknown) {
    if (!this.live(frame)) return;
    const bounded =
      typeof label === "string"
        ? label.slice(0, NativeEditorSelection.MAX_LABEL_LENGTH)
        : "";
    if (bounded.trim() && NativeEditorSelection.isLabel(bounded))
      this.published = { frame, label: bounded };
    else this.reset();
    this.changed();
  }

  reply(frame: WebFrameMain, id: unknown, value: unknown) {
    if (typeof id !== "string") return;
    const request = this.pending.get(id);
    if (request?.frame === frame && this.live(frame)) request.finish(value);
  }

  private request(
    frame: WebFrameMain,
    command: "capture" | "invoke",
    payload: unknown,
    signal: AbortSignal,
    timeout = 2500
  ): Promise<unknown> {
    if (signal.aborted || !this.live(frame) || this.pending.size >= 8)
      return Promise.resolve(undefined);
    const id = randomUUID();
    return new Promise((resolve) => {
      const finish = (value?: unknown) => {
        this.pending.delete(id);
        signal.removeEventListener("abort", cancel);
        clearTimeout(timer);
        resolve(value);
      };
      const cancel = () => finish();
      const timer = setTimeout(cancel, timeout);
      this.pending.set(id, { frame, finish });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        frame.send("acp:editor", id, command, payload);
      } catch {
        cancel();
      }
    });
  }

  clear() {
    const frame = this.published?.frame;
    this.reset();
    if (!frame) return;
    if (this.live(frame)) {
      try {
        frame.send("acp:editor", randomUUID(), "clear");
      } catch {
        // The frame closed during dispatch. Local authority is already revoked.
      }
    }
    this.changed();
  }

  async capture(signal: AbortSignal) {
    const published = this.published;
    if (!published || !this.live(published.frame)) return;
    const { frame, label } = published;
    const generation = this.generation;
    const capture = NativeEditorSelection.capture(
      await this.request(frame, "capture", null, signal)
    );
    if (
      !capture ||
      this.published !== published ||
      !this.live(frame) ||
      signal.aborted
    )
      return;
    const { targetId, subject } = capture;
    const deliver: DesktopSelectedSvgSelection.Delivery = async (
      request,
      cancel
    ) => {
      if (
        this.published !== published ||
        !this.live(frame) ||
        signal.aborted ||
        cancel.aborted ||
        request.targetId !== targetId ||
        (request.path !== undefined && request.path !== subject.path) ||
        (request.subject !== undefined &&
          !NativeEditorSelection.sameSubject(request.subject, subject))
      )
        return { kind: "stale" };
      const now = Date.now();
      if (
        !Number.isSafeInteger(request.expiresAtMs) ||
        request.expiresAtMs <= now
      )
        return { kind: "unavailable" };
      const expiresAtMs = Math.min(request.expiresAtMs, now + 2000);
      const reply = await this.request(
        frame,
        "invoke",
        {
          targetId,
          subject,
          operation: request.operation,
          expiresAtMs,
        },
        AbortSignal.any([signal, cancel]),
        expiresAtMs - now
      );
      if (
        generation !== this.generation ||
        !this.live(frame) ||
        signal.aborted ||
        cancel.aborted
      )
        return { kind: "stale" };
      if (Date.now() >= expiresAtMs) return { kind: "unavailable" };
      const result = NativeEditorSelection.result(reply);
      if (!result) return { kind: "unavailable" };
      // A successful text edit can update the displayed label before its
      // receipt arrives. A changed selection can never serve a pending read.
      const edited =
        (request.operation.kind === "set-opacity" ||
          request.operation.kind === "replace-text") &&
        (result.kind === "applied" || result.kind === "unchanged");
      if (
        (!edited && this.published !== published) ||
        ("path" in result && result.path !== subject.path) ||
        ("revision" in result && result.revision !== targetId)
      )
        return { kind: "stale" };
      if (result.kind === "inspection") {
        const observed: NativeEditorSelection.Subject =
          result.mode === "document"
            ? {
                kind: "document",
                path: result.path,
                placement: result.targets[0].placement,
              }
            : { kind: "svg", path: result.path };
        if (!NativeEditorSelection.sameSubject(observed, subject))
          return { kind: "stale" };
      }
      return result;
    };
    return { ...capture, label, deliver };
  }

  reset() {
    this.generation++;
    this.published = undefined;
    for (const request of this.pending.values()) request.finish();
  }
}
