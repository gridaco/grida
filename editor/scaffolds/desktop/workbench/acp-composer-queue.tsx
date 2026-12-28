import type { AcpQueueChange, AcpView } from "@/lib/agent-chat/acp-contract";
import type { AcpChatController } from "./acp-chat-controller";
import { ComposerTray, NativeComposerQueue } from "./native-composer-tray";

/** Translate a single, complete queue observation into the shared row controls. */
export function AcpComposerQueue({
  view,
  controller,
  pending,
}: {
  view: AcpView;
  controller: AcpChatController;
  pending: boolean;
}) {
  const { queue, chatId, turnId } = view;
  if (!queue?.items.some((item) => item.id !== queue.editing?.id)) return null;
  const { items, revision, editing } = queue;
  const preview = ({ text, commentLabel }: (typeof items)[number]) =>
    [commentLabel, text].filter(Boolean).join(" · ");
  const change = (change: AcpQueueChange) =>
    controller.dispatch({ type: "queue", chatId, revision, change });
  const acting =
    pending ||
    !!queue.steeringId ||
    !!view.preparing ||
    (view.status !== "idle" && view.status !== "running");
  const canSteer = !!turnId && !!view.canSteer && view.status === "running";
  const controls: NativeComposerQueue.Controller = {
    queueCurrent: true,
    async editQueue(action) {
      if (action.action === "withdraw")
        return !!(await change({ type: "remove", id: action.inputId }));
      if (action.action !== "move" && action.action !== "place") return false;
      const index = items.findIndex(({ id }) => id === action.inputId);
      const position =
        action.action === "place"
          ? action.index
          : index + (action.direction === "up" ? -1 : 1);
      return !!(await change({ type: "move", id: action.inputId, position }));
    },
    async readQueuedText(id) {
      const item = items.find((item) => item.id === id);
      return item ? preview(item) : "";
    },
    canSteerQueued: (item) => item.steerable === true,
    async steerQueued(id) {
      if (turnId) await change({ type: "steer", id, turnId });
    },
    canEditQueuedText: () => !editing,
    async editQueuedText(id) {
      await change({ type: "edit", id });
    },
  };
  return (
    <ComposerTray
      held={queue.held && view.status === "idle"}
      disabled={acting}
      resume={() => void change({ type: "resume" })}
    >
      <NativeComposerQueue
        controller={controls}
        view={{
          acting,
          queueLoading: false,
          queueDraft: editing
            ? {
                inputId: editing.id,
                checkoutId: editing.checkoutId ?? editing.id,
                text: editing.text,
              }
            : null,
        }}
        count={items.length}
        queue={{
          offset: 0,
          previousOffset: null,
          nextOffset: null,
          items: items.map((item) => ({
            inputId: item.id,
            preview: preview(item),
            operatingRegime: item.plan ? "plan" : undefined,
            steerable: canSteer && !item.plan,
          })),
        }}
      />
    </ComposerTray>
  );
}
