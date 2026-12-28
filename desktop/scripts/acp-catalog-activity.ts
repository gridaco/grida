import type { createDesktopChatCatalog } from "../src/main/native-desktop-chat-catalog";

/** Keep Grida's rows fresh while a local agent owns the pane or pop-out.
 * The signal carries no chat data. The next list read checks access again. */
export function observeGridaActivity(
  catalog: ReturnType<typeof createDesktopChatCatalog>,
  id: string,
  changed: () => void
): () => void {
  if (!catalog) return () => {};
  const { live } = catalog;
  let closed = false;
  let stop: (() => void) | undefined;
  let refresh: NodeJS.Timeout | undefined;
  let retry: NodeJS.Timeout | undefined;
  let delay = 500;
  const invalidate = () => {
    // One turn can change title, activity and read state together. Coalesce
    // those writes without postponing updates during a long stream.
    if (closed || refresh) return;
    refresh = setTimeout(() => {
      refresh = undefined;
      if (!closed) changed();
    }, 100);
  };
  async function register() {
    try {
      const release = await live.observe(id, invalidate);
      if (closed) return release?.();
      if (!release) return;
      stop = release;
      // A turn may have ended between the initial list and subscription.
      invalidate();
    } catch {
      // The catalog may still be starting. Once subscribed, LiveChatCatalog
      // handles reconnects itself.
      if (!closed) {
        retry = setTimeout(register, delay);
        delay = Math.min(5000, delay * 2);
      }
    }
  }
  void register();
  return () => {
    if (closed) return;
    closed = true;
    clearTimeout(refresh);
    clearTimeout(retry);
    stop?.();
  };
}
