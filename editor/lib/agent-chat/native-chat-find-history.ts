import type { NativeChatTranscriptPage } from "@grida/desktop-bridge";

type Coverage = Readonly<{
  /** Only pages before the mounted transcript, in reading order. */
  pages: readonly NativeChatTranscriptPage[];
  status: "loading" | "more" | "complete" | "incomplete";
}>;

type Boundary = {
  scope: number;
  view?: number;
  jumpPages?: readonly NativeChatTranscriptPage[];
  before: string | null;
  waiting: boolean;
  incomplete: boolean;
};

/** One open Find bar. Reading older pages never changes what is on screen. */
export class NativeChatFindHistory {
  private readonly listeners = new Set<() => void>();
  private readonly byMessage = new Map<string, NativeChatTranscriptPage>();
  private readonly unsubscribe: () => void;
  private boundary: Boundary;
  private snapshot: Coverage = { pages: [], status: "loading" };
  private pending?: object;
  private failed = false;
  private disposed = false;

  constructor(
    private readonly source: {
      boundary(): Boundary;
      subscribe(listener: () => void): () => void;
      page(
        before: string,
        current: () => boolean
      ): Promise<NativeChatTranscriptPage | undefined>;
      prepend(pages: readonly NativeChatTranscriptPage[]): void;
    }
  ) {
    this.boundary = source.boundary();
    this.sync();
    this.unsubscribe = source.subscribe(() => {
      this.sync();
      this.emit();
    });
  }

  readonly read = () => this.snapshot;

  get jump() {
    const pages = this.boundary.jumpPages;
    if (!pages || !this.snapshot.pages.length) return;
    const prefix = new Set<string>();
    for (const page of pages)
      for (const message of page.messages) prefix.add(message.messageId);
    return { prefix, scanned: (id: string) => this.byMessage.has(id) };
  }

  /** Connection recovery and an unconfirmed seam belong to the chat. */
  get canRetry(): boolean {
    return (
      this.failed && this.snapshot.status === "incomplete" && !!this.cursor()
    );
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Read one page per request, including pages with no visible messages. */
  async next(): Promise<void> {
    const before = this.cursor();
    if (!before || this.disposed || this.pending || this.boundary.waiting)
      return;
    const token = {};
    this.pending = token;
    const current = () => this.pending === token && before === this.cursor();
    this.failed = false;
    this.sync();
    this.emit();
    try {
      const page = await this.source.page(before, current);
      if (!page || !current()) return;
      const { pages } = this.snapshot;
      if (
        page.older &&
        (page.older === this.boundary.before ||
          pages.some((candidate) => candidate.older === page.older))
      ) {
        this.failed = true;
        return;
      }
      // Scan newest to oldest. An overlap belongs to the more recent page,
      // both for counting and for choosing how far to jump.
      const messages = page.messages.filter(
        (m) => !this.byMessage.has(m.messageId)
      );
      const older =
        messages.length === page.messages.length ? page : { ...page, messages };
      for (const message of messages)
        this.byMessage.set(message.messageId, older);
      this.snapshot = { status: "loading", pages: [older, ...pages] };
    } catch (error) {
      if (!current()) return;
      this.failed = true;
      // A changed window invalidates the entire cursor chain, even if the
      // replacement transcript is still loading or its read fails.
      if (
        error instanceof Error &&
        error.message.includes("history_replay_window_changed")
      ) {
        this.byMessage.clear();
        this.snapshot = { pages: [], status: "incomplete" };
      }
    } finally {
      if (this.pending === token) {
        this.pending = undefined;
        this.sync();
        this.emit();
      }
    }
  }

  /** Mount only the selected page and the pages between it and the viewport. */
  reveal(
    messageId: string,
    beforePrepend?: (pages: readonly NativeChatTranscriptPage[]) => void
  ): boolean {
    if (this.disposed) return false;
    this.sync();
    const page = this.byMessage.get(messageId);
    if (!page) return false;
    const { pages } = this.snapshot;
    const prefix = pages.slice(pages.indexOf(page));
    beforePrepend?.(prefix);
    this.source.prepend(prefix);
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.listeners.clear();
    this.byMessage.clear();
    this.failed = false;
    this.pending = undefined;
    this.snapshot = { pages: [], status: "incomplete" };
  }

  private cursor(): string | null {
    const first = this.snapshot.pages[0];
    return first ? first.older : this.boundary.before;
  }

  private sync(): void {
    const next = this.source.boundary();
    const previous = this.boundary;
    const { pages } = this.snapshot;
    const sameView =
      next.scope === previous.scope && next.view === previous.view;
    if (!sameView || next.before !== previous.before) {
      // A normal scroll or reveal may have consumed some pages. If the
      // recent window advanced independently, its new cursor starts a scan.
      const consumed = sameView
        ? pages.findIndex((page) => page.older === next.before)
        : -1;
      if (consumed < 0) {
        this.pending = undefined;
        this.failed = false;
      }
      if (consumed <= 0) this.byMessage.clear();
      else {
        for (const page of pages.slice(consumed))
          for (const { messageId } of page.messages)
            if (this.byMessage.get(messageId) === page)
              this.byMessage.delete(messageId);
      }
      this.snapshot = {
        pages: consumed > 0 ? pages.slice(0, consumed) : [],
        status: "loading",
      };
    }
    this.boundary = next;
    const status =
      this.pending || next.waiting
        ? "loading"
        : this.failed
          ? "incomplete"
          : this.cursor()
            ? "more"
            : next.incomplete
              ? "incomplete"
              : "complete";
    if (this.snapshot.status !== status)
      this.snapshot = { pages: this.snapshot.pages, status };
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
