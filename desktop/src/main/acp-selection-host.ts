import { randomUUID } from "node:crypto";
import type { WebContents, WebFrameMain } from "electron";
import type { AcpWorkbenchRequest } from "../acp-selection-contract";
import {
  NativeEditorSelection,
  NativeEditorSurfaces,
} from "@grida/desktop-bridge";
import type { DesktopSelectedSvgSelection } from "./desktop-selected-svg-selection";

type Pending = {
  frame: WebFrameMain;
  workbench: boolean;
  finish(value?: unknown): void;
};

// (see test/desktop-agent-chat-selection-pop-out.md)
/** Only the project frame can capture or apply an editor operation. The chat
 * window sees a presentation label and has no editor request or reply channel. */
export class AcpSelectionHost {
  private readonly pending = new Map<string, Pending>();
  private generation = 0;
  private target?: () => string;
  private project?: WebFrameMain;
  private mounted = Promise.withResolvers<boolean>();
  private opening?: Promise<boolean>;

  /** The window that owns the editor also owns all of its tab groups.
   * Only the current chat's opaque ID is needed to restore a group. */
  readonly workbench = {
    bind: (target: () => string) => {
      this.target = target;
    },
    ready: async (id: string): Promise<boolean> => {
      if (this.target?.() !== id || this.contents.isDestroyed()) return false;
      const frame = this.contents.mainFrame;
      if (!this.project) {
        // The chat preload can receive requests as soon as the document is
        // admitted, before React has mounted the project and restored its tabs.
        const mounted = this.mounted;
        const timer = setTimeout(() => mounted.resolve(false), 15000);
        try {
          if (!(await mounted.promise) || mounted !== this.mounted)
            return false;
        } finally {
          clearTimeout(timer);
        }
      }
      if (frame !== this.project || !this.live(frame)) return false;
      const opening = this.opening;
      return (
        !!opening &&
        (await opening) &&
        opening === this.opening &&
        this.live(frame) &&
        this.target() === id
      );
    },
    prepare: async (from: string, id: string): Promise<boolean> =>
      (await this.workbench.ready(from)) &&
      this.sendWorkbench({ type: "prepare", id }, 60000),
    cancel: () => this.sendWorkbench({ type: "cancel" }),
    activate: (id: string) => {
      this.resetSelection();
      this.opening = this.sendWorkbench({ type: "activate", id }, 30000);
      return this.opening;
    },
    forget: (id: string) => this.sendWorkbench({ type: "forget", id }),
    open: async (id: string, path: string): Promise<boolean> => {
      if (
        !NativeEditorSurfaces.isPath(path) ||
        !(await this.workbench.ready(id))
      )
        return false;
      const timeout = 10000;
      return this.sendWorkbench(
        {
          type: "open",
          id,
          path,
          expiresAtMs: Date.now() + timeout,
        },
        timeout
      );
    },
  };

  private async sendWorkbench(
    value: AcpWorkbenchRequest,
    timeout = 2500
  ): Promise<boolean> {
    const frame = this.project;
    if (!frame || !this.live(frame)) return false;
    const result = await this.request(
      frame,
      "workbench",
      value,
      new AbortController().signal,
      timeout
    );
    return result === true && frame === this.project && this.live(frame);
  }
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
    else this.resetSelection();
    this.changed();
  }

  reply(frame: WebFrameMain, id: unknown, value: unknown) {
    if (typeof id !== "string") return;
    if (id === "workbench-ready") {
      const mounted = this.mounted;
      const restore = () => {
        if (!this.target || mounted !== this.mounted || !this.live(frame))
          return;
        this.project = frame;
        void this.workbench.activate(this.target());
        this.mounted.resolve(true);
      };
      if (
        !this.contents.isDestroyed() &&
        this.contents.mainFrame === frame &&
        this.contents.isLoadingMainFrame()
      )
        this.contents.once("did-finish-load", restore);
      else restore();
      return;
    }
    const request = this.pending.get(id);
    if (request?.frame === frame && this.live(frame)) request.finish(value);
  }

  private request(
    frame: WebFrameMain,
    command: "capture" | "invoke" | "workbench",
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
      this.pending.set(id, {
        frame,
        finish,
        workbench: command === "workbench",
      });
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
    this.resetSelection();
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

  private resetSelection() {
    this.generation++;
    this.published = undefined;
    for (const request of this.pending.values())
      if (!request.workbench) request.finish();
  }

  reset() {
    this.mounted.resolve(false);
    // Navigation can start after a workspace is admitted but before its first
    // project document mounts. A new document gets its own readiness signal.
    this.mounted = Promise.withResolvers<boolean>();
    this.project = undefined;
    this.opening = undefined;
    this.resetSelection();
    for (const request of this.pending.values()) request.finish();
  }
}
