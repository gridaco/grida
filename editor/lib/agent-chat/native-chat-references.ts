// GRIDA-SEC-004 — Main verifies each lookup and rechecks the target on open.
import type {
  DesktopBridge,
  DesktopNativeChat,
  NativeChatReference,
  NativeChatReferenceMetadata,
} from "@grida/desktop-bridge";

type Bridge = Pick<
  DesktopNativeChat,
  "resolveChatReference" | "openChatReference"
>;

type Metadata = Pick<NativeChatReferenceMetadata, "title" | "status">;
export type ObserveChatCatalog = NonNullable<
  DesktopBridge["chatCatalog"]
>["observe"];
type Observation = {
  refresh: Set<() => void>;
  stop?: () => void;
};

/**
 * The host owns lookup and navigation. Share only pending metadata requests,
 * never a previous right to open. A long transcript or 32-row list can present
 * many links together, so leave capacity for clicks and other panes.
 */
export class NativeChatReferences {
  private pending = new Map<string, Promise<Metadata | null>>();
  private waiting: (() => void)[] = [];
  private active = 0;
  private observation?: Observation;

  constructor(private readonly bridge: Bridge) {}

  resolve(ref: NativeChatReference) {
    if (!this.bridge.resolveChatReference || !this.bridge.openChatReference)
      return Promise.resolve(null);
    const key = JSON.stringify([ref.workspace, ref.owner, ref.session]);
    const existing = this.pending.get(key);
    if (existing) return existing;
    const lookup = this.lookup(ref).finally(() => this.pending.delete(key));
    this.pending.set(key, lookup);
    return lookup;
  }

  /** Visible cards share an invalidation subscription and read their exact targets. */
  observe(
    ref: NativeChatReference,
    observeCatalog: ObserveChatCatalog,
    publish: (target: Metadata | null) => void
  ): () => void {
    const observation = this.observation ?? this.observeCatalog(observeCatalog);
    let listening = true;
    let reading = false;
    let refreshPending = false;
    const refresh = async () => {
      if (reading) {
        refreshPending = true;
        return;
      }
      reading = true;
      do {
        refreshPending = false;
        const target = await this.resolve(ref);
        if (listening && !refreshPending) publish(target);
      } while (listening && refreshPending);
      reading = false;
    };
    observation.refresh.add(refresh);
    void refresh();
    return () => {
      listening = false;
      observation.refresh.delete(refresh);
      if (observation.refresh.size === 0 && this.observation === observation) {
        this.observation = undefined;
        observation.stop?.();
      }
    };
  }

  private observeCatalog(observe: ObserveChatCatalog): Observation {
    const observation: Observation = { refresh: new Set() };
    this.observation = observation;
    if (observe) {
      const refresh = () => observation.refresh.forEach((read) => read());
      void observe({}, refresh)
        .then((stop) => {
          if (!stop) return;
          if (this.observation !== observation) stop();
          else {
            observation.stop = stop;
            // Close the window between the first read and the observer going live.
            refresh();
          }
        })
        .catch(() => {});
    }
    return observation;
  }

  private async lookup(ref: NativeChatReference) {
    if (this.active >= 4)
      await new Promise<void>((ready) => this.waiting.push(ready));
    else this.active++;
    try {
      const target = await this.bridge.resolveChatReference?.(ref);
      if (target?.sessionId !== ref.session) return null;
      const { title, status } = target;
      return { title, ...(status !== undefined && { status }) };
    } catch {
      return null;
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  async open(ref: NativeChatReference): Promise<boolean> {
    try {
      return (await this.bridge.openChatReference?.(ref)) === true;
    } catch {
      return false;
    }
  }
}
