// GRIDA-SEC-004 — delivery attribution and pending actions carry no authority.
import type { NativeChatEffort, NativeChatSpeed } from "./native-chat";

/** An exact conversation identity. Main checks current access on every use. */
export type NativeChatReference = Readonly<{
  workspace: string;
  owner: string;
  session: string;
}>;

/** Host-captured sender and delivery identity, independent of message text. */
export type NativeChatDelivery = NativeChatReference &
  Readonly<{
    delivery: string;
    label: string | null;
    temporary: boolean;
  }>;

type DeliveryDetails = Readonly<{
  cwd: string;
  message: string;
  model?: string;
  reasoningEffort?: Exclude<NativeChatEffort, "standard">;
}>;

/** The complete proposed action to show before a person decides once. */
export type NativeChatDeliveryAction = DeliveryDetails &
  (
    | Readonly<{
        tool: "create_thread";
        title?: string;
        speed?: NativeChatSpeed;
        threadId?: never;
        ownerId?: never;
      }>
    | Readonly<{
        tool: "send_message_to_thread";
        threadId: string;
        ownerId?: string;
        title?: never;
        speed?: never;
      }>
  );

/** Check only the reference shape. Membership and visibility stay with Main. */
export function parseNativeChatReference(
  value: unknown
): NativeChatReference | null {
  const row = fields(value, ["workspace", "owner", "session"]);
  return row && reference(row);
}

function reference({
  workspace,
  owner,
  session,
}: Record<string, unknown>): NativeChatReference | null {
  if (!description(workspace, 4096) || !identity(owner) || !identity(session))
    return null;
  return { workspace, owner, session };
}

/** Decode a present origin. A malformed origin invalidates the message projection. */
export function parseNativeChatDelivery(
  value: unknown
): NativeChatDelivery | null {
  const row = fields(value, [
    "owner",
    "workspace",
    "session",
    "delivery",
    "label",
    "temporary",
  ]);
  if (!row) return null;
  const source = reference(row);
  const { delivery, label, temporary } = row;
  if (
    !source ||
    !identity(delivery) ||
    (label !== null && !description(label, 256)) ||
    typeof temporary !== "boolean"
  )
    return null;
  return { ...source, delivery, label, temporary };
}

/** Validate the exact display action separately from its private approval handle. */
export function parseNativeChatDeliveryAction(
  value: unknown
): NativeChatDeliveryAction | null {
  const row = fields(value, [
    "tool",
    "cwd",
    "message",
    "model",
    "reasoningEffort",
    "title",
    "speed",
    "threadId",
    "ownerId",
  ]);
  if (!row) return null;
  const {
    tool,
    cwd,
    message,
    model,
    reasoningEffort,
    title,
    speed,
    threadId,
    ownerId,
  } = row;
  if (
    !description(cwd, 4096) ||
    !text(message, 32 * 1024) ||
    (model !== undefined && !identity(model)) ||
    (reasoningEffort !== undefined &&
      reasoningEffort !== "low" &&
      reasoningEffort !== "medium" &&
      reasoningEffort !== "high" &&
      reasoningEffort !== "xhigh" &&
      reasoningEffort !== "ultra")
  )
    return null;
  const common: DeliveryDetails = {
    cwd,
    message,
    ...(model !== undefined && { model }),
    ...(reasoningEffort !== undefined && { reasoningEffort }),
  };
  if (tool === "create_thread") {
    if (
      threadId !== undefined ||
      ownerId !== undefined ||
      (title !== undefined && !description(title, 256)) ||
      (speed !== undefined &&
        speed !== "standard" &&
        speed !== "fast" &&
        speed !== "ultrafast")
    )
      return null;
    return {
      tool,
      ...common,
      ...(title !== undefined && { title }),
      ...(speed !== undefined && { speed }),
    };
  }
  if (
    tool === "send_message_to_thread" &&
    identity(threadId) &&
    (ownerId === undefined || identity(ownerId)) &&
    title === undefined &&
    speed === undefined
  ) {
    return {
      tool,
      ...common,
      threadId,
      ...(ownerId !== undefined && { ownerId }),
    };
  }
  return null;
}

const utf8 = new TextEncoder();

function identity(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:/@-]{1,256}$/.test(value);
}

function text(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxBytes &&
    /\P{White_Space}/u.test(value) &&
    !/\p{Surrogate}/u.test(value) &&
    utf8.encode(value).length <= maxBytes
  );
}

function description(value: unknown, maxBytes: number): value is string {
  return text(value, maxBytes) && !/\p{Control}/u.test(value);
}

/** Project only declared, own JSON fields. Reject additional scope instead of hiding it. */
function fields(
  value: unknown,
  keys: readonly string[]
): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const row: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) return null;
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property || !("value" in property) || property.value === undefined)
      return null;
    row[key] = property.value;
  }
  return row;
}
