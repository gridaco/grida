type Target =
  | Readonly<{ kind: "draft" }>
  | Readonly<{ kind: "chat"; sessionId: string }>
  | Readonly<{ kind: "fresh" }>;

type Handoff = Readonly<{
  phase: "moving" | "ready" | "returned";
  target: Target;
}>;

/** A draft's ownership across windows, independent of what either window shows. */
export class NativeChatDraftHandoff {
  readonly key: string;
  private readonly recordKey: string;
  private record?: Handoff;
  private opening?: Promise<void>;
  private moving?: Promise<void>;

  constructor(
    readonly id: string,
    private readonly workspace: string,
    private readonly storage: NativeChatDraftHandoff.Storage,
    private readonly move: (from: string, to: string) => Promise<void>
  ) {
    this.key = `${workspace}:draft/${id}`;
    this.recordKey = `grida.nativeChat.draftHandoff:${this.key}`;
    const stored = storage.getItem(this.recordKey);
    if (stored) this.record = JSON.parse(stored) as Handoff;
  }

  get target(): Target {
    return this.record?.target ?? { kind: "draft" };
  }

  get exists(): boolean {
    return this.record !== undefined;
  }

  start(): void {
    if (!this.record) this.write({ phase: "ready", target: { kind: "draft" } });
  }

  get sessionId(): string | undefined {
    const target = this.target;
    return target.kind === "chat" ? target.sessionId : undefined;
  }

  sessionKey(sessionId: string): string {
    return `${this.workspace}:${sessionId}`;
  }

  get busy(): boolean {
    return (
      !!this.moving ||
      (!!this.opening &&
        (this.target.kind === "draft" || this.record?.phase === "moving"))
    );
  }

  trackOpening(opening: Promise<void>): Promise<void> {
    const tracked = opening.finally(() => {
      if (this.opening === tracked) this.opening = undefined;
    });
    this.opening = tracked;
    return tracked;
  }

  beginPromotion(sessionId: string): void {
    if (this.sessionId === sessionId) return;
    if (this.target.kind !== "draft")
      throw new Error("This draft already has a return destination.");
    this.write({ phase: "moving", target: { kind: "chat", sessionId } });
  }

  /** Resolve the right composer before loading any of its draft state. */
  async prepareSession(sessionId: string): Promise<void> {
    if (this.target.kind === "draft" && this.opening)
      await this.opening.catch(() => {});
    if (this.sessionId === sessionId) await this.finishPromotion();
  }

  blocksComposer(key: string, requested: string | null): boolean {
    if (this.target.kind === "draft" && requested !== null && this.opening)
      return true;
    const session = this.sessionId;
    return (
      !!session &&
      this.record?.phase === "moving" &&
      (key === this.key || key === this.sessionKey(session))
    );
  }

  finishPromotion(): Promise<void> {
    const record = this.record;
    if (record?.phase !== "moving" || record.target.kind !== "chat")
      return Promise.resolve();
    return (this.moving ??= this.move(
      this.key,
      this.sessionKey(record.target.sessionId)
    )
      .then(() => {
        if (this.record === record) this.write({ ...record, phase: "ready" });
      })
      .finally(() => {
        this.moving = undefined;
      }));
  }

  forgetSession(sessionId: string): void {
    if (this.sessionId === sessionId)
      this.write({ phase: "ready", target: { kind: "fresh" } });
  }

  commitReturn(): void {
    this.write({ phase: "returned", target: this.target });
  }

  consume(): void {
    if (this.storage.removeItem) this.storage.removeItem(this.recordKey);
    else this.storage.setItem(this.recordKey, "");
    this.record = undefined;
  }

  private write(record: Handoff): void {
    this.storage.setItem(this.recordKey, JSON.stringify(record));
    this.record = record;
  }
}

export namespace NativeChatDraftHandoff {
  export type Storage = Pick<globalThis.Storage, "getItem" | "setItem"> &
    Partial<Pick<globalThis.Storage, "removeItem">>;
}
