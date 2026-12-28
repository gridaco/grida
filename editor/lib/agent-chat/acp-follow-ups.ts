import {
  ACP_QUEUE_LIMIT,
  type AcpQueue as ViewQueue,
  type AcpMessage,
  type AcpSettings,
  type AcpQueueChange,
} from "./acp-contract";

/** Immutable follow-up operations shared by the workspace owner and the
 * interactive gallery. The host alone decides when a prompt can run.
 */
export namespace AcpFollowUps {
  const encoder = new TextEncoder();
  export type Capture = {
    projectId: string;
    messageContext: NonNullable<AcpMessage["messageContext"]>;
    frameDigest?: string;
  };
  type Row = ViewQueue["items"][number] & {
    settings?: AcpSettings.Selection;
    capture?: Capture;
  };
  /** Only the session owner retains dispatch settings and editor evidence. */
  export type AcpQueue = Omit<ViewQueue, "items"> & { items: Row[] };

  function validText(text: string) {
    return (
      typeof text === "string" &&
      text.length <= 65536 &&
      encoder.encode(text).byteLength <= 65536
    );
  }
  export function command(text: string) {
    return (
      /^\/(fork|plan)(?:\s|$)/i.test(text.trimStart()) ||
      /\s\/plan$/i.test(text.trimEnd())
    );
  }
  function runnable(text: string, capture?: Capture) {
    if (capture) return validText(text);
    return validText(text) && !!text.trim() && !command(text);
  }
  function id(value: string) {
    return typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value);
  }

  export function valid(queue: AcpQueue) {
    if (
      !queue ||
      !id(queue.revision) ||
      typeof queue.held !== "boolean" ||
      !Array.isArray(queue.items) ||
      !queue.items.length ||
      queue.items.length > ACP_QUEUE_LIMIT
    )
      return false;
    const seen = new Set<string>();
    for (const item of queue.items) {
      if (
        !item ||
        !id(item.id) ||
        seen.has(item.id) ||
        !runnable(item.text, item.capture)
      )
        return false;
      seen.add(item.id);
    }
    return (
      (queue.editing === undefined ||
        (!!queue.editing &&
          seen.has(queue.editing.id) &&
          (queue.editing.checkoutId === undefined ||
            id(queue.editing.checkoutId)) &&
          validText(queue.editing.text))) &&
      (queue.steeringId === undefined ||
        (!queue.editing && seen.has(queue.steeringId)))
    );
  }

  export function append(
    queue: AcpQueue | undefined,
    text: string,
    settings?: AcpSettings.Selection,
    captured?: { id: string; capture: Capture }
  ): AcpQueue {
    if (
      !runnable(text, captured?.capture) ||
      (!captured && queue?.editing) ||
      (queue?.items.length ?? 0) >= ACP_QUEUE_LIMIT
    )
      throw new Error("Cannot queue this message");
    return {
      ...queue,
      revision: crypto.randomUUID(),
      held: queue?.held ?? false,
      items: [
        ...(queue?.items ?? []),
        {
          ...(captured ?? { id: crypto.randomUUID() }),
          text,
          ...(settings && { settings }),
        },
      ],
    };
  }

  export function take(queue: AcpQueue, id: string): AcpQueue | undefined {
    const items = queue.items.filter((item) => item.id !== id);
    return items.length
      ? {
          ...queue,
          items,
          steeringId: undefined,
          revision: crypto.randomUUID(),
        }
      : undefined;
  }

  export function next(queue?: AcpQueue): Row | undefined {
    if (!queue || queue.held || queue.steeringId) return;
    return queue.items.find((item) => item.id !== queue.editing?.id);
  }

  /** A checked-out row has its own lifetime. Advancing a neighbor changes
   * the list revision but only a fresh checkout can replace this token. */
  export function matchesEdit(
    queue: ViewQueue | undefined,
    revision: string,
    change: AcpQueueChange
  ) {
    if (
      change.type !== "apply" &&
      change.type !== "write" &&
      change.type !== "cancel"
    )
      return false;
    const edit = queue?.editing;
    return (
      !!edit &&
      edit.id === change.id &&
      (change.checkoutId === undefined
        ? queue?.revision === revision
        : edit.checkoutId === change.checkoutId)
    );
  }

  export function change(
    queue: AcpQueue,
    change: AcpQueueChange
  ): AcpQueue | undefined {
    if (!change || queue.steeringId) throw new Error("Queue busy");
    const revision = crypto.randomUUID();
    if (change.type === "resume") {
      if (!queue.held) throw new Error("Queue is already running");
      return { ...queue, revision, held: false };
    }
    const items = queue.items.slice();
    const index = items.findIndex((item) => item.id === change.id);
    const item = items[index];
    if (!item) throw new Error("Missing queued message");
    const editing = queue.editing?.id === item.id;
    switch (change.type) {
      case "remove":
        if (!editing) return take(queue, item.id);
        break;
      case "move":
        if (
          !editing &&
          Number.isSafeInteger(change.position) &&
          change.position >= 0 &&
          change.position < items.length
        ) {
          items.splice(index, 1);
          items.splice(change.position, 0, item);
          return { ...queue, items, revision };
        }
        break;
      case "edit":
        if (!queue.editing)
          return {
            ...queue,
            revision,
            editing: { id: item.id, text: item.text, checkoutId: revision },
          };
        break;
      case "cancel":
        if (editing) return { ...queue, revision, editing: undefined };
        break;
      case "write":
        if (editing && validText(change.text))
          return {
            ...queue,
            editing: { ...queue.editing!, text: change.text },
          };
        break;
      case "apply":
        if (editing && runnable(change.text, item.capture)) {
          items[index] = { ...item, text: change.text };
          return { ...queue, items, revision, editing: undefined };
        }
        break;
      case "steer":
        if (!queue.editing) return { ...queue, revision, steeringId: item.id };
        break;
    }
    throw new Error("Invalid queue change");
  }
}
