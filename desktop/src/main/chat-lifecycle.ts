// GRIDA-SEC-004 — observe authorized workspace work without granting access.
import type { NativeChatTurnSummary } from "@grida/desktop-bridge";

/** Main's shared event contract. The adapter owns session identity and the
 * lifetime check. Opening a view must never publish a historical event. */
export namespace ChatLifecycle {
  export type Status = NativeChatTurnSummary["status"];
  export type Preview = Readonly<{ title: string | null; text: string | null }>;
  type Session = Readonly<{ id: string }>;
  export type Event<S extends Session = Session> = Readonly<
    { sessionId: string; turnId: string } & (
      | {
          kind: "settled";
          session: S;
          status: Status;
          readPreview?: () => Promise<Preview>;
        }
      | { kind: "automatic_compaction_settled"; status: Status }
      | { kind: "approval_required"; waitId: string }
      | {
          kind: "question_asked";
          waitId: string;
          session: S;
          side: boolean;
          title: string | null;
          question: string;
        }
    )
  >;
  export type Observer<E extends Event = Event> = (
    event: E,
    current: () => boolean
  ) => void;

  // A broken observer must be diagnosable without logging private payloads,
  // blocking an approval, delaying the next turn or failing a completed one.
  export function publish<E extends Event>(
    observe: Observer<E>,
    event: E,
    current: () => boolean
  ): void {
    const failed = () =>
      console.warn("[chat] Lifecycle observer failed", event.kind);
    try {
      void Promise.resolve(observe(event, current)).catch(failed);
    } catch {
      failed();
    }
  }
}
