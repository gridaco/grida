// GRIDA-SEC-004 — Main verifies each lookup and rechecks the target on open.
import type {
  DesktopNativeChat,
  NativeChatReference,
} from "@grida/desktop-bridge";

type Bridge = Pick<
  DesktopNativeChat,
  "resolveChatReference" | "openChatReference"
>;

/**
 * The host owns lookup and navigation. Share only pending metadata requests,
 * never a previous right to open. A long transcript or 32-row list can present
 * many links together, so leave capacity for clicks and other panes.
 */
export class NativeChatReferences {
  private pending = new Map<string, Promise<{ title: string | null } | null>>();
  private waiting: (() => void)[] = [];
  private active = 0;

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

  private async lookup(ref: NativeChatReference) {
    if (this.active >= 4)
      await new Promise<void>((ready) => this.waiting.push(ready));
    else this.active++;
    try {
      const target = await this.bridge.resolveChatReference?.(ref);
      return target?.sessionId === ref.session ? { title: target.title } : null;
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
