/** Shared by the editor surfaces while a contextual interaction owns input. */
export class SkimHold {
  private count = 0;
  private readonly listeners = new Set<() => void>();

  get held() {
    return this.count !== 0;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  acquire(): () => void {
    if (++this.count === 1) this.notify();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (--this.count === 0) this.notify();
    };
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }
}
