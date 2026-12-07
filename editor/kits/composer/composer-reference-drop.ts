import type { WorkspaceMention } from "./workspace-mention";

export type ComposerReferenceReceiver = {
  accepts(): boolean;
  receive(references: readonly WorkspaceMention.Reference[]): boolean;
};

type Target = ComposerReferenceReceiver & { hover(active: boolean): void };

/** Routes same-window pointer drags carrying workspace references. */
export class ComposerReferenceDrop {
  private static readonly receivers = new WeakMap<Element, Target>();
  private target?: Element;

  static bind(surface: Element, receiver: Target): () => void {
    this.receivers.set(surface, receiver);
    return () => {
      if (this.receivers.get(surface) !== receiver) return;
      this.receivers.delete(surface);
      receiver.hover(false);
    };
  }

  update(hit: Element | null): boolean {
    let target: Element | undefined;
    if (hit && !hit.closest("[inert]")) {
      for (let node: Element | null = hit; node; node = node.parentElement) {
        const receiver = ComposerReferenceDrop.receivers.get(node);
        if (!receiver) continue;
        if (receiver.accepts()) target = node;
        break;
      }
    }
    if (target !== this.target) {
      this.clear();
      this.target = target;
    }
    if (target) ComposerReferenceDrop.receivers.get(target)?.hover(true);
    return target !== undefined;
  }

  drop(references: readonly WorkspaceMention.Reference[]): boolean {
    const receiver =
      this.target && ComposerReferenceDrop.receivers.get(this.target);
    this.clear();
    return (
      !!references.length &&
      !!receiver?.accepts() &&
      receiver.receive(references)
    );
  }

  clear(): void {
    if (this.target)
      ComposerReferenceDrop.receivers.get(this.target)?.hover(false);
    this.target = undefined;
  }
}
