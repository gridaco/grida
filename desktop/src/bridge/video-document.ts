// GRIDA-SEC-004 — only the existing, authorized viewer replies cross this bridge.
import type {
  ReopenedDocument,
  ViewerBridge,
  ViewerDocument,
} from "@nothing-sdk/editor/types";

/** Electron's context bridge walks every object in a scene snapshot. Large
 * generated scenes can block the renderer for minutes. Pass that JSON as one
 * string, keeping pictures, errors and all other SDK replies in their native form. */
export namespace VideoDocument {
  type Packed<T> = Omit<T, "snapshot"> & {
    snapshot: string | ViewerDocument["snapshot"];
  };

  export type Wire = Omit<
    ViewerBridge,
    "inspect" | "inspectCurrent" | "reopen"
  > & {
    inspect(): Promise<Packed<ViewerDocument>>;
    inspectCurrent?(): Promise<Packed<ViewerDocument> | undefined>;
    reopen(frame?: number): Promise<Packed<ReopenedDocument>>;
  };

  export function pack(channel: string, reply: unknown) {
    if (
      (channel === "nothing.viewer.inspect" ||
        channel === "nothing.viewer.inspectCurrent" ||
        channel === "nothing.viewer.reopen") &&
      reply &&
      typeof reply === "object" &&
      "snapshot" in reply
    ) {
      return { ...reply, snapshot: JSON.stringify(reply.snapshot) };
    }
    return reply;
  }

  function unpack<T extends Packed<ViewerDocument>>(reply: T) {
    const snapshot: ViewerDocument["snapshot"] =
      typeof reply.snapshot === "string"
        ? JSON.parse(reply.snapshot)
        : reply.snapshot;
    return { ...reply, snapshot };
  }

  export function connect(wire: Wire): ViewerBridge {
    return {
      ...wire,
      inspect: async () => unpack(await wire.inspect()),
      inspectCurrent:
        wire.inspectCurrent &&
        (async () => {
          const reply = await wire.inspectCurrent?.();
          return reply && unpack(reply);
        }),
      reopen: async (frame) => unpack(await wire.reopen(frame)),
    };
  }
}
