// GRIDA-SEC-004 — The project owns editor input across window transfers.
import { FilmChatContext } from "../../editor/lib/desktop/film-chat-context";
import type { AcpChatController } from "@/scaffolds/desktop/workbench/acp-chat-controller";
import type { AcpBridge } from "../src/acp-contract";
import { VideoCommentChat, type VideoChatInput } from "./video-comment-chat";
import { VideoCommentDeliveryError } from "./video-comment-delivery";
import { VideoCommentWindow } from "./video-comment-window";

type SelectedChat = Pick<AcpChatController, "read"> & {
  subscribe(listener: () => void): () => void;
};
type Delivery = Pick<AcpBridge, "dispatch">;

// (see test/desktop-agent-chat-video-comments.md)
/** Share the editor's capture, retry and pop-out delivery with ordinary Chat.
 * The selected agent is part of a draft's identity, even before the first send. */
export class AcpVideoInput implements VideoChatInput {
  private scope = 0;
  private selected: string | null = null;

  constructor(
    private readonly controller: SelectedChat,
    private readonly bridge: Delivery
  ) {}

  readonly subscribe = (listener: () => void) =>
    this.controller.subscribe(listener);
  read() {
    const view = this.controller.read().view;
    const selected = view?.film
      ? JSON.stringify([view.film.projectId, view.agent, view.chatId])
      : null;
    if (selected !== this.selected) {
      this.selected = selected;
      this.scope++;
    }
    return { scope: selected ? this.scope : 0, selected, turnId: view?.turnId };
  }

  get capturedInputScope() {
    return this.read().scope || null;
  }

  async submitCapturedInput(
    input: Parameters<VideoChatInput["submitCapturedInput"]>[0],
    scope: number
  ) {
    const view = this.controller.read().view;
    if (!view?.film || scope !== this.capturedInputScope)
      throw new VideoCommentDeliveryError("The selected chat changed.", false);
    const { image, requestId, text, messageContext } = input;
    const frame = image && (await this.readFrame(image));
    if (scope !== this.capturedInputScope)
      throw new VideoCommentDeliveryError("The selected chat changed.", false);
    await this.bridge.dispatch({
      type: "capturedInput",
      projectId: view.film.projectId,
      chatId: view.chatId,
      turnId: input.turnId,
      agent: view.agent,
      requestId,
      text,
      messageContext,
      frame,
    });
  }

  private async readFrame(image: File) {
    const unavailable = new VideoCommentDeliveryError(
      "The captured video frame is unavailable.",
      false
    );
    if (
      image.type !== "image/jpeg" ||
      !image.size ||
      image.size > FilmChatContext.maxFrameBytes
    )
      throw unavailable;
    try {
      return new Uint8Array(await image.arrayBuffer());
    } catch {
      throw unavailable;
    }
  }

  static popup(bridge: Delivery) {
    return (controller: SelectedChat) => {
      const chat = new VideoCommentChat();
      const unbind = chat.bind(new AcpVideoInput(controller, bridge));
      let channel: string | undefined;
      let stop: (() => void) | undefined;
      const update = () => {
        const next = controller.read().view?.film?.channel;
        if (next === channel) return;
        stop?.();
        channel = next;
        stop = next ? VideoCommentWindow.listen(next, chat) : undefined;
      };
      const unsubscribe = controller.subscribe(update);
      update();
      return () => {
        unsubscribe();
        stop?.();
        unbind();
      };
    };
  }
}
