/** Keeps a chat controller mounted while its host or a dependent needs it. */
export class ChatControllerDemand {
  private readonly listeners = new Set<() => void>();
  private readonly leases = new Set<symbol>();

  constructor(private hostNeedsChat: boolean) {}

  readonly read = () => this.hostNeedsChat || this.leases.size > 0;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setHostDemand(needed: boolean): void {
    const wasNeeded = this.read();
    this.hostNeedsChat = needed;
    this.publish(wasNeeded);
  }

  readonly retain = (): (() => void) => {
    const wasNeeded = this.read();
    const lease = Symbol();
    this.leases.add(lease);
    this.publish(wasNeeded);
    return () => {
      const wasNeeded = this.read();
      this.leases.delete(lease);
      this.publish(wasNeeded);
    };
  };

  track(
    subscribe: (listener: () => void) => () => void,
    needsChat: () => boolean
  ): () => void {
    let release: (() => void) | undefined;
    const sync = () => {
      if (needsChat()) {
        release ??= this.retain();
      } else {
        release?.();
        release = undefined;
      }
    };
    const unsubscribe = subscribe(sync);
    sync();
    return () => {
      unsubscribe();
      release?.();
    };
  }

  private publish(wasNeeded: boolean): void {
    if (wasNeeded === this.read()) return;
    for (const listener of this.listeners) listener();
  }
}
